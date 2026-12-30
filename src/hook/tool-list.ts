import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";

import type { RunningT3Server } from "./discover.ts";
import { parseContentAddressedHookName } from "./files.ts";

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
  readonly close: () => Promise<void>;
}

/** A server that T3 Code starts, as T3 Code writes it. */
interface Server {
  readonly enabled: boolean;
  readonly transport: { readonly type: "stdio"; readonly command: string; readonly args: readonly string[]; readonly env: readonly [] };
}

/** What stands under Broam's name: nothing, what `setup` wrote, or what somebody else did. */
export type Found = { readonly kind: "none" } | { readonly kind: "ours"; readonly enabled: boolean; readonly command: string; readonly hookFile: string } | { readonly kind: "other" };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, names: readonly string[]): boolean => Object.keys(value).every((name) => names.includes(name));
const isEmpty = (env: unknown): boolean => env === undefined || (Array.isArray(env) && env.length === 0) || (isObject(env) && Object.keys(env).length === 0);

/** Reads an entry in either form in which T3 Code takes one. It is ours only when it is what `setup` writes and nothing more: any path for Node.js, a hook file of ours by its name and folder, and `mcp`. */
export function foundIn(entry: unknown, ownedHookDirs: ReadonlySet<string>): Found {
  if (entry === undefined || entry === null) return { kind: "none" };
  if (!isObject(entry)) return { kind: "other" };
  const { enabled = true, transport: written, ...rest } = entry;
  const transport = written ?? rest;
  if (typeof enabled !== "boolean" || !isObject(transport) || (written !== undefined && Object.keys(rest).length > 0)) return { kind: "other" };
  const { type = "stdio", command, args, env } = transport;
  if (type !== "stdio" || !hasOnly(transport, ["type", "command", "args", "env"]) || !isEmpty(env) || typeof command !== "string" || !Array.isArray(args) || args.length !== 2) return { kind: "other" };
  const [hookFile, what] = args as readonly unknown[];
  const isOurs = ["node", "node.exe"].includes(basename(command)) && what === "mcp" && typeof hookFile === "string" && parseContentAddressedHookName(basename(hookFile)) !== null && ownedHookDirs.has(dirname(hookFile));
  return isOurs ? { kind: "ours", enabled, command, hookFile } : { kind: "other" };
}

/** What `setup` did with the list. `off` is an entry that a person has switched off, and that stays so. */
export type Outcome = "added" | "there" | "off" | "other" | "no-list";

/** Has the agents of a T3 Code get Broam's tools from a hook file. What a person switched off stays off, and what is not ours stays as it is. */
export async function addTools(list: ToolList, nodePath: string, hookFile: string, ownedHookDirs: ReadonlySet<string>): Promise<Outcome> {
  const { hasList, entry } = await list.read();
  if (!hasList) return "no-list";
  const found = foundIn(entry, ownedHookDirs);
  if (found.kind === "other") return "other";
  const enabled = found.kind === "none" || found.enabled;
  if (found.kind === "none" || found.command !== nodePath || found.hookFile !== hookFile) {
    await list.write({ enabled, transport: { type: "stdio", command: nodePath, args: [hookFile, "mcp"], env: [] } });
    const kept = foundIn((await list.read()).entry, ownedHookDirs);
    if (kept.kind !== "ours" || kept.hookFile !== hookFile) throw new Error("T3 Code did not keep the entry.");
  }
  return !enabled ? "off" : found.kind === "none" ? "added" : "there";
}

/** Takes the tools out of the list again, and says whether they were there. */
export async function removeTools(list: ToolList, ownedHookDirs: ReadonlySet<string>): Promise<boolean> {
  if (foundIn((await list.read()).entry, ownedHookDirs).kind !== "ours") return false;
  await list.write(null);
  if ((await list.read()).entry != null) throw new Error("T3 Code still has the entry.");
  return true;
}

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
