import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";
import { parse as parseYaml } from "yaml";

import { trust } from "../configuration/authorities.ts";
import type { CodingAgent, ErrorAnswer, JoinAnswer, JoinRequest } from "../interface/v0-2/http-api.generated.ts";
import { addTools, foundIn, openToolList, removeTools, TOOLS_ENTRY, type ToolList } from "./tool-list.ts";
import { antigravityProfileDir, broamUserPaths, candidateAddresses, discoverClientKeys, discoverInstances, discoverT3Server, expandHome, type ClientKeyGroup, type DiscoveredInstance, type KeyDiscoveryIssue, type RunningT3Server } from "./discover.ts";
import {
  ANTIGRAVITY_GROUP,
  caFileIn,
  classifyHookYaml,
  findReferencingEvents,
  formatSystemHookJson,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  hookDigestForBytes,
  hookFileMatchesName,
  hookFilenameForBytes,
  isOwnedLauncher,
  isRecognizedSystemHookFile,
  mergeAntigravityHooks,
  mergeHookYaml,
  mergePromptAndStopHooks,
  parseContentAddressedHookName,
  redactUrl,
  removeAntigravityHooks,
  removeHookYaml,
  removePromptAndStopHooks,
  serversIn,
  sha256Hex,
  shellCommand,
  TOOLS_LAUNCHER,
  toolsLauncher,
  withoutServer,
} from "./files.ts";

const AGENT_NAMES: Record<CodingAgent, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const listNames = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);

/** Fixed machine-wide destinations (constants in code, never taken from input). */
export const SYSTEM_HOOK_DIR = "/usr/local/lib/broam";
export const SYSTEM_CLAUDE_FILE = "/etc/claude-code/managed-settings.d/broam.json";
export const SYSTEM_CODEX_FILE = "/etc/codex/hooks.json";

const MAX_CONFLICT_RETRIES = 4;
const CONFLICT_EXIT_CODE = 75;
const UNSAFE_PATH_EXIT_CODE = 76;

/** What `setup` and `remove` end with when all is done but T3 Code's list, so that a script knows to run them again. */
export const DONE_IN_PART = 3;

export const SETUP_HELP = `Usage: broam-hook setup [<Broam's address>] [options]

Joins this workspace to Broam, installs Broam's hook for Claude Code, Codex and Antigravity, and gives them Broam's tools through T3 Code.

Example: npx @wyrd-company/broam-hook setup https://broam.example.com

  --t3-code-url <address>     Where Broam can reach this machine's T3 Code server.
  --t3-base-dir <folder>      T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --ca-file <file>            PEM file of extra certificate authorities to trust.
  --key-file <inst>=<file>    Supply an instance's Xolotl key from a private (0600/0400) file (repeatable).
                              '*=<file>' is the key of every instance that has no --key-file of its own.
  --user                      Install in each provider's home folder instead of machine-wide.
  --no-color                  Do not colour output.
  -h, --help                  Show this.

Exit codes:
  0  The workspace joined.
  1  It could not finish.
  2  The command is none.
  3  The workspace joined, and T3 Code did not take the tools. Do what the output says and run this again.`;

export const REMOVE_HELP = `Usage: broam-hook remove [options]

Takes out Broam's hooks, tools and settings from this workspace.

Example: npx @wyrd-company/broam-hook remove

  --t3-base-dir <folder>   T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --no-color               Do not colour output.
  -h, --help               Show this.

Exit codes:
  0  Done.
  1  It could not finish.
  2  The command is none.
  3  All but the tools is out, because T3 Code did not let go of them. Run this again.`;

/**
 * Constant POSIX shell script for machine-wide creation/upgrade.
 * Receives 5 lines over stdin directly from memory (`setup` never deletes any hook file):
 *   1. hook_b64            (empty = skip; filename derived IN SCRIPT from sha256sum; create-only via ln)
 *   2. claude_b64          (empty = skip)
 *   3. claude_expected_b64 (empty = create-only via ln; non-empty = upgrade after cmp -s)
 *   4. codex_b64           (empty = skip)
 *   5. codex_expected_b64  (empty = create-only via ln; non-empty = upgrade after cmp -s)
 */
export const PRIVILEGED_INSTALL_SCRIPT = `set -eu
tmp=""
trap '/usr/bin/rm -f "$tmp" 2>/dev/null || true' EXIT
check_no_link() { [ ! -L "$1" ] || exit ${UNSAFE_PATH_EXIT_CODE}; }
check_no_link /usr
check_no_link /usr/local
check_no_link /usr/local/lib
check_no_link /usr/local/lib/broam
check_no_link /etc
check_no_link /etc/claude-code
check_no_link /etc/claude-code/managed-settings.d
check_no_link /etc/claude-code/managed-settings.d/broam.json
check_no_link /etc/codex
check_no_link /etc/codex/hooks.json
IFS= read -r hook_b64
IFS= read -r claude_b64
IFS= read -r claude_expected_b64
IFS= read -r codex_b64
IFS= read -r codex_expected_b64
if [ -n "$hook_b64" ]; then
  [ -d /usr/local/lib/broam ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /usr/local/lib/broam
  tmp="$(/usr/bin/mktemp /usr/local/lib/broam/.broam-tmp.XXXXXX)"
  printf '%s' "$hook_b64" | /usr/bin/base64 -d > "$tmp"
  /usr/bin/chmod 0755 "$tmp"
  /usr/bin/chown 0:0 "$tmp"
  hash="$(/usr/bin/sha256sum "$tmp" | /usr/bin/cut -c1-16)"
  dest="/usr/local/lib/broam/broam-hook-\${hash}.mjs"
  check_no_link "$dest"
  if ! /usr/bin/ln "$tmp" "$dest" 2>/dev/null; then
    /usr/bin/cmp -s "$tmp" "$dest" || exit ${CONFLICT_EXIT_CODE}
  fi
  /usr/bin/rm -f "$tmp"
  tmp=""
fi
if [ -n "$claude_b64" ]; then
  [ -d /etc/claude-code ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/claude-code
  [ -d /etc/claude-code/managed-settings.d ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/claude-code/managed-settings.d
  tmp="$(/usr/bin/mktemp /etc/claude-code/managed-settings.d/.broam-tmp.XXXXXX)"
  printf '%s' "$claude_b64" | /usr/bin/base64 -d > "$tmp"
  /usr/bin/chmod 0644 "$tmp"
  /usr/bin/chown 0:0 "$tmp"
  if [ -n "$claude_expected_b64" ]; then
    [ -f /etc/claude-code/managed-settings.d/broam.json ] || exit ${CONFLICT_EXIT_CODE}
    printf '%s' "$claude_expected_b64" | /usr/bin/base64 -d | /usr/bin/cmp -s - /etc/claude-code/managed-settings.d/broam.json || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/mv -f "$tmp" /etc/claude-code/managed-settings.d/broam.json
  else
    /usr/bin/ln "$tmp" /etc/claude-code/managed-settings.d/broam.json || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/rm -f "$tmp"
  fi
  tmp=""
fi
if [ -n "$codex_b64" ]; then
  [ -d /etc/codex ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/codex
  tmp="$(/usr/bin/mktemp /etc/codex/.broam-tmp.XXXXXX)"
  printf '%s' "$codex_b64" | /usr/bin/base64 -d > "$tmp"
  /usr/bin/chmod 0644 "$tmp"
  /usr/bin/chown 0:0 "$tmp"
  if [ -n "$codex_expected_b64" ]; then
    [ -f /etc/codex/hooks.json ] || exit ${CONFLICT_EXIT_CODE}
    printf '%s' "$codex_expected_b64" | /usr/bin/base64 -d | /usr/bin/cmp -s - /etc/codex/hooks.json || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/mv -f "$tmp" /etc/codex/hooks.json
  else
    /usr/bin/ln "$tmp" /etc/codex/hooks.json || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/rm -f "$tmp"
  fi
  tmp=""
fi
`;

/**
 * Constant POSIX shell script for machine-wide removal.
 * Compares live config bytes via `/usr/bin/cmp -s -` and verifies every content-addressed hook
 * file via `/usr/bin/sha256sum` right before `/usr/bin/rm -f`.
 */
export const PRIVILEGED_REMOVE_SCRIPT = `set -eu
check_no_link() { [ ! -L "$1" ] || exit ${UNSAFE_PATH_EXIT_CODE}; }
check_no_link /usr
check_no_link /usr/local
check_no_link /usr/local/lib
check_no_link /usr/local/lib/broam
check_no_link /etc
check_no_link /etc/claude-code
check_no_link /etc/claude-code/managed-settings.d
check_no_link /etc/claude-code/managed-settings.d/broam.json
check_no_link /etc/codex
check_no_link /etc/codex/hooks.json
IFS= read -r claude_b64
IFS= read -r codex_b64
IFS= read -r hook_hashes
if [ -n "$claude_b64" ]; then
  [ -f /etc/claude-code/managed-settings.d/broam.json ] || exit ${CONFLICT_EXIT_CODE}
  printf '%s' "$claude_b64" | /usr/bin/base64 -d | /usr/bin/cmp -s - /etc/claude-code/managed-settings.d/broam.json || exit ${CONFLICT_EXIT_CODE}
  /usr/bin/rm -f /etc/claude-code/managed-settings.d/broam.json
fi
if [ -n "$codex_b64" ]; then
  [ -f /etc/codex/hooks.json ] || exit ${CONFLICT_EXIT_CODE}
  printf '%s' "$codex_b64" | /usr/bin/base64 -d | /usr/bin/cmp -s - /etc/codex/hooks.json || exit ${CONFLICT_EXIT_CODE}
  /usr/bin/rm -f /etc/codex/hooks.json
fi
removed_any=0
for h in $hook_hashes; do
  case "$h" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) exit ${UNSAFE_PATH_EXIT_CODE} ;;
  esac
  f="/usr/local/lib/broam/broam-hook-\${h}.mjs"
  check_no_link "$f"
  [ -f "$f" ] || exit ${CONFLICT_EXIT_CODE}
  actual="$(/usr/bin/sha256sum "$f" | /usr/bin/cut -c1-16)"
  [ "$actual" = "$h" ] || exit ${CONFLICT_EXIT_CODE}
  /usr/bin/rm -f "$f"
  removed_any=1
done
if [ "$removed_any" = "1" ]; then
  /usr/bin/rmdir /usr/local/lib/broam 2>/dev/null || true
fi
`;

export interface SystemInstallPayload {
  readonly hook?: Buffer;
  readonly claude?: Buffer;
  readonly claudeExpected?: Buffer;
  readonly codex?: Buffer;
  readonly codexExpected?: Buffer;
}

export interface SystemRemovePayload {
  readonly claudeExpected?: Buffer;
  readonly codexExpected?: Buffer;
  readonly hookHashes?: readonly string[];
}

export type PrivilegedResult = "ok" | "conflict" | "denied" | "unsafe";
export interface TrialRunResult { readonly ok: boolean; readonly elapsedMs: number; readonly error?: string }

export interface SetupDeps {
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly systemRoot?: string;
  readonly adminUid?: number;
  readonly nodePath?: string;
  readonly hookSourceFile?: string;
  readonly fetchImpl?: typeof fetch;
  readonly isRoot?: boolean;
  readonly isInteractive?: boolean;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly discoverServer?: typeof discoverT3Server;
  readonly discoverInstancesFn?: typeof discoverInstances;
  readonly discoverKeysFn?: typeof discoverClientKeys;
  readonly createPairingCode?: (baseDir: string, env: Readonly<Record<string, string | undefined>>) => string;
  readonly applySystemInstall?: (payload: SystemInstallPayload) => PrivilegedResult;
  readonly applySystemRemove?: (payload: SystemRemovePayload) => PrivilegedResult;
  readonly confirmUserFallback?: (reason: string) => Promise<boolean>;
  readonly promptForKey?: (instance: DiscoveredInstance) => Promise<string | null>;
  readonly openToolList?: (server: RunningT3Server, env: Readonly<Record<string, string | undefined>>) => Promise<ToolList>;
  readonly runTrialCommand?: (command: string, agent: CodingAgent, env: Readonly<Record<string, string | undefined>>) => Promise<TrialRunResult> | TrialRunResult;
  readonly beforeWrite?: (filePath: string) => void;
  readonly onStep?: (stepName: string) => void;
  readonly statfsImpl?: (path: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint };
  readonly writeSyncImpl?: typeof writeSync;
}

function systemPathsFor(systemRoot: string) {
  if (resolve(systemRoot) === "/") {
    return { etcDir: "/etc", hookDir: SYSTEM_HOOK_DIR, claudeFile: SYSTEM_CLAUDE_FILE, codexFile: SYSTEM_CODEX_FILE };
  }
  const root = resolve(systemRoot);
  return {
    etcDir: join(root, "etc"),
    hookDir: join(root, "usr", "local", "lib", "broam"),
    claudeFile: join(root, "etc", "claude-code", "managed-settings.d", "broam.json"),
    codexFile: join(root, "etc", "codex", "hooks.json"),
  };
}

function pathComponents(filePath: string, stopAt: string): string[] {
  const chain: string[] = [];
  let cur = resolve(filePath);
  const root = resolve(stopAt);
  for (;;) {
    chain.push(cur);
    if (cur === root || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  return chain.reverse();
}

export function checkAdminPath(filePath: string, adminUid = 0, stopAt = "/"): string | null {
  const finalPath = resolve(filePath);
  for (const comp of pathComponents(filePath, stopAt)) {
    let st;
    try {
      st = lstatSync(comp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return `${comp} cannot be inspected (${(error as NodeJS.ErrnoException).code ?? String(error)})`;
    }
    if (st.isSymbolicLink()) return `${comp} is a symbolic link`;
    if (st.uid !== adminUid) return `${comp} is owned by uid ${st.uid}, not administrator (uid ${adminUid})`;
    if ((st.mode & 0o022) !== 0) return `${comp} is writable by others (mode 0${(st.mode & 0o7777).toString(8)})`;
    if (comp !== finalPath && !st.isDirectory()) return `${comp} is not a directory`;
    if (comp === finalPath && !st.isFile()) return `${comp} is not a regular file`;
  }
  return null;
}

export function chooseMachineNode(nodePath: string, adminUid = 0): string {
  if (!nodePath.startsWith("/")) return "node";
  const checkChain = (absPath: string): boolean => {
    for (const comp of pathComponents(absPath, "/")) {
      try {
        const st = lstatSync(comp);
        if (st.uid !== adminUid || (!st.isSymbolicLink() && (st.mode & 0o022) !== 0)) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  if (!checkChain(nodePath)) return "node";
  try {
    const real = realpathSync(nodePath);
    if (!checkChain(real)) return "node";
    const st = statSync(real);
    return st.isFile() && (st.mode & 0o111) !== 0 ? nodePath : "node";
  } catch {
    return "node";
  }
}

export function buildPrivilegedInvocation(script: string, options: { readonly isRoot: boolean; readonly isInteractive: boolean }): { readonly cmd: string; readonly args: readonly string[] } {
  const shArgs = ["-eu", "-c", script];
  return options.isRoot ? { cmd: "/bin/sh", args: shArgs } : { cmd: "sudo", args: [...(options.isInteractive ? [] : ["-n"]), "/bin/sh", ...shArgs] };
}

function runPrivilegedPipe(script: string, stdinLines: readonly string[], options: { readonly isRoot: boolean; readonly isInteractive: boolean }): PrivilegedResult {
  const { cmd, args } = buildPrivilegedInvocation(script, options);
  const res = spawnSync(cmd, [...args], { input: `${stdinLines.join("\n")}\n`, stdio: ["pipe", "inherit", "inherit"] });
  if (res.status === 0) return "ok";
  if (res.status === CONFLICT_EXIT_CODE) return "conflict";
  if (res.status === UNSAFE_PATH_EXIT_CODE) return "unsafe";
  return "denied";
}

function defaultApplySystemInstall(payload: SystemInstallPayload, opts: { readonly systemRoot: string; readonly adminUid: number; readonly isRoot: boolean; readonly isInteractive: boolean }): PrivilegedResult {
  if (!payload.hook && !payload.claude && !payload.codex) return "ok";
  if (resolve(opts.systemRoot) === "/") {
    return runPrivilegedPipe(
      PRIVILEGED_INSTALL_SCRIPT,
      [
        payload.hook?.toString("base64") ?? "",
        payload.claude?.toString("base64") ?? "",
        payload.claudeExpected?.toString("base64") ?? "",
        payload.codex?.toString("base64") ?? "",
        payload.codexExpected?.toString("base64") ?? "",
      ],
      opts,
    );
  }
  if (!opts.isRoot) return "denied";
  const paths = systemPathsFor(opts.systemRoot);
  const targets = [paths.claudeFile, paths.codexFile];
  if (payload.hook) targets.push(join(paths.hookDir, hookFilenameForBytes(payload.hook)));
  for (const t of targets) if (checkAdminPath(t, opts.adminUid, opts.systemRoot) !== null) return "unsafe";

  if (payload.hook) {
    const dest = join(paths.hookDir, hookFilenameForBytes(payload.hook));
    mkdirSync(paths.hookDir, { recursive: true, mode: 0o755 });
    const outcome = writeCreateOnly(dest, payload.hook, 0o755, writeSync);
    if (outcome === "conflict") return "conflict";
  }
  const applyConfig = (filePath: string, bytes: Buffer, expected?: Buffer): PrivilegedResult => {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 });
    if (expected) {
      const live = tryReadFile(filePath);
      if (live === null || !live.equals(expected)) return "conflict";
      writeTempAndRename(filePath, bytes, 0o644, writeSync);
      return "ok";
    }
    return writeCreateOnly(filePath, bytes, 0o644, writeSync) === "conflict" ? "conflict" : "ok";
  };
  if (payload.claude && applyConfig(paths.claudeFile, payload.claude, payload.claudeExpected) !== "ok") return "conflict";
  if (payload.codex && applyConfig(paths.codexFile, payload.codex, payload.codexExpected) !== "ok") return "conflict";
  return "ok";
}

function defaultApplySystemRemove(payload: SystemRemovePayload, opts: { readonly systemRoot: string; readonly adminUid: number; readonly isRoot: boolean; readonly isInteractive: boolean }): PrivilegedResult {
  const hookHashes = payload.hookHashes ?? [];
  if (!payload.claudeExpected && !payload.codexExpected && hookHashes.length === 0) return "ok";
  if (resolve(opts.systemRoot) === "/") {
    return runPrivilegedPipe(PRIVILEGED_REMOVE_SCRIPT, [payload.claudeExpected?.toString("base64") ?? "", payload.codexExpected?.toString("base64") ?? "", hookHashes.join(" ")], opts);
  }
  if (!opts.isRoot) return "denied";
  const paths = systemPathsFor(opts.systemRoot);
  const targets = [paths.claudeFile, paths.codexFile, ...hookHashes.map((h) => join(paths.hookDir, `broam-hook-${h}.mjs`))];
  for (const t of targets) if (checkAdminPath(t, opts.adminUid, opts.systemRoot) !== null) return "unsafe";
  if (payload.claudeExpected) {
    const live = tryReadFile(paths.claudeFile);
    if (live === null || !live.equals(payload.claudeExpected)) return "conflict";
    rmSync(paths.claudeFile, { force: true });
  }
  if (payload.codexExpected) {
    const live = tryReadFile(paths.codexFile);
    if (live === null || !live.equals(payload.codexExpected)) return "conflict";
    rmSync(paths.codexFile, { force: true });
  }
  for (const h of hookHashes) {
    const f = join(paths.hookDir, `broam-hook-${h}.mjs`);
    const live = tryReadFile(f);
    if (live === null || !hookFileMatchesName(f, live)) return "conflict";
    rmSync(f, { force: true });
  }
  if (hookHashes.length > 0) removeEmptyDir(paths.hookDir);
  return "ok";
}

// --- Content-addressed hook directory inspection ---

interface ScannedHookDir {
  readonly matched: readonly { readonly file: string; readonly name: string; readonly digest: string; readonly bytes: Buffer }[];
  readonly other: readonly string[];
}

function scanHookDir(dir: string, ignoreNames: ReadonlySet<string> = new Set()): ScannedHookDir {
  if (!existsSync(dir)) return { matched: [], other: [] };
  const matched: { readonly file: string; readonly name: string; readonly digest: string; readonly bytes: Buffer }[] = [];
  const other: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { matched: [], other: [] };
  }
  for (const name of entries.sort()) {
    if (ignoreNames.has(name) || name.startsWith(".broam-tmp")) continue;
    const file = join(dir, name);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      other.push(file);
      continue;
    }
    if (!st.isFile()) {
      other.push(file);
      continue;
    }
    const digest = parseContentAddressedHookName(name);
    const bytes = tryReadFile(file);
    if (digest !== null && bytes !== null && hookDigestForBytes(bytes) === digest) {
      matched.push({ file, name, digest, bytes });
    } else {
      other.push(file);
    }
  }
  return { matched, other };
}

// --- Atomic-only user-home file operations ---

interface InspectedFile {
  readonly requestedPath: string;
  readonly targetPath: string;
  readonly existingDir: string;
  readonly exists: boolean;
  readonly isLink: boolean;
  readonly bytes: Buffer | null;
  readonly mode: number | null;
  readonly uid: number | null;
  readonly gid: number | null;
  readonly nlink: number;
}

function inspectUserTarget(filePath: string): InspectedFile {
  const abs = resolve(filePath);
  let lst;
  try {
    lst = lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${abs} cannot be inspected (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
    let ancestor = dirname(abs);
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error(`${abs} has no existing parent directory.`);
      ancestor = parent;
    }
    if (!statSync(ancestor).isDirectory()) throw new Error(`${ancestor} is not a directory, so ${abs} cannot be created.`);
    return { requestedPath: abs, targetPath: abs, existingDir: ancestor, exists: false, isLink: false, bytes: null, mode: null, uid: null, gid: null, nlink: 0 };
  }
  let isLink = false;
  let targetPath = abs;
  let st = lst;
  if (lst.isSymbolicLink()) {
    isLink = true;
    try {
      targetPath = realpathSync(abs);
      st = statSync(targetPath);
    } catch {
      throw new Error(`${abs} is a symbolic link that cannot be followed.`);
    }
  }
  if (!st.isFile()) throw new Error(`${abs} is not a regular file.`);
  return { requestedPath: abs, targetPath, existingDir: dirname(targetPath), exists: true, isLink, bytes: readFileSync(targetPath), mode: st.mode & 0o7777, uid: st.uid, gid: st.gid, nlink: st.nlink };
}

function assertAtomicReplaceable(inspected: InspectedFile): void {
  if (!inspected.exists) {
    try {
      accessSync(inspected.existingDir, constants.W_OK);
    } catch {
      throw new Error(`${inspected.existingDir} is not writable, so ${inspected.requestedPath} cannot be created.`);
    }
    return;
  }
  try {
    accessSync(inspected.targetPath, constants.W_OK);
  } catch {
    throw new Error(`${inspected.requestedPath} is read-only and cannot be updated safely.`);
  }
  if (inspected.nlink > 1) {
    throw new Error(`${inspected.requestedPath} has ${inspected.nlink} hard links and cannot be replaced atomically without breaking them.`);
  }
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  const myGid = typeof process.getgid === "function" ? process.getgid() : null;
  if ((myUid !== null && inspected.uid !== myUid) || (myGid !== null && inspected.gid !== myGid)) {
    throw new Error(`${inspected.requestedPath} belongs to another owner or group and cannot be replaced safely.`);
  }
  try {
    accessSync(dirname(inspected.targetPath), constants.W_OK);
  } catch {
    throw new Error(`${dirname(inspected.targetPath)} is not writable, so ${inspected.requestedPath} cannot be replaced atomically.`);
  }
}

function checkDiskSpace(planned: readonly { readonly existingDir: string; readonly bytesNeeded: number; readonly label: string }[], statfsImpl: (path: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint }): void {
  const byDev = new Map<number, { readonly dir: string; readonly label: string; bytes: number }>();
  for (const item of planned) {
    if (item.bytesNeeded <= 0) continue;
    const dev = statSync(item.existingDir).dev;
    const entry = byDev.get(dev) ?? { dir: item.existingDir, label: item.label, bytes: 0 };
    entry.bytes += item.bytesNeeded;
    byDev.set(dev, entry);
  }
  for (const entry of byDev.values()) {
    let info;
    try {
      info = statfsImpl(entry.dir);
    } catch {
      continue;
    }
    if (Number(info.bavail) * Number(info.bsize) < entry.bytes + 4096) {
      throw new Error(`Not enough free disk space on ${entry.dir} to update ${entry.label}.`);
    }
  }
}

function writeAllBytes(fd: number, targetPath: string, bytes: Buffer, writeFn: typeof writeSync): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeFn(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error(`Short write while writing ${targetPath} (${offset}/${bytes.length} bytes written).`);
    offset += written;
  }
}

/** Creates a new file atomically via temp + `linkSync` (never overwrites an existing file). */
export function writeCreateOnly(targetPath: string, bytes: Buffer, mode: number, writeFn: typeof writeSync = writeSync): "created" | "already" | "conflict" {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    writeAllBytes(fd, targetPath, bytes, writeFn);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmp, targetPath);
      rmSync(tmp, { force: true });
      return "created";
    } catch (error) {
      rmSync(tmp, { force: true });
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const live = tryReadFile(targetPath);
        return live !== null && live.equals(bytes) ? "already" : "conflict";
      }
      throw error;
    }
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Writes `bytes` completely to a new temp file beside `targetPath`, flushes it, and moves it into place. A short write is an error. */
export function writeTempAndRename(
  targetPath: string,
  bytes: Buffer,
  mode: number,
  writeFn: typeof writeSync = writeSync,
  beforeRename?: () => boolean,
): boolean {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    writeAllBytes(fd, targetPath, bytes, writeFn);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (beforeRename && !beforeRename()) {
      rmSync(tmp, { force: true });
      return false;
    }
    renameSync(tmp, targetPath);
    return true;
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    rmSync(tmp, { force: true });
    throw error;
  }
}

function liveBytesMatch(inspected: InspectedFile): boolean {
  if (!inspected.exists) return !existsSync(inspected.targetPath);
  return existsSync(inspected.targetPath) && readFileSync(inspected.targetPath).equals(inspected.bytes!);
}

function commitUserEdit<T extends { readonly changed: boolean; readonly content: string | null }>(
  filePath: string,
  compute: (existingText: string | null) => T,
  options: {
    readonly newMode?: number;
    readonly forceMode?: number;
    readonly dirMode?: number;
    readonly emptyLinkFallback?: Buffer;
    readonly beforeWrite?: (path: string) => void;
    readonly writeSyncImpl?: typeof writeSync;
  } = {},
): T {
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const inspected = inspectUserTarget(filePath);
    const result = compute(inspected.bytes?.toString("utf8") ?? null);
    if (!result.changed && !(options.forceMode !== undefined && inspected.exists && inspected.mode !== options.forceMode)) return result;
    assertAtomicReplaceable(inspected);
    const nextBytes = result.content === null ? (inspected.isLink ? (options.emptyLinkFallback ?? Buffer.from("{}\n", "utf8")) : null) : Buffer.from(result.content, "utf8");
    if (nextBytes === null) {
      options.beforeWrite?.(inspected.requestedPath);
      if (!liveBytesMatch(inspected)) continue;
      rmSync(inspected.targetPath, { force: true });
      return result;
    }
    if (!inspected.exists) mkdirSync(dirname(inspected.targetPath), { recursive: true, mode: options.dirMode ?? 0o755 });
    const mode = options.forceMode ?? inspected.mode ?? options.newMode ?? 0o644;
    const renamed = writeTempAndRename(inspected.targetPath, nextBytes, mode, options.writeSyncImpl ?? writeSync, () => {
      options.beforeWrite?.(inspected.requestedPath);
      return liveBytesMatch(inspected);
    });
    if (renamed) return result;
  }
  throw new Error(`${filePath} changed while Broam was updating it. Run the command again.`);
}

function removeEmptyDir(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch { /* ignore */ }
}

function tryReadFile(filePath: string): Buffer | null {
  try {
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

function readTokenDigests(file: string): Set<string> {
  const digests = new Set<string>();
  const bytes = tryReadFile(file);
  if (bytes === null) return digests;
  for (const line of bytes.toString("utf8").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (/^[0-9a-f]{64}$/u.test(trimmed)) digests.add(trimmed);
  }
  return digests;
}

/** The mark for a `ca-file` that `setup` wrote. It stands in the file of the token's digests, on a line that they do not read. */
const caFileMark = (path: string): string => `ca-file ${sha256Hex(path)}`;
const hasMark = (file: string, mark: string): boolean => (tryReadFile(file)?.toString("utf8") ?? "").split(/\r?\n/u).includes(mark);

const formatTokenDigests = (digests: Iterable<string>, marks: readonly string[]): Buffer => Buffer.from(`${[...new Set(digests), ...marks].join("\n")}\n`, "utf8");

function defaultCreatePairingCode(baseDir: string, env: Readonly<Record<string, string | undefined>>): string {
  let output: string;
  try {
    output = execFileSync("t3", ["auth", "pairing", "create", "--base-dir", baseDir, "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "5m", "--label", "Broam", "--json"], {
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error("t3 auth pairing create failed.");
  }
  let parsed: { readonly credential?: unknown };
  try {
    parsed = JSON.parse(output) as { readonly credential?: unknown };
  } catch {
    throw new Error("t3 returned invalid JSON.");
  }
  if (typeof parsed.credential !== "string" || parsed.credential === "") throw new Error("t3 did not return a pairing code.");
  return parsed.credential;
}

function readExistingHookSetting(files: readonly string[], key: "broam-url" | "ca-file"): string | undefined {
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseYaml(readFileSync(file, "utf8")) as Record<string, unknown> | null;
      if (parsed && typeof parsed[key] === "string" && parsed[key].trim() !== "") return parsed[key].trim();
    } catch { continue; }
  }
  return undefined;
}

const shortPath = (filePath: string, home: string): string => {
  const rel = relative(home, filePath);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? `~/${rel}` : filePath;
};

function makeIcons(noColor: boolean) {
  const useColor = !noColor && process.env["NO_COLOR"] === undefined && process.stdout.isTTY === true;
  const paint = (color: "green" | "yellow" | "red" | "gray", text: string): string => (useColor ? styleText(color, text) : text);
  return { ok: paint("green", "✓"), warn: paint("yellow", "!"), bad: paint("red", "✗"), dim: paint("gray", "-") };
}

const formatErrorLine = (icon: string, message: string): string => message.split("\n").map((line, i) => (i === 0 ? `${icon} ${line}` : `  ${line}`)).join("\n");

function isClaudeManagedElsewhere(etcDir: string): boolean {
  const mainManaged = tryReadFile(join(etcDir, "claude-code", "managed-settings.json"));
  if (mainManaged !== null && hasBroamPromptAndStopHooks(mainManaged.toString("utf8"), "claude-code")) return true;
  const dir = join(etcDir, "claude-code", "managed-settings.d");
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "broam.json")) {
      const content = tryReadFile(join(dir, file));
      if (content !== null && hasBroamPromptAndStopHooks(content.toString("utf8"), "claude-code")) return true;
    }
  }
  return false;
}

const isCodexManagedInToml = (etcDir: string): boolean => {
  const toml = tryReadFile(join(etcDir, "codex", "config.toml"));
  return toml !== null && hasBroamCodexTomlHook(toml.toString("utf8"));
};

async function defaultConfirmUserFallback(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

async function defaultRunTrialCommand(command: string, agent: CodingAgent, env: Readonly<Record<string, string | undefined>>): Promise<TrialRunResult> {
  const payload = agent === "antigravity" ? JSON.stringify({ conversationId: "broam-hook-setup", invocationNum: 0, trial: true }) : JSON.stringify({ session_id: "broam-hook-setup", trial: true });
  const started = performance.now();
  return new Promise<TrialRunResult>((resolveResult) => {
    const child = spawn("/bin/sh", ["-c", command], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    const finish = (res: TrialRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ok: false, elapsedMs: Math.max(1, Math.round(performance.now() - started)), error: "timed out after 8000 ms" }); }, 8000);
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error: Error) => finish({ ok: false, elapsedMs: Math.max(1, Math.round(performance.now() - started)), error: error.message }));
    child.on("close", (status: number | null) => {
      const elapsedMs = Math.max(1, Math.round(performance.now() - started));
      if (status !== 0) finish({ ok: false, elapsedMs, error: (stderr || `exited with status ${String(status)}`).trim() });
      else if (stderr.trim() !== "") finish({ ok: false, elapsedMs, error: stderr.trim() });
      else finish({ ok: true, elapsedMs });
    });
    child.stdin.end(payload);
  });
}

/** What a person does about a thread whose messages T3 Code refuses since its list of servers has changed. */
const WAIT_FOR_WORK = "T3 Code refuses the messages of such a thread until that work has ended. Let it end, then send the message again. Stop would end the work.";

const instanceLabel = (list: readonly DiscoveredInstance[], instance: DiscoveredInstance): string =>
  list.length > 1 || instance.hasCustomHome ? `${AGENT_NAMES[instance.agent]} (${instance.name})` : AGENT_NAMES[instance.agent];

function readPrivateKeyFile(rawPath: string, home: string): string {
  const filePath = resolve(expandHome(rawPath, home));
  let st;
  try {
    st = statSync(filePath);
  } catch (error) {
    throw new Error(`Key file ${filePath} cannot be read (${(error as NodeJS.ErrnoException).code ?? "stat failed"}).`);
  }
  if (!st.isFile()) throw new Error(`Key file ${filePath} is not a regular file.`);
  if (process.platform !== "win32" && ((typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0)) {
    throw new Error(`Key file ${filePath} must be owned by you and readable only by you (mode 0600 or 0400).`);
  }
  let value: string;
  try {
    value = readFileSync(filePath, "utf8").trim();
  } catch (error) {
    throw new Error(`Key file ${filePath} cannot be read (${(error as NodeJS.ErrnoException).code ?? "read failed"}).`);
  }
  if (value === "") throw new Error(`Key file ${filePath} is empty.`);
  return value;
}

function defaultPromptForKey(label: string): Promise<string | null> {
  if (!process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolveKey) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let buf = "";
    process.stderr.write(`Enter Xolotl client key for ${label} (leave empty to skip): `);
    stdin.setRawMode(true);
    stdin.resume();
    const cleanup = (result: string | null): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
      resolveKey(result);
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\u0003" || ch === "\u0004") { cleanup(null); return; }
        if (ch === "\r" || ch === "\n") {
          const trimmed = buf.trim();
          cleanup(trimmed === "" ? null : trimmed);
          return;
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Runs `broam-hook setup`. Returns 0 on success, 1 on failure, 2 on bad CLI usage, and `DONE_IN_PART` when T3 Code did not take the tools. */
export async function runSetup(args: readonly string[], deps: SetupDeps = {}): Promise<number> {
  let parsed: { readonly values: Record<string, string | boolean | string[] | undefined>; readonly positionals: string[] };
  try {
    parsed = parseArgs({
      args: [...args],
      options: { "t3-code-url": { type: "string" }, "t3-base-dir": { type: "string" }, "ca-file": { type: "string" }, "key-file": { type: "string", multiple: true }, user: { type: "boolean", default: false }, "no-color": { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    (deps.stderr ?? console.error)(`${(error as Error).message}\n\n${SETUP_HELP}`);
    return 2;
  }

  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  if (parsed.values["help"] === true) { out(SETUP_HELP); return 0; }
  if (parsed.positionals.length > 1) { err(`Too many arguments.\n\n${SETUP_HELP}`); return 2; }

  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const systemRoot = deps.systemRoot ?? "/";
  const adminUid = deps.adminUid ?? 0;
  const sysPaths = systemPathsFor(systemRoot);
  const nodePath = deps.nodePath ?? process.execPath;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const statfsImpl = deps.statfsImpl ?? statfsSync;
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);
  const userOnly = parsed.values["user"] === true;

  const rawBroamUrl = parsed.positionals[0]?.trim() || env["BROAM_HOOK_BROAM_URL"]?.trim() || readExistingHookSetting([paths.configFile, join(sysPaths.etcDir, "broam", "hook.yml")], "broam-url");
  if (!rawBroamUrl) { err(`Missing Broam's address.\n\n${SETUP_HELP}`); return 2; }
  if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/u.test(rawBroamUrl)) { err(formatErrorLine(icons.bad, "Broam's address must be an http:// or https:// address without credentials. Nothing was changed.")); return 2; }
  const broamUrl = rawBroamUrl.replace(/\/+$/u, "");

  const explicitCaFile = (typeof parsed.values["ca-file"] === "string" ? parsed.values["ca-file"].trim() : undefined) || env["BROAM_HOOK_CA_FILE"]?.trim() || env["NODE_EXTRA_CA_CERTS"]?.trim();
  const effectiveCaFile = explicitCaFile || readExistingHookSetting([paths.configFile, join(sysPaths.etcDir, "broam", "hook.yml")], "ca-file");
  const caFileToWrite = explicitCaFile ? resolve(expandHome(explicitCaFile, home)) : undefined;
  if (effectiveCaFile) {
    try { trust(resolve(expandHome(effectiveCaFile, home)), "ca-file"); } catch (error) { err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`)); return 1; }
  }

  // 1. Check Broam healthz.
  try {
    const health = await fetchImpl(`${broamUrl}/healthz`, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (health.status !== 200 || (await health.text()).trim() !== "ok") { err(formatErrorLine(icons.bad, `${broamUrl} does not answer. Nothing was changed.`)); return 1; }
  } catch (error) {
    const detail = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
    err(formatErrorLine(icons.bad, /cert|tls|self-signed|unable to verify/iu.test(detail) ? `${broamUrl} has a certificate that Node.js does not trust. Pass --ca-file <file> or set NODE_EXTRA_CA_CERTS. Nothing was changed.` : `${broamUrl} does not answer. Nothing was changed.`));
    return 1;
  }

  // 2. Discover running T3 Code server, instances, and Xolotl client keys.
  const baseDirFlag = typeof parsed.values["t3-base-dir"] === "string" ? parsed.values["t3-base-dir"] : undefined;
  const server: RunningT3Server | null = await (deps.discoverServer ?? discoverT3Server)({ home, env, ...(baseDirFlag ? { baseDir: baseDirFlag } : {}), fetchImpl });
  if (server === null) { err(formatErrorLine(icons.bad, "No running T3 Code server was found here. Start it with `t3 serve --lan` or `t3 up` and run this again. Nothing was changed.")); return 1; }

  const installed = (deps.discoverInstancesFn ?? discoverInstances)({ home, stateDir: server.stateDir, env }).filter((i) => i.installed);
  if (installed.length === 0) { err(formatErrorLine(icons.bad, "T3 Code has no Claude Code, Codex or Antigravity installed here. Nothing was changed.")); return 1; }

  const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;
  const suppliedDigests = new Map<string, string>();
  const rawKeyFiles = Array.isArray(parsed.values["key-file"]) ? parsed.values["key-file"] : [];
  let keyFileForAll: string | null = null;
  for (const spec of rawKeyFiles) {
    const eq = spec.indexOf("=");
    if (eq <= 0 || eq === spec.length - 1) {
      err(formatErrorLine(icons.bad, "--key-file must have the form <instance>=<path>. Nothing was changed."));
      return 2;
    }
    const targetName = spec.slice(0, eq).trim();
    const rawPath = spec.slice(eq + 1).trim();
    if (targetName === "*") {
      keyFileForAll = rawPath;
      continue;
    }
    const matches = installed.filter((i) => i.id === targetName || i.name === targetName);
    const agentMatches = matches.length > 0 ? matches : installed.filter((i) => i.agent === targetName);
    if (agentMatches.length === 0) {
      // Installers written before `*` ask with a made-up name and read the instances here, so the words stay as they are.
      err(formatErrorLine(icons.bad, `Unknown provider instance "${targetName}" for --key-file. Installed: ${installed.map((i) => i.id).join(", ")}. Nothing was changed.`));
      return 2;
    }
    if (agentMatches.length > 1) {
      err(formatErrorLine(icons.bad, `More than one installed instance matches "${targetName}"; name one of: ${agentMatches.map((i) => i.id).join(", ")}. Nothing was changed.`));
      return 2;
    }
    try {
      suppliedDigests.set(agentMatches[0]!.id, sha256Hex(readPrivateKeyFile(rawPath, home)));
    } catch (error) {
      err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
      return 1;
    }
  }

  if (keyFileForAll !== null) {
    try {
      const digest = sha256Hex(readPrivateKeyFile(keyFileForAll, home));
      for (const { id } of installed) if (!suppliedDigests.has(id)) suppliedDigests.set(id, digest);
    } catch (error) {
      err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
      return 1;
    }
  }

  const toDiscover = installed.filter((i) => !suppliedDigests.has(i.id));
  const keyResult = await (deps.discoverKeysFn ?? discoverClientKeys)({ instances: toDiscover, etcDir: sysPaths.etcDir, home });
  const digestByInstance = new Map<string, string>(suppliedDigests);
  for (const [id, digest] of Object.entries(keyResult.byInstance ?? {})) digestByInstance.set(id, digest);

  const skippedIssues: KeyDiscoveryIssue[] = [];
  for (const issue of keyResult.issues ?? []) {
    err(formatErrorLine(icons.warn, `${issue.message}\n  Supply its key with --key-file ${issue.instanceId}=<path> (a file readable only by you).`));
    const inst = installed.find((i) => i.id === issue.instanceId);
    if (inst && (deps.promptForKey !== undefined || isInteractive)) {
      const label = instanceLabel(installed.filter((x) => x.agent === inst.agent), inst);
      const entered = await (deps.promptForKey ? deps.promptForKey(inst) : defaultPromptForKey(label));
      if (entered !== null && entered.trim() !== "") {
        digestByInstance.set(inst.id, sha256Hex(entered.trim()));
        continue;
      }
    }
    skippedIssues.push(issue);
  }

  const skippedIds = new Set(skippedIssues.map((i) => i.instanceId));
  const knownInstances = installed.filter((i) => !skippedIds.has(i.id));
  const keyGroupsMap = new Map<string, Set<CodingAgent>>();
  for (const inst of knownInstances) {
    const digest = digestByInstance.get(inst.id);
    if (digest === undefined) continue;
    const agents = keyGroupsMap.get(digest) ?? new Set<CodingAgent>();
    agents.add(inst.agent);
    keyGroupsMap.set(digest, agents);
  }
  const finalKeys: ClientKeyGroup[] =
    keyGroupsMap.size > 0
      ? [...keyGroupsMap.entries()].map(([digest, agents]) => ({ sha256: digest, "coding-agents": [...agents] }))
      : [...keyResult.keys];

  if (finalKeys.length === 0) {
    if (skippedIssues.length > 0) {
      if (skippedIssues.some((i) => i.kind === "no-gateway")) {
        err("To point an agent at Xolotl first: https://wyrd.foo/docs/xolotl/clients");
      }
      err("Nothing was changed.");
    } else {
      err(formatErrorLine(icons.bad, "No Xolotl client key was found or supplied, so Broam cannot identify this workspace. Supply one with --key-file <instance>=<path> or point an agent at Xolotl first:\nhttps://wyrd.foo/docs/xolotl/clients\nNothing was changed."));
    }
    return 1;
  }

  const claudeInstances = knownInstances.filter((i) => i.agent === "claude-code");
  const codexInstances = knownInstances.filter((i) => i.agent === "codex");
  const antigravityInstances = knownInstances.filter((i) => i.agent === "antigravity");
  const claudeManaged = claudeInstances.length > 0 && isClaudeManagedElsewhere(sysPaths.etcDir);
  const codexManaged = codexInstances.length > 0 && isCodexManagedInToml(sysPaths.etcDir);

  const hookSourceFile = deps.hookSourceFile ?? new URL(import.meta.url.endsWith(".mjs") ? "./hook.mjs" : "./main.ts", import.meta.url).pathname;
  let hookBytes: Buffer;
  try { hookBytes = readFileSync(hookSourceFile); } catch (error) { err(formatErrorLine(icons.bad, `Could not read hook script at ${hookSourceFile}: ${(error as Error).message} Nothing was changed.`)); return 1; }

  const hookFilename = hookFilenameForBytes(hookBytes);
  const sysHookFile = join(sysPaths.hookDir, hookFilename);
  const userHookFile = join(paths.dataDir, hookFilename);
  const ownedHookDirs = new Set([sysPaths.hookDir, paths.dataDir]);

  const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  const machineNode = chooseMachineNode(nodePath, adminUid);
  const sysCmd = (moment: "begin" | "end", agent: CodingAgent): string => shellCommand([machineNode, sysHookFile, moment, agent]);
  const userCmd = (moment: "begin" | "end", agent: CodingAgent): string => shellCommand([nodePath, userHookFile, moment, agent]);
  const recordedDigests = readTokenDigests(paths.tokenDigestFile);

  // 3. Plan machine-wide create-only / exact-upgrade operations (Rules 1 & 2).
  const expectedClaudeBytes = Buffer.from(formatSystemHookJson(sysCmd("begin", "claude-code"), sysCmd("end", "claude-code")), "utf8");
  const expectedCodexBytes = Buffer.from(formatSystemHookJson(sysCmd("begin", "codex"), sysCmd("end", "codex")), "utf8");

  type SysConfigState = "skip" | "already" | "create" | "upgrade" | "existing-other";
  const inspectSysConfig = (enabled: boolean, filePath: string, expectedBytes: Buffer, agent: "claude-code" | "codex"): { state: SysConfigState; existing?: Buffer } => {
    if (!enabled) return { state: "skip" };
    if (!existsSync(filePath)) return { state: "create" };
    const existing = tryReadFile(filePath);
    if (existing === null) return { state: "existing-other" };
    if (existing.equals(expectedBytes)) return { state: "already", existing };
    if (isRecognizedSystemHookFile(existing, agent, sysPaths.hookDir)) return { state: "upgrade", existing };
    return { state: "existing-other", existing };
  };

  let claudeSys = inspectSysConfig(!userOnly && claudeInstances.length > 0 && !claudeManaged, sysPaths.claudeFile, expectedClaudeBytes, "claude-code");
  let codexSys = inspectSysConfig(!userOnly && codexInstances.length > 0 && !codexManaged, sysPaths.codexFile, expectedCodexBytes, "codex");

  let sysHookState: "create" | "already" | "existing-other" = "create";
  if (existsSync(sysHookFile)) {
    const existingHook = tryReadFile(sysHookFile);
    sysHookState = existingHook !== null && existingHook.equals(hookBytes) ? "already" : "existing-other";
  }
  if (sysHookState === "existing-other") {
    if (claudeSys.state === "create" || claudeSys.state === "upgrade") claudeSys = { state: "skip" };
    if (codexSys.state === "create" || codexSys.state === "upgrade") codexSys = { state: "skip" };
  }

  const needSysConfigWrite = claudeSys.state === "create" || claudeSys.state === "upgrade" || codexSys.state === "create" || codexSys.state === "upgrade";
  const needSysHookCreate = sysHookState === "create" && (needSysConfigWrite || claudeSys.state === "already" || codexSys.state === "already");
  let wantSystemAdmin = needSysConfigWrite || needSysHookCreate;

  if (wantSystemAdmin) {
    const checkTargets = [
      sysHookFile,
      ...(claudeSys.state === "create" || claudeSys.state === "upgrade" ? [sysPaths.claudeFile] : []),
      ...(codexSys.state === "create" || codexSys.state === "upgrade" ? [sysPaths.codexFile] : []),
    ];
    let trustProblem: string | null = null;
    for (const target of checkTargets) {
      trustProblem = checkAdminPath(target, adminUid, systemRoot);
      if (trustProblem !== null) break;
    }
    if (trustProblem !== null) {
      err(formatErrorLine(icons.warn, `Cannot install machine-wide: ${trustProblem}.`));
      if (deps.confirmUserFallback !== undefined || isInteractive) {
        const accepted = await (deps.confirmUserFallback ?? defaultConfirmUserFallback)("Install in your user homes instead? [y/N] ");
        if (!accepted) { err("Nothing was changed."); return 1; }
        wantSystemAdmin = false;
        if (claudeSys.state === "create" || claudeSys.state === "upgrade") claudeSys = { state: "skip" };
        if (codexSys.state === "create" || codexSys.state === "upgrade") codexSys = { state: "skip" };
      } else {
        err("Run again with --user to install in each provider's home folder instead. Nothing was changed.");
        return 1;
      }
    }
  }

  /** Whether the tools run from a hook file of this version for the whole machine, which nobody but the administrator can write. Otherwise they run from the one in the user's folder. */
  const hasMachineHook = (): boolean => !userOnly && checkAdminPath(sysHookFile, adminUid, systemRoot) === null && (tryReadFile(sysHookFile)?.equals(hookBytes) ?? false);

  // 4. Preflight ALL user files (hook.yml ownership, JSON/YAML syntax, create-only user hook, atomic replaceability, disk space).
  const preflightUserFiles = (claudeInHomes: boolean, codexInHomes: boolean): void => {
    const spaceChecks: { readonly existingDir: string; readonly bytesNeeded: number; readonly label: string }[] = [];

    const hookYmlInfo = inspectUserTarget(paths.configFile);
    const hookYmlText = hookYmlInfo.bytes?.toString("utf8") ?? null;
    if (classifyHookYaml(hookYmlText, recordedDigests, paths.configFile) === "external") {
      throw new Error(`${paths.configFile} was set up another way and has to be changed there.`);
    }
    assertAtomicReplaceable(hookYmlInfo);
    const previewYaml = mergeHookYaml(hookYmlText, recordedDigests, { broamUrl, token: "brm_preflight_placeholder_token_000000000000", ...(caFileToWrite ? { caFile: caFileToWrite } : {}) }, paths.configFile);
    spaceChecks.push({ existingDir: hookYmlInfo.existingDir, bytesNeeded: Buffer.byteLength(previewYaml.content ?? ""), label: paths.configFile });

    const digestInfo = inspectUserTarget(paths.tokenDigestFile);
    assertAtomicReplaceable(digestInfo);
    spaceChecks.push({ existingDir: digestInfo.existingDir, bytesNeeded: 130, label: paths.tokenDigestFile });

    if (claudeInHomes || codexInHomes || antigravityInstances.length > 0 || !(hasMachineHook() || (wantSystemAdmin && needSysHookCreate))) {
      const scriptInfo = inspectUserTarget(userHookFile);
      if (scriptInfo.exists && !scriptInfo.bytes!.equals(hookBytes)) {
        throw new Error(`${userHookFile} already exists with different contents and will not be overwritten.`);
      }
      if (!scriptInfo.exists) {
        assertAtomicReplaceable(scriptInfo);
        spaceChecks.push({ existingDir: scriptInfo.existingDir, bytesNeeded: hookBytes.length, label: userHookFile });
      }
    }

    const seen = new Set<string>();
    for (const instance of antigravityInstances) {
      const target = join(instance.homeDir, "config", "hooks.json");
      if (seen.has(target)) continue;
      seen.add(target);
      const info = inspectUserTarget(target);
      if (info.isLink && info.bytes !== null && hasBroamAntigravityHook(info.bytes.toString("utf8"))) continue;
      const change = mergeAntigravityHooks(info.bytes?.toString("utf8") ?? null, userCmd("begin", "antigravity"), userCmd("end", "antigravity"), ownedHookDirs, target);
      if (change.changed) {
        assertAtomicReplaceable(info);
        if (change.content !== null) spaceChecks.push({ existingDir: info.existingDir, bytesNeeded: Buffer.byteLength(change.content), label: target });
      }
    }

    const checkHomeProvider = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string, installHere: boolean): void => {
      for (const instance of list) {
        const target = join(instance.homeDir, fileName);
        if (seen.has(target)) continue;
        seen.add(target);
        if (!installHere && !existsSync(target)) continue;
        const info = inspectUserTarget(target);
        const text = info.bytes?.toString("utf8") ?? null;
        const change = installHere ? mergePromptAndStopHooks(text, userCmd("begin", agent), userCmd("end", agent), ownedHookDirs, target) : removePromptAndStopHooks(text!, ownedHookDirs, target);
        if (change.changed) {
          assertAtomicReplaceable(info);
          if (change.content !== null) spaceChecks.push({ existingDir: info.existingDir, bytesNeeded: Buffer.byteLength(change.content), label: target });
        }
      }
    };

    if (claudeInstances.length > 0 && !claudeManaged) checkHomeProvider(claudeInstances, "claude-code", "settings.json", claudeInHomes);
    if (codexInstances.length > 0 && !codexManaged) checkHomeProvider(codexInstances, "codex", "hooks.json", codexInHomes);
    checkDiskSpace(spaceChecks, statfsImpl);
  };

  try {
    preflightUserFiles(claudeSys.state === "skip" || claudeSys.state === "existing-other", codexSys.state === "skip" || codexSys.state === "existing-other");
  } catch (error) {
    err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
    return 1;
  }

  // 5. Create one-time pairing code and join workspace with Broam.
  let pairingCode: string;
  try { pairingCode = (deps.createPairingCode ?? defaultCreatePairingCode)(server.baseDir, env); } catch (error) {
    err(formatErrorLine(icons.bad, `Could not create a T3 Code pairing code (${(error as Error).message}). Make sure \`t3\` is installed and the server is running. Nothing was changed.`));
    return 1;
  }

  const explicitT3Url = typeof parsed.values["t3-code-url"] === "string" ? parsed.values["t3-code-url"] : undefined;
  const joinPayload: JoinRequest = {
    server: { id: server.id, name: server.name },
    addresses: candidateAddresses({ host: server.host, port: server.port, origin: server.origin, broamUrl, ...(explicitT3Url ? { explicitUrl: explicitT3Url } : {}) }),
    "pairing-code": pairingCode,
    "client-keys": finalKeys.map((g) => ({ sha256: g.sha256, "coding-agents": [...g["coding-agents"]] })),
  };

  let joined: JoinAnswer;
  try {
    const response = await fetchImpl(`${broamUrl}/v1/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(joinPayload), signal: AbortSignal.timeout(20_000), redirect: "error" });
    const body = (await response.json().catch(() => null)) as JoinAnswer | ErrorAnswer | null;
    if (response.status !== 200 || body === null || !("token" in body)) {
      const apiError = body !== null && "error" in body ? body.error : undefined;
      if (apiError?.code === "server-unreachable") {
        const tried = (apiError.tried ?? []).map((item) => ({ address: redactUrl(item.address), result: item.result.toLowerCase() }));
        const maxLen = tried.reduce((m, item) => Math.max(m, item.address.length), 0);
        err(formatErrorLine(icons.bad, ["Broam cannot reach this T3 Code server. It tried", ...tried.map((i) => `  ${i.address.padEnd(maxLen)}   ${i.result}`), "If it only listens on this computer, start it with", "  t3 serve --lan", "If it has another address, add it to the command:", "  --t3-code-url <address>", "Nothing was changed."].join("\n")));
      } else {
        err(formatErrorLine(icons.bad, `${apiError?.message ?? `${broamUrl}/v1/workspaces answered with status ${response.status}.`}\nNothing was changed.`));
      }
      return 1;
    }
    joined = body;
  } catch (error) {
    err(formatErrorLine(icons.bad, `Could not reach ${broamUrl} while joining (${(error as Error).message}). Nothing was changed.`));
    return 1;
  }

  // 6. Execute single piped administrator call when creating/upgrading our own system files (`setup` never deletes hook files).
  let claudeMachineOk = claudeSys.state === "already";
  let codexMachineOk = codexSys.state === "already";
  try {
    if (wantSystemAdmin) {
      const applyInstall = deps.applySystemInstall ?? ((p: SystemInstallPayload) => defaultApplySystemInstall(p, { systemRoot, adminUid, isRoot, isInteractive }));
      const outcome = applyInstall({
        ...(needSysHookCreate ? { hook: hookBytes } : {}),
        ...(claudeSys.state === "create" || claudeSys.state === "upgrade" ? { claude: expectedClaudeBytes, ...(claudeSys.state === "upgrade" ? { claudeExpected: claudeSys.existing } : {}) } : {}),
        ...(codexSys.state === "create" || codexSys.state === "upgrade" ? { codex: expectedCodexBytes, ...(codexSys.state === "upgrade" ? { codexExpected: codexSys.existing } : {}) } : {}),
      });
      if (outcome === "ok") {
        if (claudeSys.state === "create" || claudeSys.state === "upgrade") claudeMachineOk = true;
        if (codexSys.state === "create" || codexSys.state === "upgrade") codexMachineOk = true;
        deps.onStep?.("system:install");
      } else if (outcome === "conflict") {
        const claudeLive = tryReadFile(sysPaths.claudeFile);
        const codexLive = tryReadFile(sysPaths.codexFile);
        claudeMachineOk = claudeLive !== null && claudeLive.equals(expectedClaudeBytes);
        codexMachineOk = codexLive !== null && codexLive.equals(expectedCodexBytes);
        if (!claudeMachineOk && (claudeSys.state === "create" || claudeSys.state === "upgrade")) claudeSys = { state: "existing-other" };
        if (!codexMachineOk && (codexSys.state === "create" || codexSys.state === "upgrade")) codexSys = { state: "existing-other" };
      } else if (outcome === "unsafe") {
        err(formatErrorLine(icons.bad, "Machine-wide destination failed safety checks before writing. Run again with --user to install in user homes. Nothing was changed."));
        return 1;
      }
    }
  } catch (error) {
    err(formatErrorLine(icons.bad, (error as Error).message));
    return 1;
  }

  const claudeInHomes = claudeInstances.length > 0 && !claudeManaged && !claudeMachineOk;
  const codexInHomes = codexInstances.length > 0 && !codexManaged && !codexMachineOk;
  if (wantSystemAdmin && (claudeInHomes || codexInHomes)) {
    try { preflightUserFiles(claudeInHomes, codexInHomes); } catch (error) { err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`)); return 1; }
  }

  // 7. Install user-home hooks (create-only hook executable, atomic-only settings edits; setup never deletes hook files).
  const hookLines: string[] = [];
  const trialEntries: { readonly command: string; readonly agent: CodingAgent }[] = [];
  const recordTrial = (command: string, agent: CodingAgent): void => { if (!trialEntries.some((e) => e.command === command)) trialEntries.push({ command, agent }); };
  const editOpts = { ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}), ...(deps.writeSyncImpl ? { writeSyncImpl: deps.writeSyncImpl } : {}) };

  try {
    if (claudeInHomes || codexInHomes || antigravityInstances.length > 0 || !hasMachineHook()) {
      if (!existsSync(userHookFile)) {
        mkdirSync(dirname(userHookFile), { recursive: true, mode: 0o755 });
        const created = writeCreateOnly(userHookFile, hookBytes, 0o755, deps.writeSyncImpl ?? writeSync);
        if (created === "conflict") throw new Error(`${userHookFile} already exists with different contents and will not be overwritten.`);
        if (created === "created") deps.onStep?.("user:hook-script");
      }
    }

    const cleanupHomes = (list: readonly DiscoveredInstance[], fileName: string): void => {
      const seen = new Set<string>();
      for (const inst of list) {
        const target = join(inst.homeDir, fileName);
        if (seen.has(target) || !existsSync(target)) continue;
        seen.add(target);
        const res = commitUserEdit(target, (text) => removePromptAndStopHooks(text!, ownedHookDirs, target), editOpts);
        if (res.changed) deps.onStep?.(`user:edit:${target}`);
      }
    };

    const installHomes = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string): void => {
      const seen = new Set<string>();
      const begin = userCmd("begin", agent);
      const end = userCmd("end", agent);
      for (const inst of list) {
        const target = join(inst.homeDir, fileName);
        if (!seen.has(target)) {
          seen.add(target);
          const res = commitUserEdit(target, (text) => mergePromptAndStopHooks(text, begin, end, ownedHookDirs, target), { newMode: 0o644, ...editOpts });
          if (res.changed) deps.onStep?.(`user:edit:${target}`);
        }
        const label = instanceLabel(list, inst);
        const shown = shortPath(target, home);
        hookLines.push(
          agent === "claude-code"
            ? `${icons.warn} ${label.padEnd(18)} its hook is in ${shown}. It works from there too.`
            : `${icons.warn} ${label.padEnd(18)} its hook is in ${shown}, and Codex skips it until you approve it: start codex, type /hooks, and trust "broam-hook".`,
        );
      }
      recordTrial(begin, agent);
    };

    if (claudeInstances.length === 0) {
      if (!installed.some((i) => i.agent === "claude-code")) hookLines.push(`${icons.dim} ${"Claude Code".padEnd(18)} not installed in T3 Code, skipped`);
    } else if (claudeManaged) {
      cleanupHomes(claudeInstances, "settings.json");
      for (const inst of claudeInstances) hookLines.push(`${icons.ok} ${instanceLabel(claudeInstances, inst).padEnd(18)} hook already managed for the whole machine`);
    } else if (claudeMachineOk) {
      cleanupHomes(claudeInstances, "settings.json");
      recordTrial(sysCmd("begin", "claude-code"), "claude-code");
      for (const inst of claudeInstances) hookLines.push(`${icons.ok} ${instanceLabel(claudeInstances, inst).padEnd(18)} hook installed for the whole machine`);
    } else {
      installHomes(claudeInstances, "claude-code", "settings.json");
      if (claudeSys.state === "existing-other") {
        hookLines.push(`${icons.warn} ${sysPaths.claudeFile} already exists with other contents and was left untouched.`);
      }
    }

    if (codexInstances.length === 0) {
      if (!installed.some((i) => i.agent === "codex")) hookLines.push(`${icons.dim} ${"Codex".padEnd(18)} not installed in T3 Code, skipped`);
    } else if (codexManaged) {
      cleanupHomes(codexInstances, "hooks.json");
      for (const inst of codexInstances) hookLines.push(`${icons.ok} ${instanceLabel(codexInstances, inst).padEnd(18)} hook already managed for the whole machine`);
    } else if (codexMachineOk) {
      cleanupHomes(codexInstances, "hooks.json");
      recordTrial(sysCmd("begin", "codex"), "codex");
      for (const inst of codexInstances) hookLines.push(`${icons.ok} ${instanceLabel(codexInstances, inst).padEnd(18)} hook installed for the whole machine`);
    } else {
      installHomes(codexInstances, "codex", "hooks.json");
      const suggestedBegin = claudeMachineOk ? sysCmd("begin", "codex") : "broam-hook begin codex";
      const suggestedEnd = claudeMachineOk ? sysCmd("end", "codex") : "broam-hook end codex";
      if (codexSys.state === "existing-other") {
        hookLines.push(`${icons.warn} ${sysPaths.codexFile} already exists with other contents and was left untouched. Whoever manages it can add:\n    UserPromptSubmit: ${suggestedBegin}\n    Stop:             ${suggestedEnd}`);
      }
    }

    if (antigravityInstances.length === 0) {
      if (!installed.some((i) => i.agent === "antigravity")) hookLines.push(`${icons.dim} ${"Antigravity".padEnd(18)} not installed in T3 Code, skipped`);
    } else {
      const begin = userCmd("begin", "antigravity");
      const end = userCmd("end", "antigravity");
      for (const inst of antigravityInstances) {
        const target = join(inst.homeDir, "config", "hooks.json");
        const label = instanceLabel(antigravityInstances, inst);
        const info = inspectUserTarget(target);
        if (info.isLink && info.bytes !== null && hasBroamAntigravityHook(info.bytes.toString("utf8"))) {
          hookLines.push(`${icons.ok} ${label.padEnd(18)} hook already managed in T3 Code's profile`);
          continue;
        }
        const res = commitUserEdit(target, (text) => mergeAntigravityHooks(text, begin, end, ownedHookDirs, target), { newMode: 0o644, ...editOpts });
        if (res.changed) deps.onStep?.(`user:edit:${target}`);
        recordTrial(begin, "antigravity");
        hookLines.push(res.disabled ? `${icons.warn} ${label.padEnd(18)} hook is in ${shortPath(target, home)}, but its "${ANTIGRAVITY_GROUP}" group is switched off; enable it there for Broam to gate turns.` : `${icons.ok} ${label.padEnd(18)} hook installed in T3 Code's profile for it`);
      }
    }

    // 8. Crash-safe dual-digest commit (Round 3 Ruling 3): `setup` never deletes any hook file.
    //    Step A: add new token digest beside existing digest BEFORE writing hook.yml.
    //    Step B: atomically write hook.yml (mode 0600).
    //    Step C: narrow setup-token.sha256 to the new digest alone AFTER hook.yml succeeds.
    const newDigest = sha256Hex(joined.token);
    const dualDigests = new Set<string>([...recordedDigests, newDigest]);
    // The certificates' path is ours when this run changes it or an earlier one is known to have written it. Any other is a person's.
    const caFileBefore = caFileIn(tryReadFile(paths.configFile)?.toString("utf8") ?? null, paths.configFile);
    const caFileAfter = caFileToWrite ?? caFileBefore;
    const marksBefore = caFileBefore !== undefined && hasMark(paths.tokenDigestFile, caFileMark(caFileBefore)) ? [caFileMark(caFileBefore)] : [];
    const marks = caFileAfter === caFileBefore ? marksBefore : [caFileMark(caFileAfter!)];
    const digestDir = dirname(paths.tokenDigestFile);
    if (!recordedDigests.has(newDigest)) {
      mkdirSync(digestDir, { recursive: true, mode: 0o755 });
      writeTempAndRename(paths.tokenDigestFile, formatTokenDigests(dualDigests, [...marksBefore, ...marks]), 0o600, deps.writeSyncImpl ?? writeSync);
      deps.onStep?.("user:token-digest-add");
    }

    const hookYmlRes = commitUserEdit(paths.configFile, (text) => mergeHookYaml(text, dualDigests, { broamUrl, token: joined.token, ...(caFileToWrite ? { caFile: caFileToWrite } : {}) }, paths.configFile), {
      newMode: 0o600,
      forceMode: 0o600,
      dirMode: 0o700,
      ...editOpts,
    });
    if (hookYmlRes.changed) deps.onStep?.("user:hook-yml");

    const finalDigestBytes = formatTokenDigests([newDigest], marks);
    const existingDigestBytes = tryReadFile(paths.tokenDigestFile);
    if (existingDigestBytes === null || !existingDigestBytes.equals(finalDigestBytes)) {
      mkdirSync(digestDir, { recursive: true, mode: 0o755 });
      writeTempAndRename(paths.tokenDigestFile, finalDigestBytes, 0o600, deps.writeSyncImpl ?? writeSync);
      deps.onStep?.("user:token-digest-commit");
    }
  } catch (error) {
    err(formatErrorLine(icons.bad, (error as Error).message));
    return 1;
  }

  // 9. Trial question: execute each exact written hook command entry.
  const runTrial = deps.runTrialCommand ?? defaultRunTrialCommand;
  if (trialEntries.length === 0) trialEntries.push({ command: shellCommand([nodePath, hookSourceFile, "begin", knownInstances[0]!.agent]), agent: knownInstances[0]!.agent });
  const trialEnv: Record<string, string | undefined> = { ...env, HOME: home };
  let trialMs = 0;
  for (const entry of trialEntries) {
    const res = await runTrial(entry.command, entry.agent, trialEnv);
    trialMs = Math.max(trialMs, res.elapsedMs);
    if (!res.ok) { err(formatErrorLine(icons.bad, `Trial question for ${AGENT_NAMES[entry.agent]} failed: ${res.error ?? "unknown error"}`)); return 1; }
  }

  // 10. Give the coding agents Broam's tools, through T3 Code's own list. The workspace has joined whatever comes of it.
  const addToolsHere = async (): Promise<{ readonly line: string; readonly isDone: boolean; readonly busy?: readonly string[] | null }> => {
    const done = (icon: string, text: string) => ({ line: `${icon} ${"Tools".padEnd(18)} ${text}`, isDone: true });
    const open = (text: string) => ({ line: `${icons.warn} ${"Tools".padEnd(18)} not added: ${text}`, isDone: false });
    let list: ToolList | undefined;
    try {
      list = await (deps.openToolList ?? openToolList)(server, env);
      // It is moved into place as a whole, so whoever has the earlier one open reads that to its end. The hook file it named stays too.
      const launcher = join(paths.dataDir, TOOLS_LAUNCHER);
      const content = toolsLauncher(nodePath, hasMachineHook() ? sysHookFile : userHookFile);
      commitUserEdit(launcher, (text) => {
        if (text !== null && !isOwnedLauncher(text, ownedHookDirs)) throw new Error(`${launcher} was changed by somebody else. Move it away.`);
        return { changed: text !== content, content };
      }, { forceMode: 0o644, ...editOpts });
      const outcome = await addTools(list, launcher, ownedHookDirs);
      switch (outcome) {
        case "added":
        case "changed":
          return { ...done(icons.ok, "in T3 Code's list, for every coding agent"), busy: await list.busyThreads(new Set(installed.filter(({ agent }) => agent === "claude-code").map(({ id }) => id))).catch(() => null) };
        case "there":
          return done(icons.ok, "in T3 Code's list, for every coding agent");
        case "off":
          return done(icons.dim, "switched off in T3 Code, and left off. Turn on puts them back, under Settings → Tools.");
        case "other":
          return open(`T3 Code has another server called "${TOOLS_ENTRY}". Give that one another name under Settings → Tools, and run this again.`);
        case "no-list":
          return open("this T3 Code has no list of servers for agents. Update it to 0.1.14 or later, and run this again.");
      }
    } catch (error) {
      return open(`${(error as Error).message} Run this again to add them.`);
    } finally {
      await list?.close();
    }
  };
  const tools = await addToolsHere();

  // 11. Report every provider instance and status (including which Xolotl client each instance uses).
  out(`${icons.ok} Broam ${joined["broam-version"]} at ${redactUrl(broamUrl)}`);
  out(`${icons.ok} T3 Code${server.serverVersion ? ` ${server.serverVersion}` : ""}, server "${joined.workspace.name}"`);
  const clientByDigest = new Map(joined["client-keys"].map((k) => [k.sha256, k["client-id"]]));
  let printedInstanceKey = false;
  for (const inst of knownInstances) {
    const digest = digestByInstance.get(inst.id);
    const clientId = digest === undefined ? undefined : clientByDigest.get(digest);
    if (clientId !== undefined) {
      const label = instanceLabel(knownInstances.filter((x) => x.agent === inst.agent), inst);
      out(`${icons.ok} ${label} uses the Xolotl key ${clientId}`);
      printedInstanceKey = true;
    }
  }
  if (!printedInstanceKey) {
    for (const key of joined["client-keys"]) {
      const matching = finalKeys.find((e) => e.sha256 === key.sha256);
      out(`${icons.ok} Xolotl key of ${matching ? listNames(matching["coding-agents"].map((a) => AGENT_NAMES[a])) : "this workspace"}: ${key["client-id"]}`);
    }
  }
  out(`${icons.ok} Broam reaches this server at ${redactUrl(joined.address)}`);
  for (const line of hookLines) out(line);
  out(tools.line);
  if (tools.busy === null) out(`${icons.warn} T3 Code did not say which Claude threads have work in the background. ${WAIT_FOR_WORK}`);
  else if (tools.busy !== undefined && tools.busy.length > 0) out(`${icons.warn} Claude has work in the background in ${tools.busy.length === 1 ? "this thread" : "these threads"}:\n${tools.busy.map((title) => `    ${title.replace(/\p{C}+/gu, " ")}`).join("\n")}\n  ${WAIT_FOR_WORK}`);
  for (const issue of skippedIssues) {
    const inst = installed.find((i) => i.id === issue.instanceId);
    const label = inst ? instanceLabel(installed.filter((x) => x.agent === inst.agent), inst) : issue.instanceName;
    out(`${icons.warn} ${label.padEnd(18)} skipped (pass --key-file ${issue.instanceId}=<path> to include it)`);
  }
  out(`${icons.ok} Trial question answered by Broam in ${trialMs} ms\n`);
  out(`${joined.workspace.name} has joined. Broam's Environments page says when each agent last asked, from its next turn on.`);
  if (!joined["limits-set"]) out("There are no budgets yet, so nothing waits now.");
  else if (!joined.held) out("It is only measured, because \"Held to budgets\" is off for it on Broam's Environments page.");
  return tools.isDone ? 0 : DONE_IN_PART;
}

/** Runs `broam-hook remove`. Removes only exact files/entries `setup` wrote, leaving and naming anything modified or custom. */
export async function runRemove(args: readonly string[], deps: SetupDeps = {}): Promise<number> {
  let parsed: { readonly values: Record<string, string | boolean | undefined>; readonly positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options: { "t3-base-dir": { type: "string" }, "no-color": { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } }, strict: true, allowPositionals: true });
  } catch (error) {
    (deps.stderr ?? console.error)(`${(error as Error).message}\n\n${REMOVE_HELP}`);
    return 2;
  }

  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  if (parsed.values["help"] === true) { out(REMOVE_HELP); return 0; }
  if (parsed.positionals.length > 0) { err(`Unexpected argument "${parsed.positionals[0]}".\n\n${REMOVE_HELP}`); return 2; }

  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const systemRoot = deps.systemRoot ?? "/";
  const adminUid = deps.adminUid ?? 0;
  const sysPaths = systemPathsFor(systemRoot);
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);
  const ownedHookDirs = new Set([sysPaths.hookDir, paths.dataDir]);
  const recordedDigests = readTokenDigests(paths.tokenDigestFile);
  const editOpts = { ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}), ...(deps.writeSyncImpl ? { writeSyncImpl: deps.writeSyncImpl } : {}) };

  const removed: string[] = [];
  const kept: string[] = [];
  const keptEntries: { readonly file: string; readonly agent: CodingAgent; readonly event: string }[] = [];
  let isDone = true;

  try {
    // 1. Collect every configuration location `setup` knows (including disabled/skipped instances and `/etc/` files).
    const baseDirFlag = typeof parsed.values["t3-base-dir"] === "string" ? parsed.values["t3-base-dir"] : undefined;
    const baseDir = resolve(expandHome(baseDirFlag ?? env["T3CODE_HOME"] ?? join(home, ".t3"), home));
    const claudeFiles = new Set<string>([join(home, ".claude", "settings.json")]);
    const codexFiles = new Set<string>([join(home, ".codex", "hooks.json")]);
    const codexTomlFiles = new Set<string>([join(home, ".codex", "config.toml"), join(sysPaths.etcDir, "codex", "config.toml")]);
    const antigravityFiles = new Set<string>();
    if (env["CLAUDE_CONFIG_DIR"]?.trim()) claudeFiles.add(join(resolve(expandHome(env["CLAUDE_CONFIG_DIR"].trim(), home)), "settings.json"));
    if (env["CODEX_HOME"]?.trim()) {
      const ch = resolve(expandHome(env["CODEX_HOME"].trim(), home));
      codexFiles.add(join(ch, "hooks.json"));
      codexTomlFiles.add(join(ch, "config.toml"));
    }

    for (const variant of ["userdata", "dev"] as const) {
      const stateDir = join(baseDir, variant);
      if (!existsSync(stateDir)) continue;
      for (const inst of (deps.discoverInstancesFn ?? discoverInstances)({ home, stateDir, env, includeDisabled: true })) {
        if (inst.agent === "claude-code") claudeFiles.add(join(inst.homeDir, "settings.json"));
        else if (inst.agent === "codex") {
          codexFiles.add(join(inst.homeDir, "hooks.json"));
          codexTomlFiles.add(join(inst.homeDir, "config.toml"));
        } else antigravityFiles.add(join(inst.homeDir, "config", "hooks.json"));
      }
      antigravityFiles.add(join(antigravityProfileDir(stateDir, "antigravity"), "config", "hooks.json"));
      const agyRoot = join(stateDir, "providers", "antigravity");
      if (existsSync(agyRoot)) for (const child of readdirSync(agyRoot)) antigravityFiles.add(join(agyRoot, child, "config", "hooks.json"));
    }

    // 2. Take the tools out of T3 Code's list. T3 Code does it while it runs. Otherwise nobody else changes its settings file.
    const settingsFiles = (["userdata", "dev"] as const).map((variant) => join(baseDir, variant, "settings.json")).filter((file) => existsSync(file));
    const isOurs = (entry: unknown): boolean => foundIn(entry, ownedHookDirs).kind === "ours";
    const withTools = settingsFiles.filter((file) => isOurs(serversIn(tryReadFile(file)?.toString("utf8") ?? null)?.[TOOLS_ENTRY]));
    const running = withTools.length === 0 ? null : await (deps.discoverServer ?? discoverT3Server)({ home, env, baseDir, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
    for (const file of withTools) {
      if (running === null || dirname(file) !== running.stateDir) {
        const { changed } = commitUserEdit(file, (text) => withoutServer(text, TOOLS_ENTRY, isOurs), editOpts);
        if (changed) removed.push(`Broam's tools from ${shortPath(file, home)}`);
      } else {
        let list: ToolList | undefined;
        try {
          list = await (deps.openToolList ?? openToolList)(running, env);
          if (await removeTools(list, ownedHookDirs)) removed.push("Broam's tools from T3 Code's list");
        } catch (error) {
          isDone = false;
          kept.push(`Broam's tools in T3 Code: ${(error as Error).message} Take "${TOOLS_ENTRY}" out under Settings → Tools`);
        } finally {
          await list?.close();
        }
      }
      deps.onStep?.(`t3-code:tools-remove:${file}`);
    }

    // 3. Remove exact owned entries from user-home config files first so we see what stays.
    for (const file of [...claudeFiles, ...codexFiles]) {
      if (!existsSync(file)) continue;
      if (commitUserEdit(file, (text) => removePromptAndStopHooks(text!, ownedHookDirs, file), editOpts).changed) {
        removed.push(shortPath(file, home));
        deps.onStep?.(`user:edit:${file}`);
      }
    }
    for (const file of antigravityFiles) {
      if (!existsSync(file)) continue;
      if (commitUserEdit(file, (text) => removeAntigravityHooks(text!, ownedHookDirs, file), editOpts).changed) {
        removed.push(shortPath(file, home));
        deps.onStep?.(`user:edit:${file}`);
      }
    }

    // 4. Remove broam-url and token from hook.yml FIRST (while setup-token.sha256 still exists for crash recovery).
    let hookYmlStillOurs = false;
    if (existsSync(paths.configFile)) {
      const res = commitUserEdit(paths.configFile, (text) => removeHookYaml(text!, recordedDigests, paths.configFile, (path) => hasMark(paths.tokenDigestFile, caFileMark(path))), { emptyLinkFallback: Buffer.from("", "utf8"), ...editOpts });
      if (res.changed) {
        if (!existsSync(paths.configFile)) removeEmptyDir(paths.configDir);
        removed.push(shortPath(paths.configFile, home));
        deps.onStep?.("user:hook-yml");
      } else {
        const remainingText = tryReadFile(paths.configFile)?.toString("utf8") ?? null;
        hookYmlStillOurs = remainingText !== null && classifyHookYaml(remainingText, recordedDigests, paths.configFile) === "ours";
      }
    }

    // 5. Delete setup-token.sha256 AFTER hook.yml no longer holds our token.
    if (!hookYmlStillOurs && existsSync(paths.tokenDigestFile)) {
      rmSync(paths.tokenDigestFile, { force: true });
      removeEmptyDir(paths.dataDir);
      deps.onStep?.("user:token-digest-remove");
    }

    // 6. Decide which machine-wide config files are exact setup-written files vs kept.
    let claudeExpected: Buffer | undefined;
    let codexExpected: Buffer | undefined;
    if (existsSync(sysPaths.claudeFile)) {
      const bytes = tryReadFile(sysPaths.claudeFile);
      if (bytes !== null && isRecognizedSystemHookFile(bytes, "claude-code", sysPaths.hookDir)) claudeExpected = bytes;
      else kept.push(`${sysPaths.claudeFile} (contains changes not written by broam-hook setup)`);
    }
    if (existsSync(sysPaths.codexFile)) {
      const bytes = tryReadFile(sysPaths.codexFile);
      if (bytes !== null && isRecognizedSystemHookFile(bytes, "codex", sysPaths.hookDir)) codexExpected = bytes;
      else kept.push(`${sysPaths.codexFile} (contains changes not written by broam-hook setup)`);
    }

    // 7. Inspect EVERY configuration file that stays (user homes + /etc/ files) to see which hook paths are still referenced.
    const remainingConfigs: { readonly file: string; readonly display: string; readonly agent: CodingAgent; readonly kind: "prompt-stop" | "antigravity" | "raw"; readonly text: string | null }[] = [];
    const addConfig = (file: string, display: string, agent: CodingAgent, kind: "prompt-stop" | "antigravity" | "raw"): void => {
      if (!existsSync(file)) return;
      const bytes = tryReadFile(file);
      remainingConfigs.push({ file, display, agent, kind, text: bytes?.toString("utf8") ?? null });
    };
    for (const file of claudeFiles) addConfig(file, shortPath(file, home), "claude-code", "prompt-stop");
    for (const file of codexFiles) addConfig(file, shortPath(file, home), "codex", "prompt-stop");
    for (const file of codexTomlFiles) addConfig(file, shortPath(file, home), "codex", "raw");
    for (const file of antigravityFiles) addConfig(file, shortPath(file, home), "antigravity", "antigravity");

    addConfig(join(sysPaths.etcDir, "claude-code", "managed-settings.json"), join(sysPaths.etcDir, "claude-code", "managed-settings.json"), "claude-code", "prompt-stop");
    const claudeManagedDir = join(sysPaths.etcDir, "claude-code", "managed-settings.d");
    if (existsSync(claudeManagedDir)) {
      try {
        for (const name of readdirSync(claudeManagedDir).filter((n) => n.endsWith(".json")).sort()) {
          const f = join(claudeManagedDir, name);
          if (f === sysPaths.claudeFile && claudeExpected !== undefined) continue;
          addConfig(f, f, "claude-code", "prompt-stop");
        }
      } catch { /* ignore */ }
    }
    if (codexExpected === undefined) addConfig(sysPaths.codexFile, sysPaths.codexFile, "codex", "prompt-stop");

    const hasUnreadableRemaining = remainingConfigs.some((c) => c.text === null);
    const settingsTexts = settingsFiles.map((file) => tryReadFile(file)?.toString("utf8") ?? null);
    // The launcher goes when no list names it any more. One that stays still names its hook file.
    const launcher = join(paths.dataDir, TOOLS_LAUNCHER);
    let launcherText = tryReadFile(launcher)?.toString("utf8") ?? null;
    if (launcherText !== null) {
      if (!isOwnedLauncher(launcherText, ownedHookDirs)) kept.push(`${shortPath(launcher, home)} (contains changes not written by broam-hook setup)`);
      else if (settingsTexts.some((text) => text === null || text.includes(TOOLS_LAUNCHER))) kept.push(`${shortPath(launcher, home)} (still named in T3 Code's list)`);
      else {
        rmSync(launcher, { force: true });
        launcherText = null;
        removed.push(shortPath(launcher, home));
        deps.onStep?.("user:tools-launcher-remove");
      }
    }
    const isStillReferenced = (hookName: string): boolean => {
      if (hasUnreadableRemaining || launcherText?.includes(hookName) || settingsTexts.some((text) => text === null || text.includes(hookName))) return true;
      return remainingConfigs.some((c) => c.text !== null && c.text.includes(hookName));
    };

    const recordRetainedEntries = (keptNames: ReadonlySet<string>): void => {
      if (keptNames.size === 0) return;
      const seenKey = new Set<string>();
      for (const cfg of remainingConfigs) {
        if (cfg.text === null) continue;
        if (cfg.kind === "raw") {
          for (const name of keptNames) {
            if (cfg.text.includes(name)) {
              const key = `${cfg.display}|${cfg.agent}|hooks`;
              if (!seenKey.has(key)) { seenKey.add(key); keptEntries.push({ file: cfg.display, agent: cfg.agent, event: "hooks" }); }
              break;
            }
          }
          continue;
        }
        for (const event of findReferencingEvents(cfg.text, keptNames, cfg.kind)) {
          const key = `${cfg.display}|${cfg.agent}|${event}`;
          if (!seenKey.has(key)) { seenKey.add(key); keptEntries.push({ file: cfg.display, agent: cfg.agent, event }); }
        }
      }
    };

    // 8. Partition system and user hook files: delete ONLY when content matches name AND nothing remaining mentions its name.
    const sysHookScan = scanHookDir(sysPaths.hookDir);
    for (const other of sysHookScan.other) kept.push(`${other} (contains changes not written by broam-hook setup)`);
    const sysHooksToRemove: typeof sysHookScan.matched[number][] = [];
    const keptReferencedHookNames = new Set<string>();
    for (const m of sysHookScan.matched) {
      if (isStillReferenced(m.name)) {
        kept.push(`${m.file} (still referenced by a retained configuration)`);
        keptReferencedHookNames.add(m.name);
      } else {
        sysHooksToRemove.push(m);
      }
    }

    const sysHookHashes = sysHooksToRemove.map((m) => m.digest);
    if (claudeExpected || codexExpected || sysHookHashes.length > 0) {
      const checkTargets = [
        ...(claudeExpected ? [sysPaths.claudeFile] : []),
        ...(codexExpected ? [sysPaths.codexFile] : []),
        ...sysHooksToRemove.map((m) => m.file),
      ];
      for (const target of checkTargets) {
        const problem = checkAdminPath(target, adminUid, systemRoot);
        if (problem !== null) { err(formatErrorLine(icons.bad, `Refusing to modify machine-wide path: ${problem}.`)); return 1; }
      }
      const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
      const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;
      const applyRemove = deps.applySystemRemove ?? ((p: SystemRemovePayload) => defaultApplySystemRemove(p, { systemRoot, adminUid, isRoot, isInteractive }));
      const outcome = applyRemove({ ...(claudeExpected ? { claudeExpected } : {}), ...(codexExpected ? { codexExpected } : {}), ...(sysHookHashes.length > 0 ? { hookHashes: sysHookHashes } : {}) });
      if (outcome === "conflict") {
        err(formatErrorLine(icons.bad, "A machine-wide hook file changed before removal and was left untouched. Run the command again."));
        return 1;
      }
      if (outcome === "unsafe") {
        err(formatErrorLine(icons.bad, "Machine-wide destination failed safety checks before removal."));
        return 1;
      }
      if (outcome === "denied") {
        const list = [claudeExpected ? sysPaths.claudeFile : null, codexExpected ? sysPaths.codexFile : null, ...sysHooksToRemove.map((m) => m.file)].filter(Boolean);
        err(formatErrorLine(icons.bad, `Administrator rights are needed to remove Broam's machine-wide hooks (${list.join(", ")}).`));
        return 1;
      }
      if (claudeExpected) removed.push(sysPaths.claudeFile);
      if (codexExpected) removed.push(sysPaths.codexFile);
      for (const m of sysHooksToRemove) removed.push(m.file);
      deps.onStep?.("system:remove");
    }

    const userHookScan = scanHookDir(paths.dataDir, new Set([basename(paths.tokenDigestFile), TOOLS_LAUNCHER]));
    for (const other of userHookScan.other) kept.push(`${shortPath(other, home)} (contains changes not written by broam-hook setup)`);
    for (const m of userHookScan.matched) {
      if (isStillReferenced(m.name)) {
        kept.push(`${shortPath(m.file, home)} (still referenced by a retained configuration)`);
        keptReferencedHookNames.add(m.name);
        continue;
      }
      const liveBytes = tryReadFile(m.file);
      if (liveBytes !== null && hookFileMatchesName(m.file, liveBytes)) {
        rmSync(m.file, { force: true });
        removed.push(shortPath(m.file, home));
        deps.onStep?.(`user:hook-script-remove:${m.name}`);
      } else {
        kept.push(`${shortPath(m.file, home)} (contains changes not written by broam-hook setup)`);
      }
    }
    removeEmptyDir(paths.dataDir);
    recordRetainedEntries(keptReferencedHookNames);
  } catch (error) {
    err(formatErrorLine(icons.bad, (error as Error).message));
    return 1;
  }

  for (const item of kept) out(`${icons.warn} Kept ${item}`);
  for (const entry of keptEntries) out(`${icons.warn} Kept entry: ${entry.file}, ${AGENT_NAMES[entry.agent]}, ${entry.event}`);
  if (removed.length === 0) {
    if (kept.length === 0 && keptEntries.length === 0) out("Nothing of Broam was installed here.");
    return isDone ? 0 : DONE_IN_PART;
  }
  for (const item of removed) out(`${icons.ok} Removed ${item}`);
  out("\nBroam's hook and settings have been removed. To remove this workspace from Broam itself, open it on Broam's Environments page and press Disconnect.");
  return isDone ? 0 : DONE_IN_PART;
}
