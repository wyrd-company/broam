import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";

import type { RunningT3Server } from "./discover.ts";
import { parseContentAddressedHookName, TOOLS_LAUNCHER } from "./files.ts";

/** The name of Broam's tools in T3 Code's list of servers for agents. An agent's program puts it before the name of each tool. */
export const TOOLS_ENTRY = "broam";

/** How long T3 Code has to answer, in milliseconds. */
const LIMIT = 15_000;

/** T3 Code's own list of servers for agents, as T3 Code shows and changes it. */
export interface ToolList {
  /** What stands under Broam's name. `entry` is `undefined` when nothing does, and `hasList` is false for a T3 Code that has no such list. */
  readonly read: () => Promise<{ readonly hasList: boolean; readonly entry: unknown }>;
  /** Puts something there, or takes it away with `null`. T3 Code keeps everything else that it has. */
  readonly write: (entry: Server | null) => Promise<void>;
  /** The threads of these provider instances that have work in the background, by their titles. T3 Code says it of a thread between its turns. */
  readonly busyThreads: (instances: ReadonlySet<string>) => Promise<readonly string[]>;
  readonly close: () => Promise<void>;
}

/** A server that T3 Code starts, as T3 Code writes it. */
interface Server {
  readonly enabled: boolean;
  readonly transport: { readonly type: "stdio"; readonly command: string; readonly args: readonly string[]; readonly env: readonly [] };
}

/** What stands under Broam's name: nothing, what `setup` wrote, or what somebody else did. */
export type Found = { readonly kind: "none" } | { readonly kind: "ours"; readonly enabled: boolean; readonly file: string } | { readonly kind: "other" };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, names: readonly string[]): boolean => Object.keys(value).every((name) => names.includes(name));
const isEmpty = (env: unknown): boolean => env === undefined || (Array.isArray(env) && env.length === 0) || (isObject(env) && Object.keys(env).length === 0);

/** The entry as `setup` writes it. T3 Code starts Claude again when it changes, and refuses a thread's messages for as long as Claude has work in the background, so nothing that an update changes is in it. */
const entryFor = (launcher: string, enabled: boolean): Server => ({ enabled, transport: { type: "stdio", command: "/bin/sh", args: [launcher], env: [] } });

/**
 * Reads an entry in either form in which T3 Code takes one. It is ours only when it is what `setup` writes and nothing
 * more: the shell and our launcher, or, from 0.1.0 and 0.1.1, any path for Node.js, a hook file of ours by its name and
 * folder, and `mcp`.
 */
export function foundIn(entry: unknown, ownedHookDirs: ReadonlySet<string>): Found {
  if (entry === undefined || entry === null) return { kind: "none" };
  if (!isObject(entry)) return { kind: "other" };
  const { enabled = true, transport: written, ...rest } = entry;
  const transport = written ?? rest;
  if (typeof enabled !== "boolean" || !isObject(transport) || (written !== undefined && Object.keys(rest).length > 0)) return { kind: "other" };
  const { type = "stdio", command, args, env } = transport;
  if (type !== "stdio" || !hasOnly(transport, ["type", "command", "args", "env"]) || !isEmpty(env) || typeof command !== "string" || !Array.isArray(args)) return { kind: "other" };
  const [file, ...more] = args as readonly unknown[];
  if (typeof file !== "string" || !ownedHookDirs.has(dirname(file))) return { kind: "other" };
  const isLauncher = command === "/bin/sh" && more.length === 0 && basename(file) === TOOLS_LAUNCHER;
  const isHookFile = ["node", "node.exe"].includes(basename(command)) && more.length === 1 && more[0] === "mcp" && parseContentAddressedHookName(basename(file)) !== null;
  return isLauncher || isHookFile ? { kind: "ours", enabled, file } : { kind: "other" };
}

/** What `setup` did with the list. `changed` is an entry of an earlier version that was replaced, and `off` one that a person has switched off, and that stays so. */
export type Outcome = "added" | "changed" | "there" | "off" | "other" | "no-list";

/** Has the agents of a T3 Code get Broam's tools from the launcher. What a person switched off stays off, and what is not ours stays as it is. */
export async function addTools(list: ToolList, launcher: string, ownedHookDirs: ReadonlySet<string>): Promise<Outcome> {
  const { hasList, entry } = await list.read();
  if (!hasList) return "no-list";
  const found = foundIn(entry, ownedHookDirs);
  if (found.kind === "other") return "other";
  const enabled = found.kind === "none" || found.enabled;
  const isThere = found.kind === "ours" && found.file === launcher;
  if (!isThere) {
    await list.write(entryFor(launcher, enabled));
    const kept = foundIn((await list.read()).entry, ownedHookDirs);
    if (kept.kind !== "ours" || kept.file !== launcher) throw new Error("T3 Code did not keep the entry.");
  }
  return !enabled ? "off" : isThere ? "there" : found.kind === "none" ? "added" : "changed";
}

/** Takes the tools out of the list again, and says whether they were there. */
export async function removeTools(list: ToolList, ownedHookDirs: ReadonlySet<string>): Promise<boolean> {
  if (foundIn((await list.read()).entry, ownedHookDirs).kind !== "ours") return false;
  await list.write(null);
  if ((await list.read()).entry != null) throw new Error("T3 Code still has the entry.");
  return true;
}

/** Whether a thread's work in the background runs in its coding agent. What T3 Code watches or has delegated itself goes on without that. */
const runsInAgent = ({ taskId }: { readonly taskId: string }): boolean => !/^(?:pull-request-watch|node:delegated-task):/u.test(taskId);

/**
 * Opens the list of a T3 Code that runs, with a session that this command makes for itself and ends again. It can read
 * and manage what T3 Code starts, which the session that Broam has cannot.
 */
export async function openToolList({ baseDir, origin }: Pick<RunningT3Server, "baseDir" | "origin">, env: Readonly<Record<string, string | undefined>>): Promise<ToolList> {
  const t3 = (...given: readonly string[]): string => execFileSync("t3", ["auth", "session", ...given, "--base-dir", baseDir], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: LIMIT, stdio: ["ignore", "pipe", "ignore"] });
  let session: { readonly sessionId?: unknown; readonly token?: unknown };
  try {
    session = JSON.parse(t3("issue", "--scope", "orchestration:read", "--scope", "providers:manage", "--ttl", "5m", "--label", "Broam setup", "--json")) as typeof session;
  } catch {
    throw new Error("`t3 auth session issue` failed.");
  }
  const { sessionId, token } = session;
  if (typeof sessionId !== "string" || typeof token !== "string") throw new Error("`t3 auth session issue` gave no session.");
  // It takes longer to load than all the rest, and only setup and remove need it.
  const { T3Client } = await import("@wyrd-company/t3code-lib");
  const client = T3Client.create({ baseUrl: origin, accessToken: token, clientLabel: "Broam setup", openTimeoutMs: LIMIT });
  // What T3 Code says when it refuses something can be told. The token is in none of it, and is taken out all the same.
  const asked = async <Result>(work: (signal: AbortSignal) => Promise<Result>): Promise<Result> => {
    try {
      return await work(AbortSignal.timeout(LIMIT));
    } catch (error) {
      throw new Error((error as Error).message.replaceAll(token, "…"));
    }
  };
  return {
    read: () =>
      asked(async (signal) => {
        const { mcpServers } = (await client.rpc.call("server.getSettings", {}, signal)) as { readonly mcpServers?: Readonly<Record<string, unknown>> };
        return { hasList: mcpServers !== undefined, entry: mcpServers?.[TOOLS_ENTRY] };
      }),
    write: (entry) => asked(async (signal) => void (await client.rpc.call("server.updateSettings", { patch: { mcpServers: { [TOOLS_ENTRY]: entry } } } as Parameters<typeof client.rpc.call<"server.updateSettings">>[1], signal))),
    busyThreads: (instances) =>
      asked(async (signal) => {
        const { threads } = await client.shell.snapshot(signal);
        return threads.filter((thread) => instances.has(thread.providerInstanceId) && thread.pendingBackgroundTasks.some(runsInAgent)).map(({ title }) => title);
      }),
    close: async () => {
      await client.close().catch(() => undefined);
      try {
        t3("revoke", sessionId);
      } catch {
        // It ends by itself after five minutes.
      }
    },
  };
}
