import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { trust } from "../configuration/authorities.ts";
import { ConfigurationError } from "../configuration/configuration.ts";
import { loadHook } from "../configuration/hook.ts";
import { readSecret, SecretError } from "../configuration/secrets.ts";
import type { ErrorAnswer } from "../interface/http-api.generated.ts";
import { VERSION } from "../version.ts";
import { call, INSTRUCTIONS, LIST, NoAnswer, type Answered, type Caller } from "./tools.ts";

/** How long Broam has for an answer, in milliseconds, and how long after a failure it is asked again. */
const LIMIT = 5000;
const PAUSE = 500;

/** The versions of the protocol whose handshake is `initialize`, the newest first. In what this server does they are the same. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface Around {
  readonly input: Readable;
  readonly output: Writable;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly folder: string;
  readonly home: string;
  /** What is told to whoever started the command, and to no agent. */
  readonly log: (text: string) => void;
  /** The clock, which a test holds. */
  readonly time?: { readonly now: () => number; readonly sleep: typeof sleep };
}

interface Message {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

/** Serves the tools over the Model Context Protocol, one JSON message a line, until its input ends. */
export async function serve({ input, output, environment, folder, home, log, time = { now: Date.now, sleep } }: Around): Promise<void> {
  const ended = new AbortController();
  const calls = new Map<string | number, AbortController>();
  const send = (message: object): void => void output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  /** Asks Broam once. The settings are read each time, so a token that `setup` has replaced is the one that is used. */
  async function once<Body>(method: string, path: string, body: unknown, signal: AbortSignal): Promise<Answered<Body>> {
    const { value: settings, originOf } = loadHook({ arguments: [], environment, folder, home });
    if (settings["ca-file"] !== undefined) trust(settings["ca-file"], originOf(["ca-file"]).name);
    const token = await readSecret(settings.token, settings.vault, originOf(["token"]).folder);
    const response = await fetch(`${settings["broam-url"].replace(/\/+$/u, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal,
    });
    if (response.status === 204) return { status: 204 };
    const read = (await response.json()) as unknown;
    if (response.status === 200 && isObject(read)) return { status: 200, body: read as Body };
    if (response.status < 500 && isError(read)) return { status: 0, body: read };
    throw new Error(`Status ${response.status}, and no answer of Broam's.`);
  }

  const callerFor = (cancelled: AbortSignal): Caller => {
    const pause = (milliseconds: number): Promise<unknown> => time.sleep(milliseconds, undefined, { signal: AbortSignal.any([ended.signal, cancelled]) });
    /** Asks Broam up to `times` and gives it `limit` milliseconds each time. */
    async function asking<Body>(method: string, path: string, body: unknown, times: number, limit: number): Promise<Answered<Body>> {
      for (let left = times - 1; ; left--) {
        const signal = AbortSignal.any([ended.signal, cancelled, AbortSignal.timeout(limit)]);
        try {
          return await Promise.race([once<Body>(method, path, body, signal), abortOf(signal)]);
        } catch (error) {
          cancelled.throwIfAborted();
          ended.signal.throwIfAborted();
          log(`${method} ${path.replace(/\?.*$/u, "")}: ${whyOf(error)}`);
          if (error instanceof ConfigurationError || error instanceof SecretError) throw new NoAnswer("Broam cannot be asked, because this workspace's settings for it cannot be read, and a person has to run broam-hook setup again");
          if (left === 0) throw new NoAnswer();
          await pause(PAUSE);
        }
      }
    }
    return {
      thread: environment["T3CODE_THREAD_ID"] || null,
      now: () => time.now() / 1000,
      pause: async (seconds) => void (await pause(seconds * 1000)),
      ask: (method, path, body) => asking(method, path, body, 2, LIMIT),
      poll: (path, seconds) => asking("GET", path, undefined, 1, LIMIT + seconds * 1000),
    };
  };

  async function callTool(id: string | number, { name, arguments: given }: Readonly<Record<string, unknown>>): Promise<void> {
    const cancel = new AbortController();
    calls.set(id, cancel);
    try {
      const said = await call(String(name), given, callerFor(cancel.signal));
      if (said === null) return send({ id, error: { code: -32602, message: `There is no tool ${String(name)}.` } });
      send({ id, result: { content: [{ type: "text", text: said.text }], isError: said.isError } });
    } catch (error) {
      // Whoever cancelled the call wants no answer to it.
      if (cancel.signal.aborted || ended.signal.aborted) return;
      log(`${String(name)} failed: ${whyOf(error)}`);
      send({ id, result: { content: [{ type: "text", text: "This tool of Broam's has failed. Nothing waits for it: go on with your work." }], isError: true } });
    } finally {
      calls.delete(id);
    }
  }

  function hear({ id, method, params = {} }: Message): void {
    if (method === "notifications/cancelled") return calls.get(params["requestId"] as string | number)?.abort();
    // Nothing else is told that wants an answer, and this server asks nothing.
    if (id === undefined || method === undefined) return;
    if (method === "initialize") {
      const wanted = params["protocolVersion"];
      return send({ id, result: { protocolVersion: VERSIONS.find((one) => one === wanted) ?? VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "broam", title: "Broam", version: VERSION }, instructions: INSTRUCTIONS } });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: LIST } });
    if (method === "tools/call") return void callTool(id, params);
    send({ id, error: { code: -32601, message: `This server has no ${method}.` } });
  }

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === "") continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "The line is not JSON." } });
      continue;
    }
    if (isObject(message)) hear(message as Message);
  }
  ended.abort();
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isError = (value: unknown): value is ErrorAnswer => isObject(value) && isObject(value["error"]) && typeof value["error"]["message"] === "string";
const whyOf = (error: unknown): string => (error instanceof Error ? (error.cause === undefined ? error.message : `${error.message}: ${whyOf(error.cause)}`) : String(error));
/** Fails when a signal is given, also while something is under way that does not listen to it, such as a command that reads the token. */
const abortOf = (signal: AbortSignal): Promise<never> => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }));
