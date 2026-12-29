import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs, styleText } from "node:util";
import { parse as parseYaml } from "yaml";

import { trust } from "../configuration/authorities.ts";
import { loadHook } from "../configuration/hook.ts";
import { readSecret } from "../configuration/secrets.ts";
import type { CodingAgent, ErrorAnswer, JoinAnswer, JoinRequest } from "../interface/http-api.generated.ts";
import { antigravityProfileDir, broamUserPaths, candidateAddresses, discoverClientKeys, discoverInstances, discoverT3Server, expandHome, type DiscoveredInstance, type RunningT3Server } from "./discover.ts";
import {
  formatHookConfig,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  mergeAntigravityHooks,
  mergePromptAndStopHooks,
  removeAntigravityHooks,
  removePromptAndStopHooks,
  shellCommand,
} from "./files.ts";

const AGENT_NAMES: Record<CodingAgent, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

const listNames = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);

export const SETUP_HELP = `Usage: broam-hook setup [<Broam's address>] [options]

Joins this workspace to Broam and installs Broam's hook for Claude Code, Codex and Antigravity.

Example: npx @wyrd-company/broam-hook setup https://broam.example.com

  --t3-code-url <address>  Where Broam can reach this machine's T3 Code server.
  --t3-base-dir <folder>   T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --ca-file <file>         PEM file of extra certificate authorities to trust.
  --no-color               Do not colour output.
  -h, --help               Show this.

Exit codes: 0 when the workspace joined, 1 when it could not, 2 for a command that is none.`;

export const REMOVE_HELP = `Usage: broam-hook remove [options]

Takes out Broam's hooks, settings, token and copied hook script from this workspace.

Example: npx @wyrd-company/broam-hook remove

  --t3-base-dir <folder>   T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --no-color               Do not colour output.
  -h, --help               Show this.

Exit codes: 0 when done, 1 when it could not finish, 2 for a command that is none.`;

/** One machine-wide file write or delete applied under a single administrator elevation. */
export interface PrivilegedOp {
  readonly path: string;
  readonly content: string | null;
  readonly mode?: number;
}

export interface SetupDeps {
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly etcDir?: string;
  readonly nodePath?: string;
  /** Path to the bundled single-file hook.mjs to copy into the user's data folder. */
  readonly hookSourceFile?: string;
  /** Path to the CLI script invoked under sudo for `--internal-apply-plan`. */
  readonly cliScriptPath?: string;
  readonly fetchImpl?: typeof fetch;
  readonly isRoot?: boolean;
  readonly isInteractive?: boolean;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly discoverServer?: typeof discoverT3Server;
  readonly discoverInstancesFn?: typeof discoverInstances;
  readonly discoverKeysFn?: typeof discoverClientKeys;
  readonly createPairingCode?: (baseDir: string, env: Readonly<Record<string, string | undefined>>) => string;
  readonly applyPrivileged?: (ops: readonly PrivilegedOp[]) => boolean;
}

const ALLOWED_SYSTEM_PATHS = (etcDir: string): ReadonlySet<string> =>
  new Set([resolve(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), resolve(join(etcDir, "codex", "hooks.json"))]);

/** Writes a file atomically with explicit permissions. */
function writeAtomic(filePath: string, content: string | Buffer, mode: number, dirMode = 0o755): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: dirMode });
  const temp = join(dir, `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  writeFileSync(temp, content, { mode });
  chmodSync(temp, mode);
  renameSync(temp, filePath);
}

function removeEmptyDir(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // Ignore if absent or not empty.
  }
}

/** Applies validated machine-wide file operations (invoked either directly as root/writable or once under sudo). */
export function applyPrivilegedOpsDirect(ops: readonly PrivilegedOp[], etcDir = "/etc"): void {
  const allowed = ALLOWED_SYSTEM_PATHS(etcDir);
  for (const op of ops) {
    const resolved = resolve(op.path);
    if (!allowed.has(resolved)) throw new Error(`Refusing to modify unexpected system path: ${op.path}`);
    if (op.content === null) {
      rmSync(resolved, { force: true });
    } else {
      writeAtomic(resolved, op.content, op.mode ?? 0o644, 0o755);
    }
  }
}

/** Runs `--internal-apply-plan <file>` under sudo. Validates every target path against the fixed `/etc` allowlist. */
export function runInternalApplyPlan(planFile: string): number {
  const ops = JSON.parse(readFileSync(planFile, "utf8")) as unknown;
  if (!Array.isArray(ops)) throw new Error("Invalid privileged plan.");
  applyPrivilegedOpsDirect(ops as readonly PrivilegedOp[], "/etc");
  return 0;
}

function canWriteSystemPathsDirectly(ops: readonly PrivilegedOp[], isRoot: boolean): boolean {
  if (isRoot) return true;
  for (const op of ops) {
    const target = resolve(op.path);
    if (existsSync(target)) {
      try {
        accessSync(target, constants.W_OK);
        accessSync(dirname(target), constants.W_OK);
      } catch {
        return false;
      }
    } else {
      let ancestor = dirname(target);
      while (!existsSync(ancestor)) {
        const parent = dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
      try {
        accessSync(ancestor, constants.W_OK);
      } catch {
        return false;
      }
    }
  }
  return true;
}

function defaultApplyPrivileged(ops: readonly PrivilegedOp[], options: { readonly etcDir: string; readonly isRoot: boolean; readonly isInteractive: boolean; readonly nodePath: string; readonly cliScriptPath: string }): boolean {
  if (ops.length === 0) return true;
  if (canWriteSystemPathsDirectly(ops, options.isRoot)) {
    applyPrivilegedOpsDirect(ops, options.etcDir);
    return true;
  }
  // Never try to escalate to real sudo for a non-/etc test root.
  if (resolve(options.etcDir) !== "/etc") return false;
  const planFile = join(tmpdir(), `broam-hook-plan-${process.pid}-${randomBytes(6).toString("hex")}.json`);
  writeFileSync(planFile, JSON.stringify(ops), { mode: 0o600 });
  try {
    const sudoArgs = [...(options.isInteractive ? [] : ["-n"]), options.nodePath, options.cliScriptPath, "--internal-apply-plan", planFile];
    const result = spawnSync("sudo", sudoArgs, { stdio: "inherit" });
    return result.status === 0;
  } finally {
    rmSync(planFile, { force: true });
  }
}

function defaultCreatePairingCode(baseDir: string, env: Readonly<Record<string, string | undefined>>): string {
  const args = ["auth", "pairing", "create", "--base-dir", baseDir, "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--label", "Broam", "--json"];
  const output = execFileSync("t3", args, { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(output) as { readonly credential?: unknown };
  if (typeof parsed.credential !== "string" || parsed.credential === "") throw new Error("t3 did not return a pairing code.");
  return parsed.credential;
}

function readExistingHookSetting(files: readonly string[], key: "broam-url" | "ca-file"): string | undefined {
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseYaml(readFileSync(file, "utf8")) as Record<string, unknown> | null;
      if (parsed && typeof parsed[key] === "string" && parsed[key].trim() !== "") return parsed[key].trim();
    } catch {
      continue;
    }
  }
  return undefined;
}

const shortPath = (filePath: string, home: string): string => {
  const rel = relative(home, filePath);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") ? `~/${rel}` : filePath;
};

function makeIcons(noColor: boolean): { readonly ok: string; readonly warn: string; readonly bad: string; readonly dim: string } {
  const useColor = !noColor && process.env["NO_COLOR"] === undefined && process.stdout.isTTY === true;
  const paint = (color: "green" | "yellow" | "red" | "gray", text: string): string => (useColor ? styleText(color, text) : text);
  return { ok: paint("green", "✓"), warn: paint("yellow", "!"), bad: paint("red", "✗"), dim: paint("gray", "-") };
}

function formatErrorLine(icon: string, message: string): string {
  const lines = message.split("\n");
  return lines.map((line, i) => (i === 0 ? `${icon} ${line}` : `  ${line}`)).join("\n");
}

function isClaudeManagedElsewhere(etcDir: string): boolean {
  const mainManaged = join(etcDir, "claude-code", "managed-settings.json");
  if (existsSync(mainManaged) && hasBroamPromptAndStopHooks(readFileSync(mainManaged, "utf8"), "claude-code")) return true;
  const managedDir = join(etcDir, "claude-code", "managed-settings.d");
  if (existsSync(managedDir)) {
    for (const file of readdirSync(managedDir).filter((name) => name.endsWith(".json") && name !== "broam.json")) {
      if (hasBroamPromptAndStopHooks(readFileSync(join(managedDir, file), "utf8"), "claude-code")) return true;
    }
  }
  return false;
}

function isCodexManagedInToml(etcDir: string): boolean {
  const toml = join(etcDir, "codex", "config.toml");
  return existsSync(toml) && hasBroamCodexTomlHook(readFileSync(toml, "utf8"));
}

/** Runs `broam-hook setup`. Returns exit code (0 on success, 1 on failure, 2 on bad CLI usage). */
export async function runSetup(args: readonly string[], deps: SetupDeps = {}): Promise<number> {
  let parsed: { readonly values: Record<string, string | boolean | undefined>; readonly positionals: string[] };
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        "t3-code-url": { type: "string" },
        "t3-base-dir": { type: "string" },
        "ca-file": { type: "string" },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    (deps.stderr ?? console.error)(`${(error as Error).message}\n\n${SETUP_HELP}`);
    return 2;
  }

  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  if (parsed.values["help"] === true) {
    out(SETUP_HELP);
    return 0;
  }
  if (parsed.positionals.length > 1) {
    err(`Too many arguments.\n\n${SETUP_HELP}`);
    return 2;
  }

  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const etcDir = deps.etcDir ?? "/etc";
  const nodePath = deps.nodePath ?? process.execPath;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);

  const rawBroamUrl =
    parsed.positionals[0]?.trim() ||
    env["BROAM_HOOK_BROAM_URL"]?.trim() ||
    readExistingHookSetting([paths.configFile, join(etcDir, "broam", "hook.yml")], "broam-url");

  if (!rawBroamUrl) {
    err(`Missing Broam's address.\n\n${SETUP_HELP}`);
    return 2;
  }
  if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/u.test(rawBroamUrl)) {
    err(formatErrorLine(icons.bad, `"${rawBroamUrl}" is not an http:// or https:// address. Nothing was changed.`));
    return 2;
  }
  const broamUrl = rawBroamUrl.replace(/\/+$/u, "");

  const rawCaFile =
    (typeof parsed.values["ca-file"] === "string" ? parsed.values["ca-file"].trim() : undefined) ||
    env["BROAM_HOOK_CA_FILE"]?.trim() ||
    env["NODE_EXTRA_CA_CERTS"]?.trim() ||
    readExistingHookSetting([paths.configFile, join(etcDir, "broam", "hook.yml")], "ca-file");
  const caFile = rawCaFile ? resolve(expandHome(rawCaFile, home)) : undefined;
  if (caFile !== undefined) {
    try {
      trust(caFile, "ca-file");
    } catch (error) {
      err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
      return 1;
    }
  }

  // 1. Check that Broam answers before discovering or mutating anything.
  try {
    const health = await fetchImpl(`${broamUrl}/healthz`, { signal: AbortSignal.timeout(5000), redirect: "error" });
    const body = (await health.text()).trim();
    if (health.status !== 200 || body !== "ok") {
      err(formatErrorLine(icons.bad, `${broamUrl} does not answer. Nothing was changed.`));
      return 1;
    }
  } catch (error) {
    const detail = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
    if (/cert|tls|self-signed|unable to verify/iu.test(detail)) {
      err(formatErrorLine(icons.bad, `${broamUrl} has a certificate that Node.js does not trust. Pass --ca-file <file> or set NODE_EXTRA_CA_CERTS. Nothing was changed.`));
    } else {
      err(formatErrorLine(icons.bad, `${broamUrl} does not answer. Nothing was changed.`));
    }
    return 1;
  }

  // 2. Discover local T3 Code server.
  const baseDirFlag = typeof parsed.values["t3-base-dir"] === "string" ? parsed.values["t3-base-dir"] : undefined;
  const server: RunningT3Server | null = await (deps.discoverServer ?? discoverT3Server)({
    home,
    env,
    ...(baseDirFlag === undefined ? {} : { baseDir: baseDirFlag }),
    fetchImpl,
  });
  if (server === null) {
    err(formatErrorLine(icons.bad, "No running T3 Code server was found here. Start it with `t3 serve --lan` or `t3 up` and run this again. Nothing was changed."));
    return 1;
  }

  // 3. Discover T3 Code provider instances and Xolotl client keys.
  const instances = (deps.discoverInstancesFn ?? discoverInstances)({ home, stateDir: server.stateDir, env });
  const installed = instances.filter((instance) => instance.installed);
  if (installed.length === 0) {
    err(formatErrorLine(icons.bad, "T3 Code has no Claude Code, Codex or Antigravity installed here. Nothing was changed."));
    return 1;
  }

  const keyResult = (deps.discoverKeysFn ?? discoverClientKeys)({ instances: installed, etcDir });
  if (keyResult.withoutXolotl.length > 0) {
    const names = listNames(keyResult.withoutXolotl.map((agent) => AGENT_NAMES[agent]));
    const verb = keyResult.withoutXolotl.length === 1 ? "does" : "do";
    const pronoun = keyResult.withoutXolotl.length === 1 ? "it" : "them";
    err(formatErrorLine(icons.bad, `${names} here ${verb} not go through Xolotl, so Broam cannot see what it uses. Point ${pronoun} at Xolotl first:\nhttps://wyrd.foo/docs/xolotl/clients`));
    return 1;
  }
  if (keyResult.keys.length === 0) {
    err(formatErrorLine(icons.bad, "No coding agent here goes through Xolotl, so Broam cannot identify this workspace. Point an agent at Xolotl first:\nhttps://wyrd.foo/docs/xolotl/clients"));
    return 1;
  }

  // 4. Create one-time pairing code and join workspace with Broam.
  let pairingCode: string;
  try {
    pairingCode = (deps.createPairingCode ?? defaultCreatePairingCode)(server.baseDir, env);
  } catch (error) {
    err(formatErrorLine(icons.bad, `Could not create a T3 Code pairing code (${(error as Error).message}). Make sure \`t3\` is installed and the server is running. Nothing was changed.`));
    return 1;
  }

  const explicitT3Url = typeof parsed.values["t3-code-url"] === "string" ? parsed.values["t3-code-url"] : undefined;
  const addresses = candidateAddresses({
    host: server.host,
    port: server.port,
    origin: server.origin,
    broamUrl,
    ...(explicitT3Url === undefined ? {} : { explicitUrl: explicitT3Url }),
  });

  const joinPayload: JoinRequest = {
    server: { id: server.id, name: server.name },
    addresses,
    "pairing-code": pairingCode,
    "client-keys": keyResult.keys.map((group) => ({ sha256: group.sha256, "coding-agents": [...group["coding-agents"]] })),
  };

  let joined: JoinAnswer;
  try {
    const response = await fetchImpl(`${broamUrl}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(joinPayload),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    const body = (await response.json().catch(() => null)) as JoinAnswer | ErrorAnswer | null;
    if (response.status !== 200 || body === null || !("token" in body)) {
      const apiError = body !== null && "error" in body ? body.error : undefined;
      if (apiError?.code === "server-unreachable") {
        const tried = apiError.tried ?? [];
        const maxLen = tried.reduce((max, item) => Math.max(max, item.address.length), 0);
        const lines = [
          "Broam cannot reach this T3 Code server. It tried",
          ...tried.map((item) => `  ${item.address.padEnd(maxLen)}   ${item.result.toLowerCase()}`),
          "If it only listens on this computer, start it with",
          "  t3 serve --lan",
          "If it has another address, add it to the command:",
          "  --t3-code-url <address>",
          "Nothing was changed.",
        ];
        err(formatErrorLine(icons.bad, lines.join("\n")));
      } else {
        const message = apiError?.message ?? `${broamUrl}/v1/workspaces answered with status ${response.status}.`;
        err(formatErrorLine(icons.bad, `${message}\nNothing was changed.`));
      }
      return 1;
    }
    joined = body;
  } catch (error) {
    err(formatErrorLine(icons.bad, `Could not reach ${broamUrl} while joining (${(error as Error).message}). Nothing was changed.`));
    return 1;
  }

  // 5. Copy the standalone single-file hook script to the user's data folder (only if missing or changed).
  const defaultHookSource = new URL(import.meta.url.endsWith(".mjs") ? "./hook.mjs" : "./main.ts", import.meta.url).pathname;
  const hookSourceFile = deps.hookSourceFile ?? defaultHookSource;
  const hookBytes = readFileSync(hookSourceFile);
  if (!existsSync(paths.hookScript) || !readFileSync(paths.hookScript).equals(hookBytes)) {
    writeAtomic(paths.hookScript, hookBytes, 0o755, 0o755);
  }

  const commandFor = (moment: "begin" | "end", agent: CodingAgent): string => shellCommand([nodePath, paths.hookScript, moment, agent]);

  // 6. Plan machine-wide writes for Claude Code and Codex, applying both in at most ONE sudo prompt.
  const claudeInstances = installed.filter((i) => i.agent === "claude-code");
  const codexInstances = installed.filter((i) => i.agent === "codex");
  const antigravityInstances = installed.filter((i) => i.agent === "antigravity");

  const claudeManaged = claudeInstances.length > 0 && isClaudeManagedElsewhere(etcDir);
  const codexManaged = codexInstances.length > 0 && isCodexManagedInToml(etcDir);

  const claudeSystemFile = join(etcDir, "claude-code", "managed-settings.d", "broam.json");
  const codexSystemFile = join(etcDir, "codex", "hooks.json");

  const privilegedOps: PrivilegedOp[] = [];
  let claudeNeedsSystemWrite = false;
  let codexNeedsSystemWrite = false;

  if (claudeInstances.length > 0 && !claudeManaged) {
    const existing = existsSync(claudeSystemFile) ? readFileSync(claudeSystemFile, "utf8") : null;
    const change = mergePromptAndStopHooks(existing, "claude-code", commandFor("begin", "claude-code"), commandFor("end", "claude-code"), claudeSystemFile);
    if (change.changed && change.content !== null) {
      privilegedOps.push({ path: claudeSystemFile, content: change.content, mode: 0o644 });
      claudeNeedsSystemWrite = true;
    }
  }
  if (codexInstances.length > 0 && !codexManaged) {
    const existing = existsSync(codexSystemFile) ? readFileSync(codexSystemFile, "utf8") : null;
    const change = mergePromptAndStopHooks(existing, "codex", commandFor("begin", "codex"), commandFor("end", "codex"), codexSystemFile);
    if (change.changed && change.content !== null) {
      privilegedOps.push({ path: codexSystemFile, content: change.content, mode: 0o644 });
      codexNeedsSystemWrite = true;
    }
  }

  let systemSucceeded = true;
  if (privilegedOps.length > 0) {
    const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
    const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;
    const cliScriptPath = deps.cliScriptPath ?? new URL("./cli.mjs", import.meta.url).pathname;
    const apply = deps.applyPrivileged ?? ((ops) => defaultApplyPrivileged(ops, { etcDir, isRoot, isInteractive, nodePath, cliScriptPath }));
    systemSucceeded = apply(privilegedOps);
  }

  // Install user-home fallbacks when machine-wide installation could not run.
  const hookLines: string[] = [];
  const installUserFallback = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string): void => {
    const seenHomes = new Set<string>();
    for (const instance of list) {
      const target = join(instance.homeDir, fileName);
      if (!seenHomes.has(target)) {
        seenHomes.add(target);
        const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
        const change = mergePromptAndStopHooks(existing, agent, commandFor("begin", agent), commandFor("end", agent), target);
        if (change.changed && change.content !== null) writeAtomic(target, change.content, 0o644, 0o755);
      }
      const label = list.length > 1 || instance.hasCustomHome ? `${AGENT_NAMES[agent]} (${instance.name})` : AGENT_NAMES[agent];
      const shown = shortPath(target, home);
      if (agent === "claude-code") {
        hookLines.push(`${icons.warn} ${label.padEnd(12)} its hook is in ${shown}. It works from there too.`);
      } else {
        hookLines.push(`${icons.warn} ${label.padEnd(12)} its hook is in ${shown}, and Codex skips it until you approve it: start codex, type /hooks, and trust "broam-hook".`);
      }
    }
  };

  const removeLeftoverUserHooks = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string): void => {
    const seenHomes = new Set<string>();
    for (const instance of list) {
      const target = join(instance.homeDir, fileName);
      if (seenHomes.has(target) || !existsSync(target)) continue;
      seenHomes.add(target);
      const change = removePromptAndStopHooks(readFileSync(target, "utf8"), agent, target);
      if (!change.changed) continue;
      if (change.content === null) rmSync(target, { force: true });
      else writeAtomic(target, change.content, 0o644, 0o755);
    }
  };

  if (claudeInstances.length === 0) {
    hookLines.push(`${icons.dim} ${"Claude Code".padEnd(12)} not installed in T3 Code, skipped`);
  } else if (claudeManaged) {
    removeLeftoverUserHooks(claudeInstances, "claude-code", "settings.json");
    hookLines.push(`${icons.ok} ${"Claude Code".padEnd(12)} hook already managed for the whole machine`);
  } else if (systemSucceeded || !claudeNeedsSystemWrite) {
    removeLeftoverUserHooks(claudeInstances, "claude-code", "settings.json");
    hookLines.push(`${icons.ok} ${"Claude Code".padEnd(12)} hook installed for the whole machine`);
  } else {
    installUserFallback(claudeInstances, "claude-code", "settings.json");
  }

  if (codexInstances.length === 0) {
    hookLines.push(`${icons.dim} ${"Codex".padEnd(12)} not installed in T3 Code, skipped`);
  } else if (codexManaged) {
    removeLeftoverUserHooks(codexInstances, "codex", "hooks.json");
    hookLines.push(`${icons.ok} ${"Codex".padEnd(12)} hook already managed for the whole machine`);
  } else if (systemSucceeded || !codexNeedsSystemWrite) {
    removeLeftoverUserHooks(codexInstances, "codex", "hooks.json");
    hookLines.push(`${icons.ok} ${"Codex".padEnd(12)} hook installed for the whole machine`);
  } else {
    installUserFallback(codexInstances, "codex", "hooks.json");
  }

  if (antigravityInstances.length === 0) {
    hookLines.push(`${icons.dim} ${"Antigravity".padEnd(12)} not installed in T3 Code, skipped`);
  } else {
    for (const instance of antigravityInstances) {
      const target = join(instance.homeDir, "config", "hooks.json");
      const isLink = existsSync(target) && lstatSync(target).isSymbolicLink();
      const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
      const label = antigravityInstances.length > 1 || instance.hasCustomHome ? `Antigravity (${instance.name})` : "Antigravity";
      if (isLink && existing !== null && hasBroamAntigravityHook(existing)) {
        hookLines.push(`${icons.ok} ${label.padEnd(12)} hook already managed in T3 Code's profile`);
      } else {
        const change = mergeAntigravityHooks(existing, commandFor("begin", "antigravity"), commandFor("end", "antigravity"), target);
        if (change.changed && change.content !== null) {
          const writeTarget = isLink ? realpathSync(target) : target;
          writeAtomic(writeTarget, change.content, 0o644, 0o755);
        }
        hookLines.push(`${icons.ok} ${label.padEnd(12)} hook installed in T3 Code's profile for it`);
      }
    }
  }

  // 7. Store the workspace token (0600) and hook.yml BEFORE asking the trial question.
  writeAtomic(paths.tokenFile, `${joined.token}\n`, 0o600, 0o700);
  const nextHookYaml = formatHookConfig({ broamUrl, tokenFile: shortPath(paths.tokenFile, home), ...(caFile === undefined ? {} : { caFile }) });
  if (!existsSync(paths.configFile) || readFileSync(paths.configFile, "utf8") !== nextHookYaml) {
    writeAtomic(paths.configFile, nextHookYaml, 0o644, 0o755);
  }

  // 8. Trial question using the stored configuration and token (activates the new token and marks instances set up).
  let trialMs: number;
  try {
    const loaded = loadHook({ arguments: ["--config", paths.configFile], environment: env, folder: home, home });
    if (loaded.value["ca-file"] !== undefined) trust(loaded.value["ca-file"], loaded.originOf(["ca-file"]).name);
    const token = await readSecret(loaded.value.token, loaded.value.vault, loaded.originOf(["token"]).folder);
    const started = performance.now();
    const trialResponse = await fetchImpl(`${loaded.value["broam-url"].replace(/\/+$/u, "")}/v1/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ "coding-agent": installed[0]!.agent, conversation: "broam-hook-setup", "waits-for": 1800, trial: true }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    trialMs = Math.max(1, Math.round(performance.now() - started));
    if (trialResponse.status !== 200) {
      err(formatErrorLine(icons.bad, `Trial question failed (${broamUrl}/v1/turns answered with status ${trialResponse.status}).`));
      return 1;
    }
  } catch (error) {
    err(formatErrorLine(icons.bad, `Trial question failed: ${(error as Error).message}`));
    return 1;
  }

  // 9. Report everything clearly.
  out(`${icons.ok} Broam ${joined["broam-version"]} at ${broamUrl}`);
  out(`${icons.ok} T3 Code${server.serverVersion ? ` ${server.serverVersion}` : ""}, server "${joined.workspace.name}"`);
  for (const key of joined["client-keys"]) {
    const matching = keyResult.keys.find((entry) => entry.sha256 === key.sha256);
    const agentList = matching ? listNames(matching["coding-agents"].map((a) => AGENT_NAMES[a])) : "this workspace";
    out(`${icons.ok} Xolotl key of ${agentList}: ${key["client-id"]}`);
  }
  out(`${icons.ok} Broam reaches this server at ${joined.address}`);
  for (const line of hookLines) out(line);
  out(`${icons.ok} Trial question answered by Broam in ${trialMs} ms`);
  out("");
  out(`${joined.workspace.name} has joined. The budget page shows each agent as "holds threads" once its hook has asked, at its next turn.`);
  if (!joined["limits-set"]) out("There are no budgets yet, so nothing waits now.");
  else if (!joined.held) out('This workspace is set to "Measured only" on the budget page.');
  return 0;
}

/** Runs `broam-hook remove`. Takes out everything `setup` wrote and leaves all other hooks/files untouched. */
export async function runRemove(args: readonly string[], deps: SetupDeps = {}): Promise<number> {
  let parsed: { readonly values: Record<string, string | boolean | undefined>; readonly positionals: string[] };
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        "t3-base-dir": { type: "string" },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    (deps.stderr ?? console.error)(`${(error as Error).message}\n\n${REMOVE_HELP}`);
    return 2;
  }

  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  if (parsed.values["help"] === true) {
    out(REMOVE_HELP);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    err(`Unexpected argument "${parsed.positionals[0]}".\n\n${REMOVE_HELP}`);
    return 2;
  }

  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const etcDir = deps.etcDir ?? "/etc";
  const nodePath = deps.nodePath ?? process.execPath;
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);

  const removed: string[] = [];

  // 1. Machine-wide hook files (/etc/claude-code/managed-settings.d/broam.json, /etc/codex/hooks.json).
  const privilegedOps: PrivilegedOp[] = [];
  const claudeSystemFile = join(etcDir, "claude-code", "managed-settings.d", "broam.json");
  if (existsSync(claudeSystemFile)) {
    const change = removePromptAndStopHooks(readFileSync(claudeSystemFile, "utf8"), "claude-code", claudeSystemFile);
    if (change.changed) privilegedOps.push({ path: claudeSystemFile, content: change.content, mode: 0o644 });
  }
  const codexSystemFile = join(etcDir, "codex", "hooks.json");
  if (existsSync(codexSystemFile)) {
    const change = removePromptAndStopHooks(readFileSync(codexSystemFile, "utf8"), "codex", codexSystemFile);
    if (change.changed) privilegedOps.push({ path: codexSystemFile, content: change.content, mode: 0o644 });
  }

  if (privilegedOps.length > 0) {
    const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
    const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;
    const cliScriptPath = deps.cliScriptPath ?? new URL("./cli.mjs", import.meta.url).pathname;
    const apply = deps.applyPrivileged ?? ((ops) => defaultApplyPrivileged(ops, { etcDir, isRoot, isInteractive, nodePath, cliScriptPath }));
    if (!apply(privilegedOps)) {
      err(formatErrorLine(icons.bad, `Administrator rights are needed to remove Broam's machine-wide hooks (${privilegedOps.map((o) => o.path).join(", ")}).`));
      return 1;
    }
    for (const op of privilegedOps) removed.push(op.path);
  }

  // 2. Collect all Claude Code, Codex and Antigravity user-home/profile locations.
  const baseDirFlag = typeof parsed.values["t3-base-dir"] === "string" ? parsed.values["t3-base-dir"] : undefined;
  const baseDir = resolve(expandHome(baseDirFlag ?? env["T3CODE_HOME"] ?? join(home, ".t3"), home));
  const claudeSettingsFiles = new Set<string>([join(home, ".claude", "settings.json")]);
  const codexHookFiles = new Set<string>([join(home, ".codex", "hooks.json")]);
  const antigravityHookFiles = new Set<string>();

  if (env["CLAUDE_CONFIG_DIR"]?.trim()) claudeSettingsFiles.add(join(resolve(expandHome(env["CLAUDE_CONFIG_DIR"].trim(), home)), "settings.json"));
  if (env["CODEX_HOME"]?.trim()) codexHookFiles.add(join(resolve(expandHome(env["CODEX_HOME"].trim(), home)), "hooks.json"));

  for (const variant of ["userdata", "dev"] as const) {
    const stateDir = join(baseDir, variant);
    if (!existsSync(stateDir)) continue;
    const instances = (deps.discoverInstancesFn ?? discoverInstances)({ home, stateDir, env });
    for (const instance of instances) {
      if (instance.agent === "claude-code") claudeSettingsFiles.add(join(instance.homeDir, "settings.json"));
      else if (instance.agent === "codex") codexHookFiles.add(join(instance.homeDir, "hooks.json"));
      else antigravityHookFiles.add(join(instance.homeDir, "config", "hooks.json"));
    }
    antigravityHookFiles.add(join(antigravityProfileDir(stateDir, "antigravity"), "config", "hooks.json"));
    const agyRoot = join(stateDir, "providers", "antigravity");
    if (existsSync(agyRoot)) {
      for (const child of readdirSync(agyRoot)) antigravityHookFiles.add(join(agyRoot, child, "config", "hooks.json"));
    }
  }

  for (const file of claudeSettingsFiles) {
    if (!existsSync(file)) continue;
    const change = removePromptAndStopHooks(readFileSync(file, "utf8"), "claude-code", file);
    if (!change.changed) continue;
    if (change.content === null) rmSync(file, { force: true });
    else writeAtomic(file, change.content, 0o644, 0o755);
    removed.push(shortPath(file, home));
  }

  for (const file of codexHookFiles) {
    if (!existsSync(file)) continue;
    const change = removePromptAndStopHooks(readFileSync(file, "utf8"), "codex", file);
    if (!change.changed) continue;
    if (change.content === null) rmSync(file, { force: true });
    else writeAtomic(file, change.content, 0o644, 0o755);
    removed.push(shortPath(file, home));
  }

  for (const file of antigravityHookFiles) {
    if (!existsSync(file)) continue;
    const isLink = lstatSync(file).isSymbolicLink();
    const change = removeAntigravityHooks(readFileSync(file, "utf8"), file);
    if (!change.changed) continue;
    if (isLink) {
      // Preserve dotfiles-managed symlinks by updating the target in place rather than unlinking the link.
      writeAtomic(realpathSync(file), change.content ?? "{}\n", 0o644, 0o755);
    } else if (change.content === null) {
      rmSync(file, { force: true });
    } else {
      writeAtomic(file, change.content, 0o644, 0o755);
    }
    removed.push(shortPath(file, home));
  }

  // 3. Remove Broam's own hook.yml, workspace-token, and copied broam-hook.mjs.
  for (const [file, dir] of [
    [paths.configFile, paths.configDir],
    [paths.tokenFile, paths.stateDir],
    [paths.hookScript, paths.dataDir],
  ] as const) {
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    removeEmptyDir(dir);
    removed.push(shortPath(file, home));
  }

  if (removed.length === 0) {
    out("Nothing of Broam was installed here.");
    return 0;
  }
  for (const item of removed) out(`${icons.ok} Removed ${item}`);
  out("");
  out("Broam's hook, settings and token have been removed. To remove this workspace from Broam itself, press Remove beside it on the budget page.");
  return 0;
}
