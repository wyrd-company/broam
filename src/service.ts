import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createAdaptorServer } from "@hono/node-server";

import { Kiroshi } from "./api/kiroshi.ts";
import { budgetOf, overview } from "./api/overview.ts";
import { api } from "./api/server.ts";
import type { Loaded } from "./configuration/configuration.ts";
import { ConfigurationError } from "./configuration/configuration.ts";
import { readSecret, SecretError } from "./configuration/secrets.ts";
import type { Configuration } from "./configuration/service.ts";
import type { Secret } from "./interface/configuration.generated.ts";
import { consoleLog, onChange, type Log } from "./log.ts";
import { kindOf, nameOf, providerName, windowNameOf } from "./pools/limits.ts";
import { Pools } from "./pools/pools.ts";
import { poolId, type Seconds } from "./pools/types.ts";
import { Xolotl, XolotlError, type AccountNow } from "./sources/xolotl.ts";
import { OtherVersionError, Store } from "./store/store.ts";
import { VERSION } from "./version.ts";
import { whose } from "./workspaces/whose.ts";
import { Workspaces } from "./workspaces/workspaces.ts";

/** How often Broam asks for what is new, and how soon again after a failure. */
const EVERY = 60_000;
const AGAIN = 5000;
const SETUP = "npx @wyrd-company/broam-hook setup";

export interface Options {
  readonly log?: Log;
  readonly now?: () => Seconds;
  /** Whether it asks for what is new by itself. A test asks with `look` in its own time. */
  readonly runs?: boolean;
}

/** `broam serve`: everything put together. */
export class Service {
  readonly #configuration: Configuration;
  readonly #log: Log;
  readonly #runs: boolean;
  readonly #store: Store;
  readonly #xolotl: Xolotl;
  readonly #kiroshi: Kiroshi;
  readonly #pools: Pools;
  readonly #workspaces: Workspaces;
  readonly #server: Server;
  readonly #stop = new AbortController();
  #loops: Promise<unknown> = Promise.resolve();

  private constructor({ value: configuration, originOf }: Loaded<Configuration>, { log = consoleLog, now = () => Math.floor(Date.now() / 1000), runs = true }: Options) {
    this.#configuration = configuration;
    this.#log = log;
    this.#runs = runs;
    this.#store = openStore(configuration["state-dir"]);
    this.#xolotl = new Xolotl(configuration.xolotl.url, () => readSecret(configuration.xolotl.key, configuration.vault, originOf(["xolotl", "key"]).folder));
    this.#kiroshi = new Kiroshi(configuration.kiroshi.url);
    this.#pools = new Pools(this.#store, this.#xolotl, configuration.pools, budgetOf, now);
    this.#workspaces = new Workspaces(this.#store, this.#xolotl, this.#pools, log, now);
    const app = api({
      workspaces: this.#workspaces,
      kiroshi: this.#kiroshi,
      failed: (error) => log.bad("Broam", error instanceof XolotlError ? error.message : String((error as Error).stack ?? error)),
      actions: {
        overview: (_payload, _call, address) =>
          overview({
            now: now(),
            address,
            measured: this.#pools.latest,
            corrections: configuration.pools,
            whoseOf: whose(this.#store),
            workspaces: this.#workspaces.all(),
            projects: this.#store.projects(),
            threads: this.#store.threads(),
            threadGroups: this.#store.threadGroups(),
            heldResets: this.#store.heldResets(),
            xolotlSilentSince: this.#store.state("xolotl-silent-since"),
          }),
      },
    });
    this.#server = createAdaptorServer({ fetch: app.fetch }) as Server;
  }

  /** Starts Broam. Fails with a `ConfigurationError` when a person has to correct something before it can. */
  static async start(loaded: Loaded<Configuration>, options: Options = {}): Promise<Service> {
    const { value, originOf } = loaded;
    if (value["ca-file"] !== undefined) trust(value["ca-file"], originOf(["ca-file"]).name);
    for (const path of [["xolotl", "key"], ["nats", "credentials"]]) await tryPart(loaded, path, options.log ?? consoleLog);
    const service = new Service(loaded, options);
    await service.#start();
    return service;
  }

  get url(): string {
    const { address, port } = this.#server.address() as AddressInfo;
    return `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
  }

  async #start(): Promise<void> {
    const listen = this.#configuration["listen-address"];
    const [, host, port] = /^(.*):(\d+)$/u.exec(listen)!;
    this.#server.listen(Number(port), host!.replace(/^\[|\]$/gu, ""));
    await once(this.#server, "listening").catch((error: unknown) => {
      throw new ConfigurationError([`listen-address: Broam cannot listen on ${listen} (${(error as NodeJS.ErrnoException).code}).`]);
    });
    this.#workspaces.start();
    // What is recorded is worked out before anyone can ask.
    this.#pools.pass();
    const joined = this.#store.workspaces();
    this.#log.plain("Workspaces", joined.length === 0 ? `none has joined. In each one, run:\n${SETUP} <Broam's address>` : joined.map(({ name }) => name).join(", "));
    this.#log.plain("Events", this.#configuration.nats === undefined ? "off, because nats is not set" : "this version of Broam publishes none yet");
    if (this.#runs) this.#loops = Promise.all([this.#askKiroshi(), this.#askXolotl(), this.#repeat(EVERY, () => this.#workspaces.look())]);
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    this.#server.close();
    this.#server.closeAllConnections();
    await this.#workspaces.stop();
    await this.#loops;
    this.#store.close();
  }

  /** Asks every system for what is new and works out where the pools stand, once. */
  async look(): Promise<void> {
    const read = await this.#pools.read().then(() => null, (error: unknown) => ({ error }));
    await this.#workspaces.look();
    this.#pools.pass();
    if (read !== null) throw read.error;
  }

  async #repeat(milliseconds: number, work: () => Promise<void>): Promise<void> {
    const failed = onChange((text) => this.#log.bad("Broam", text));
    while (!this.#stop.signal.aborted) {
      await work().catch((error: unknown) => failed(String((error as Error).stack ?? error)));
      await this.#sleep(milliseconds);
    }
  }

  #sleep(milliseconds: number): Promise<void> {
    return sleep(milliseconds, undefined, { signal: this.#stop.signal }).catch(() => undefined);
  }

  async #askXolotl(): Promise<void> {
    const good = onChange((text) => this.#log.good("Xolotl", text));
    let found = "";
    const bad = onChange((text) => this.#log.bad("Xolotl", text));
    const leftOut = onChange((text) => this.#log.bad("Limits", text));
    const failed = onChange((text) => this.#log.bad("Broam", text));
    let passedAt = -Infinity;
    let key: string | null = null;
    while (!this.#stop.signal.aborted) {
      let wait = EVERY;
      try {
        const accounts = await this.#pools.read();
        key ??= (await this.#xolotl.self()) ?? "that it was given";
        good(`${this.#xolotl.url}, with the key ${key}`);
        const limits = accounts.flatMap(({ readings }) => readings.map((one) => `${one.account} ${poolId(one)}`)).join();
        if (limits !== found) this.#log.good("Limits", limitsOf(accounts));
        found = limits;
        bad("");
        passedAt = -Infinity;
      } catch (error) {
        wait = AGAIN;
        key = null;
        good("");
        const isExpected = error instanceof XolotlError || error instanceof SecretError;
        bad(isExpected ? `${error.message}\nTrying again every ${AGAIN / 1000} seconds.` : String((error as Error).stack ?? error));
      }
      // While Xolotl is silent, what is carried forward from the work so far still changes with the time.
      if (performance.now() - passedAt >= EVERY) {
        passedAt = performance.now();
        try {
          this.#pools.pass();
          failed("");
        } catch (error) {
          failed(String((error as Error).stack ?? error));
        }
        leftOut(this.#pools.latest.accountsLeftOut.map(({ provider, accounts }) => `${accounts} more ${providerName(provider)} ${accounts === 1 ? "account was" : "accounts were"} used this week than the one that Broam measures. What went through ${accounts === 1 ? "it" : "them"} counts in no figure.`).join("\n"));
      }
      await this.#sleep(wait);
    }
  }

  async #askKiroshi(): Promise<void> {
    const bad = onChange((text) => this.#log.bad("Kiroshi", text));
    while (!this.#stop.signal.aborted) {
      try {
        await this.#kiroshi.readKey();
        this.#log.good("Kiroshi", this.#kiroshi.url);
        return;
      } catch (error) {
        bad(`${(error as Error).message}\nNobody can change a budget until it does.\nTrying again every ${AGAIN / 1000} seconds.`);
      }
      await this.#sleep(AGAIN);
    }
  }
}

/** What the accounts that Broam measures have. */
function limitsOf(accounts: readonly AccountNow[]): string {
  const lines = accounts.map(({ provider, readings }) => {
    const name = providerName(provider);
    const read = readings.map((limit) => {
      const family = nameOf(limit).slice(name.length).trim();
      return `${family === "" ? "" : `${family} `}${kindOf(limit) === "weekly" ? "week" : windowNameOf(limit)} ${Math.round(limit.used)}%`;
    });
    return `${name}: ${read.length === 0 ? "not read yet" : read.join(", ")}`;
  });
  return lines.length === 0 ? "Xolotl has no Claude or Codex account" : lines.join("\n");
}

function openStore(folder: string): Store {
  try {
    return new Store(folder);
  } catch (error) {
    if (error instanceof OtherVersionError) throw new ConfigurationError([`state-dir: ${error.message}\nBroam has no release yet, and does not convert a store. Move that file away, or name another folder. Broam then measures the present week again, and every workspace has to run the setup command once more.`]);
    const { message, code } = error as NodeJS.ErrnoException;
    throw new ConfigurationError([/locked/u.test(message) ? `state-dir: another Broam uses ${folder}.` : `state-dir: Broam cannot use ${folder} (${code}: ${message}).`]);
  }
}

/** Trusts the authorities in a file besides those that the system and Node.js trust. */
function trust(file: string, setBy: string): void {
  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system"), readFileSync(file, "utf8")])]);
  } catch (error) {
    throw new ConfigurationError([`${setBy}, ca-file:\n${file} holds no certificate that Broam can read (${(error as NodeJS.ErrnoException).code}).`]);
  }
}

/** Reads a secret once, so that one that is not there stops Broam, and one that cannot be had yet does not. */
async function tryPart({ value, originOf }: Loaded<Configuration>, path: readonly string[], log: Log): Promise<void> {
  const secret = path.reduce<unknown>((at, name) => (at as Record<string, unknown> | undefined)?.[name], value) as Secret | undefined;
  if (secret === undefined) return;
  const { name, folder } = originOf(path);
  try {
    await readSecret(secret, value.vault, folder);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    const hint = path[0] === "xolotl" ? "\nXolotl keeps this key in OpenBao, at <mount>/<prefix>/keys/<policy>/<name>, field api_key." : "";
    if (error.kind === "missing") throw new ConfigurationError([`${name}, ${path.join(".")}:\n${error.message}${hint}`]);
    log.bad(path[0] === "xolotl" ? "Xolotl" : "Events", error.message);
  }
}

export { VERSION };
