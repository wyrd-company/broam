import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";
import { parse as parseYaml } from "yaml";

import { trust } from "../configuration/authorities.ts";
import type { CodingAgent, ErrorAnswer, JoinAnswer, JoinRequest } from "../interface/http-api.generated.ts";
import { antigravityProfileDir, broamUserPaths, candidateAddresses, discoverClientKeys, discoverInstances, discoverT3Server, expandHome, type DiscoveredInstance, type RunningT3Server } from "./discover.ts";
import {
  ANTIGRAVITY_GROUP,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  mergeAntigravityHooks,
  mergeHookYaml,
  mergePromptAndStopHooks,
  removeAntigravityHooks,
  removeHookYaml,
  removePromptAndStopHooks,
  shellCommand,
} from "./files.ts";

const AGENT_NAMES: Record<CodingAgent, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

const listNames = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);

/** Fixed machine-wide destinations (constants in code, never taken from input). */
export const SYSTEM_HOOK_DIR = "/usr/local/lib/broam";
export const SYSTEM_HOOK_FILE = "/usr/local/lib/broam/broam-hook.mjs";
export const SYSTEM_CLAUDE_FILE = "/etc/claude-code/managed-settings.d/broam.json";
export const SYSTEM_CODEX_FILE = "/etc/codex/hooks.json";

const MAX_CONFLICT_RETRIES = 4;
const CONFLICT_EXIT_CODE = 75;
const UNSAFE_PATH_EXIT_CODE = 76;

export const SETUP_HELP = `Usage: broam-hook setup [<Broam's address>] [options]

Joins this workspace to Broam and installs Broam's hook for Claude Code, Codex and Antigravity.

Example: npx @wyrd-company/broam-hook setup https://broam.example.com

  --t3-code-url <address>  Where Broam can reach this machine's T3 Code server.
  --t3-base-dir <folder>   T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --ca-file <file>         PEM file of extra certificate authorities to trust.
  --user                   Install in each provider's home folder instead of machine-wide.
  --no-color               Do not colour output.
  -h, --help               Show this.

Exit codes: 0 when the workspace joined, 1 when it could not, 2 for a command that is none.`;

export const REMOVE_HELP = `Usage: broam-hook remove [options]

Takes out Broam's hooks and settings from this workspace.

Example: npx @wyrd-company/broam-hook remove

  --t3-base-dir <folder>   T3 Code data folder (defaults to T3CODE_HOME or ~/.t3).
  --no-color               Do not colour output.
  -h, --help               Show this.

Exit codes: 0 when done, 1 when it could not finish, 2 for a command that is none.`;

/**
 * Constant POSIX shell script executed as administrator (via `sudo /bin/sh -eu -c` or directly
 * when already root). Runs ONLY fixed-path system tools against hardcoded constant destinations
 * (never Node.js, never any Broam code, never variable destinations).
 *
 * Step 1 checks that no constant destination or parent is a symlink and that every existing target
 * still matches its staged expected snapshot (exiting 75 on conflict before mutating anything).
 * Step 2 applies staged files atomically via `/usr/bin/install` + `/usr/bin/mv`, or deletes via `/usr/bin/rm`.
 */
export const PRIVILEGED_APPLY_SCRIPT = `set -eu
stage="$1"

check_no_link() {
  [ ! -L "$1" ] || exit ${UNSAFE_PATH_EXIT_CODE}
}

safe_mode() {
  if [ -f "$1" ]; then
    read -r m < "$1" || m=0644
    case "$m" in
      0644|0640|0600) printf '%s' "$m" ;;
      *) printf '0644' ;;
    esac
  else
    printf '0644'
  fi
}

# 1. Verify symlink safety on every constant parent and destination before touching anything.
check_no_link /usr
check_no_link /usr/local
check_no_link /usr/local/lib
check_no_link /usr/local/lib/broam
check_no_link /usr/local/lib/broam/broam-hook.mjs
check_no_link /etc
check_no_link /etc/claude-code
check_no_link /etc/claude-code/managed-settings.d
check_no_link /etc/claude-code/managed-settings.d/broam.json
check_no_link /etc/codex
check_no_link /etc/codex/hooks.json

# 2. Compare-before-replace on every target BEFORE mutating any file.
if [ -f "$stage/claude.new" ] || [ -f "$stage/claude.rm" ]; then
  if [ -f "$stage/claude.absent" ]; then
    [ ! -e /etc/claude-code/managed-settings.d/broam.json ] || exit ${CONFLICT_EXIT_CODE}
  elif [ -f "$stage/claude.expected" ]; then
    [ -f /etc/claude-code/managed-settings.d/broam.json ] || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/cmp -s "$stage/claude.expected" /etc/claude-code/managed-settings.d/broam.json || exit ${CONFLICT_EXIT_CODE}
  fi
fi

if [ -f "$stage/codex.new" ] || [ -f "$stage/codex.rm" ]; then
  if [ -f "$stage/codex.absent" ]; then
    [ ! -e /etc/codex/hooks.json ] || exit ${CONFLICT_EXIT_CODE}
  elif [ -f "$stage/codex.expected" ]; then
    [ -f /etc/codex/hooks.json ] || exit ${CONFLICT_EXIT_CODE}
    /usr/bin/cmp -s "$stage/codex.expected" /etc/codex/hooks.json || exit ${CONFLICT_EXIT_CODE}
  fi
fi

# 3. Apply staged writes and removals to constant destinations only.
if [ -f "$stage/hook.new" ]; then
  [ -d /usr/local/lib/broam ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /usr/local/lib/broam
  /usr/bin/install -o 0 -g 0 -m 0755 "$stage/hook.new" /usr/local/lib/broam/.broam-tmp.$$
  /usr/bin/mv -f /usr/local/lib/broam/.broam-tmp.$$ /usr/local/lib/broam/broam-hook.mjs
fi

if [ -f "$stage/claude.new" ]; then
  [ -d /etc/claude-code ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/claude-code
  [ -d /etc/claude-code/managed-settings.d ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/claude-code/managed-settings.d
  cmode="$(safe_mode "$stage/claude.mode")"
  /usr/bin/install -o 0 -g 0 -m "$cmode" "$stage/claude.new" /etc/claude-code/managed-settings.d/.broam-tmp.$$
  /usr/bin/mv -f /etc/claude-code/managed-settings.d/.broam-tmp.$$ /etc/claude-code/managed-settings.d/broam.json
elif [ -f "$stage/claude.rm" ]; then
  /usr/bin/rm -f /etc/claude-code/managed-settings.d/broam.json
fi

if [ -f "$stage/codex.new" ]; then
  [ -d /etc/codex ] || /usr/bin/install -d -o 0 -g 0 -m 0755 /etc/codex
  xmode="$(safe_mode "$stage/codex.mode")"
  /usr/bin/install -o 0 -g 0 -m "$xmode" "$stage/codex.new" /etc/codex/.broam-tmp.$$
  /usr/bin/mv -f /etc/codex/.broam-tmp.$$ /etc/codex/hooks.json
elif [ -f "$stage/codex.rm" ]; then
  /usr/bin/rm -f /etc/codex/hooks.json
fi

if [ -f "$stage/hook.rm" ]; then
  /usr/bin/rm -f /usr/local/lib/broam/broam-hook.mjs
  /usr/bin/rmdir /usr/local/lib/broam 2>/dev/null || true
fi
`;

/** One staged machine-wide operation against a constant slot. */
export interface SystemBatch {
  readonly hook?: { readonly action: "write"; readonly content: Buffer } | { readonly action: "remove" };
  readonly claude?: {
    readonly action: "write" | "remove";
    readonly expected: Buffer | null;
    readonly content?: Buffer;
    readonly mode?: number;
  };
  readonly codex?: {
    readonly action: "write" | "remove";
    readonly expected: Buffer | null;
    readonly content?: Buffer;
    readonly mode?: number;
  };
}

export type PrivilegedResult = "ok" | "conflict" | "denied" | "unsafe";

export interface TrialRunResult {
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
}

export interface SetupDeps {
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test-only root replacing `/` for `/etc/...` and `/usr/local/lib/...`. Never invokes real `sudo` when not `/`. */
  readonly systemRoot?: string;
  /** Expected administrator UID for trust checks (defaults to `0`). */
  readonly adminUid?: number;
  readonly nodePath?: string;
  /** Path to the bundled single-file hook.mjs to copy. */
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
  readonly applySystemBatch?: (batch: SystemBatch) => PrivilegedResult;
  readonly confirmUserFallback?: (reason: string) => Promise<boolean>;
  readonly runTrialCommand?: (command: string, agent: CodingAgent, env: Readonly<Record<string, string | undefined>>) => Promise<TrialRunResult> | TrialRunResult;
  /** Test hook fired right before comparing and writing a path (used to simulate concurrent edits). */
  readonly beforeWrite?: (filePath: string) => void;
  readonly statfsImpl?: (path: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint };
}

function systemPathsFor(systemRoot: string): {
  readonly etcDir: string;
  readonly hookDir: string;
  readonly hookFile: string;
  readonly claudeFile: string;
  readonly codexFile: string;
} {
  if (resolve(systemRoot) === "/") {
    return {
      etcDir: "/etc",
      hookDir: SYSTEM_HOOK_DIR,
      hookFile: SYSTEM_HOOK_FILE,
      claudeFile: SYSTEM_CLAUDE_FILE,
      codexFile: SYSTEM_CODEX_FILE,
    };
  }
  const root = resolve(systemRoot);
  return {
    etcDir: join(root, "etc"),
    hookDir: join(root, "usr", "local", "lib", "broam"),
    hookFile: join(root, "usr", "local", "lib", "broam", "broam-hook.mjs"),
    claudeFile: join(root, "etc", "claude-code", "managed-settings.d", "broam.json"),
    codexFile: join(root, "etc", "codex", "hooks.json"),
  };
}

function pathComponents(filePath: string, stopAt: string): string[] {
  const target = resolve(filePath);
  const root = resolve(stopAt);
  const chain: string[] = [];
  let cur = target;
  for (;;) {
    chain.push(cur);
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return chain.reverse();
}

/**
 * Verifies a machine-wide destination and every existing parent directory up to `stopAt`:
 * owned by `adminUid`, not group/world-writable, and no component is a symbolic link.
 * Returns a plain reason string on failure, or `null` when safe.
 */
export function checkAdminPath(filePath: string, adminUid = 0, stopAt = "/"): string | null {
  const components = pathComponents(filePath, stopAt);
  const finalPath = resolve(filePath);
  for (const comp of components) {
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

/**
 * Chooses how machine-wide hook entries invoke Node.js:
 * returns the absolute `nodePath` ONLY when it, its realpath, and all of their parent directories
 * belong to `adminUid` and cannot be written by others; otherwise returns bare `"node"` so no
 * other user executes a binary from the installing user's home directory.
 */
export function chooseMachineNode(nodePath: string, adminUid = 0): string {
  if (!nodePath.startsWith("/")) return "node";

  const checkChain = (absPath: string): boolean => {
    for (const comp of pathComponents(absPath, "/")) {
      let st;
      try {
        st = lstatSync(comp);
      } catch {
        return false;
      }
      if (st.uid !== adminUid) return false;
      if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0) return false;
    }
    return true;
  };

  if (!checkChain(nodePath)) return "node";
  let real: string;
  try {
    real = realpathSync(nodePath);
  } catch {
    return "node";
  }
  if (!checkChain(real)) return "node";
  try {
    const st = statSync(real);
    if (!st.isFile() || st.uid !== adminUid || (st.mode & 0o022) !== 0 || (st.mode & 0o111) === 0) return "node";
  } catch {
    return "node";
  }
  return nodePath;
}

/** Builds the exact argument list for invoking `sudo` (or `/bin/sh` as root) with no Node.js or Broam code. */
export function buildPrivilegedInvocation(stageDir: string, options: { readonly isRoot: boolean; readonly isInteractive: boolean }): { readonly cmd: string; readonly args: readonly string[] } {
  const shArgs = ["-eu", "-c", PRIVILEGED_APPLY_SCRIPT, "--", stageDir];
  if (options.isRoot) return { cmd: "/bin/sh", args: shArgs };
  return { cmd: "sudo", args: [...(options.isInteractive ? [] : ["-n"]), "/bin/sh", ...shArgs] };
}

function writeStageDir(batch: SystemBatch): string {
  const stageDir = mkdtempSync(join(tmpdir(), "broam-stage-"));
  chmodSync(stageDir, 0o700);
  if (batch.hook?.action === "write") writeFileSync(join(stageDir, "hook.new"), batch.hook.content, { mode: 0o600 });
  else if (batch.hook?.action === "remove") writeFileSync(join(stageDir, "hook.rm"), "", { mode: 0o600 });

  const stageSlot = (name: "claude" | "codex", slot: SystemBatch["claude"]): void => {
    if (slot === undefined) return;
    if (slot.expected === null) writeFileSync(join(stageDir, `${name}.absent`), "", { mode: 0o600 });
    else writeFileSync(join(stageDir, `${name}.expected`), slot.expected, { mode: 0o600 });
    if (slot.action === "write" && slot.content !== undefined) {
      writeFileSync(join(stageDir, `${name}.new`), slot.content, { mode: 0o600 });
      const modeStr = slot.mode === 0o600 ? "0600" : slot.mode === 0o640 ? "0640" : "0644";
      writeFileSync(join(stageDir, `${name}.mode`), `${modeStr}\n`, { mode: 0o600 });
    } else if (slot.action === "remove") {
      writeFileSync(join(stageDir, `${name}.rm`), "", { mode: 0o600 });
    }
  };
  stageSlot("claude", batch.claude);
  stageSlot("codex", batch.codex);
  return stageDir;
}

function applySystemBatchDirect(batch: SystemBatch, systemRoot: string, adminUid: number, beforeWrite?: (path: string) => void): PrivilegedResult {
  const paths = systemPathsFor(systemRoot);
  // 1. Re-verify admin paths and snapshots BEFORE mutating anything.
  for (const target of [paths.hookFile, paths.claudeFile, paths.codexFile]) {
    if (checkAdminPath(target, adminUid, systemRoot) !== null) return "unsafe";
  }
  const verifySnapshot = (filePath: string, expected: Buffer | null): boolean => {
    beforeWrite?.(filePath);
    if (expected === null) return !existsSync(filePath);
    if (!existsSync(filePath)) return false;
    return readFileSync(filePath).equals(expected);
  };
  if (batch.claude !== undefined && !verifySnapshot(paths.claudeFile, batch.claude.expected)) return "conflict";
  if (batch.codex !== undefined && !verifySnapshot(paths.codexFile, batch.codex.expected)) return "conflict";

  const atomicSysWrite = (filePath: string, content: Buffer, mode: number): void => {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmp = join(dir, `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, filePath);
  };

  if (batch.hook?.action === "write") atomicSysWrite(paths.hookFile, batch.hook.content, 0o755);
  if (batch.claude?.action === "write" && batch.claude.content !== undefined) atomicSysWrite(paths.claudeFile, batch.claude.content, batch.claude.mode ?? 0o644);
  else if (batch.claude?.action === "remove") rmSync(paths.claudeFile, { force: true });
  if (batch.codex?.action === "write" && batch.codex.content !== undefined) atomicSysWrite(paths.codexFile, batch.codex.content, batch.codex.mode ?? 0o644);
  else if (batch.codex?.action === "remove") rmSync(paths.codexFile, { force: true });
  if (batch.hook?.action === "remove") {
    rmSync(paths.hookFile, { force: true });
    removeEmptyDir(paths.hookDir);
  }
  return "ok";
}

function defaultApplySystemBatch(
  batch: SystemBatch,
  options: { readonly systemRoot: string; readonly adminUid: number; readonly isRoot: boolean; readonly isInteractive: boolean; readonly beforeWrite?: (path: string) => void },
): PrivilegedResult {
  if (batch.hook === undefined && batch.claude === undefined && batch.codex === undefined) return "ok";
  // Never invoke real sudo for a test systemRoot.
  if (resolve(options.systemRoot) !== "/") {
    if (!options.isRoot) return "denied";
    return applySystemBatchDirect(batch, options.systemRoot, options.adminUid, options.beforeWrite);
  }
  const stageDir = writeStageDir(batch);
  try {
    options.beforeWrite?.(SYSTEM_CODEX_FILE);
    const { cmd, args } = buildPrivilegedInvocation(stageDir, { isRoot: options.isRoot, isInteractive: options.isInteractive });
    const res = spawnSync(cmd, [...args], { stdio: "inherit" });
    if (res.status === 0) return "ok";
    if (res.status === CONFLICT_EXIT_CODE) return "conflict";
    if (res.status === UNSAFE_PATH_EXIT_CODE) return "unsafe";
    return "denied";
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

// --- Safe user-file inspection, disk-space preflight, link/mode preservation, and compare-before-replace ---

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

function assertTargetWritable(inspected: InspectedFile): void {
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
}

function inspectUserTarget(filePath: string): InspectedFile {
  const abs = resolve(filePath);
  let lst;
  try {
    lst = lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`${abs} cannot be inspected (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
    }
    // File does not exist yet: find nearest existing ancestor directory.
    let ancestor = dirname(abs);
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error(`${abs} has no existing parent directory.`);
      ancestor = parent;
    }
    const ancStat = statSync(ancestor);
    if (!ancStat.isDirectory()) throw new Error(`${ancestor} is not a directory, so ${abs} cannot be created.`);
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
  const bytes = readFileSync(targetPath);
  return {
    requestedPath: abs,
    targetPath,
    existingDir: dirname(targetPath),
    exists: true,
    isLink,
    bytes,
    mode: st.mode & 0o7777,
    uid: st.uid,
    gid: st.gid,
    nlink: st.nlink,
  };
}

function checkDiskSpace(planned: readonly { readonly existingDir: string; readonly bytesNeeded: number; readonly label: string }[], statfsImpl: (path: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint }): void {
  const byDev = new Map<number, { readonly dir: string; readonly labels: string[]; bytes: number }>();
  for (const item of planned) {
    if (item.bytesNeeded <= 0) continue;
    const dev = statSync(item.existingDir).dev;
    const entry = byDev.get(dev) ?? { dir: item.existingDir, labels: [], bytes: 0 };
    entry.bytes += item.bytesNeeded;
    entry.labels.push(item.label);
    byDev.set(dev, entry);
  }
  for (const entry of byDev.values()) {
    let fsInfo;
    try {
      fsInfo = statfsImpl(entry.dir);
    } catch {
      continue;
    }
    const available = Number(fsInfo.bavail) * Number(fsInfo.bsize);
    const needed = entry.bytes + 4096;
    if (available < needed) {
      throw new Error(`Not enough free disk space on ${entry.dir} to update ${entry.labels[0]}.`);
    }
  }
}

function isDirWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function writePreserving(
  inspected: InspectedFile,
  newBytes: Buffer | null,
  options: { readonly newMode?: number; readonly forceMode?: number; readonly dirMode?: number; readonly atomicOnly?: boolean; readonly emptyLinkFallback?: Buffer } = {},
): void {
  if (newBytes === null) {
    if (!inspected.exists) return;
    if (inspected.isLink) {
      // Keep the symlink intact by updating its target in place.
      writePreserving(inspected, options.emptyLinkFallback ?? Buffer.from("{}\n", "utf8"), options);
      return;
    }
    rmSync(inspected.targetPath, { force: true });
    return;
  }

  if (!inspected.exists) {
    const dir = dirname(inspected.targetPath);
    mkdirSync(dir, { recursive: true, mode: options.dirMode ?? 0o755 });
    const mode = options.forceMode ?? options.newMode ?? 0o644;
    const tmp = join(dir, `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(tmp, newBytes, { mode });
      chmodSync(tmp, mode);
      renameSync(tmp, inspected.targetPath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return;
  }

  const mode = options.forceMode ?? inspected.mode ?? 0o644;
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  const myGid = typeof process.getgid === "function" ? process.getgid() : null;
  const canAtomic =
    (options.atomicOnly === true || (inspected.uid === myUid && inspected.gid === myGid && inspected.nlink === 1)) &&
    isDirWritable(dirname(inspected.targetPath));

  if (canAtomic) {
    const tmp = join(dirname(inspected.targetPath), `.broam-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(tmp, newBytes, { mode });
      chmodSync(tmp, mode);
      renameSync(tmp, inspected.targetPath);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return;
  }

  // Preserve owner, group, inode, hard links, and permissions by updating in place.
  const fd = openSync(inspected.targetPath, "r+");
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, newBytes, 0, newBytes.length, 0);
    fsyncSync(fd);
    if (options.forceMode !== undefined) chmodSync(inspected.targetPath, options.forceMode);
  } finally {
    closeSync(fd);
  }
}

function liveBytesMatch(inspected: InspectedFile): boolean {
  if (!inspected.exists) return !existsSync(inspected.targetPath);
  if (!existsSync(inspected.targetPath)) return false;
  return readFileSync(inspected.targetPath).equals(inspected.bytes!);
}

/**
 * Executes a compare-before-replace edit on a user file, retrying up to `MAX_CONFLICT_RETRIES`
 * times if another writer changes the file between read and write.
 */
function commitUserEdit<T extends { readonly changed: boolean; readonly content: string | null }>(
  filePath: string,
  compute: (existingText: string | null) => T,
  options: {
    readonly newMode?: number;
    readonly forceMode?: number;
    readonly dirMode?: number;
    readonly atomicOnly?: boolean;
    readonly emptyLinkFallback?: Buffer;
    readonly beforeWrite?: (path: string) => void;
  } = {},
): T {
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const inspected = inspectUserTarget(filePath);
    const existingText = inspected.bytes === null ? null : inspected.bytes.toString("utf8");
    const result = compute(existingText);
    if (!result.changed && !(options.forceMode !== undefined && inspected.exists && inspected.mode !== options.forceMode)) {
      return result;
    }
    assertTargetWritable(inspected);
    options.beforeWrite?.(inspected.requestedPath);
    if (!liveBytesMatch(inspected)) continue;
    const nextBytes = result.content === null ? null : Buffer.from(result.content, "utf8");
    writePreserving(inspected, nextBytes, options);
    return result;
  }
  throw new Error(`${filePath} changed while Broam was updating it. Run the command again.`);
}

function removeEmptyDir(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // Ignore if absent or not empty.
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
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? `~/${rel}` : filePath;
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
  const payload =
    agent === "antigravity"
      ? JSON.stringify({ conversationId: "broam-hook-setup", invocationNum: 0, trial: true })
      : JSON.stringify({ session_id: "broam-hook-setup", trial: true });
  const started = performance.now();
  return new Promise<TrialRunResult>((resolveResult) => {
    const child = spawn("/bin/sh", ["-c", command], {
      env: env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const finish = (res: TrialRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, elapsedMs: Math.max(1, Math.round(performance.now() - started)), error: "timed out after 8000 ms" });
    }, 8000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      finish({ ok: false, elapsedMs: Math.max(1, Math.round(performance.now() - started)), error: error.message });
    });
    child.on("close", (status: number | null) => {
      const elapsedMs = Math.max(1, Math.round(performance.now() - started));
      if (status !== 0) finish({ ok: false, elapsedMs, error: (stderr || `exited with status ${String(status)}`).trim() });
      else if (stderr.trim() !== "") finish({ ok: false, elapsedMs, error: stderr.trim() });
      else finish({ ok: true, elapsedMs });
    });
    child.stdin.end(payload);
  });
}

const instanceLabel = (list: readonly DiscoveredInstance[], instance: DiscoveredInstance): string =>
  list.length > 1 || instance.hasCustomHome ? `${AGENT_NAMES[instance.agent]} (${instance.name})` : AGENT_NAMES[instance.agent];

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
        user: { type: "boolean", default: false },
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
  const systemRoot = deps.systemRoot ?? "/";
  const adminUid = deps.adminUid ?? 0;
  const sysPaths = systemPathsFor(systemRoot);
  const nodePath = deps.nodePath ?? process.execPath;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const statfsImpl = deps.statfsImpl ?? statfsSync;
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);
  const userOnly = parsed.values["user"] === true;

  const rawBroamUrl =
    parsed.positionals[0]?.trim() ||
    env["BROAM_HOOK_BROAM_URL"]?.trim() ||
    readExistingHookSetting([paths.configFile, join(sysPaths.etcDir, "broam", "hook.yml")], "broam-url");

  if (!rawBroamUrl) {
    err(`Missing Broam's address.\n\n${SETUP_HELP}`);
    return 2;
  }
  if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/u.test(rawBroamUrl)) {
    err(formatErrorLine(icons.bad, `"${rawBroamUrl}" is not an http:// or https:// address. Nothing was changed.`));
    return 2;
  }
  const broamUrl = rawBroamUrl.replace(/\/+$/u, "");

  const explicitCaFile =
    (typeof parsed.values["ca-file"] === "string" ? parsed.values["ca-file"].trim() : undefined) ||
    env["BROAM_HOOK_CA_FILE"]?.trim() ||
    env["NODE_EXTRA_CA_CERTS"]?.trim();
  const effectiveCaFile = explicitCaFile || readExistingHookSetting([paths.configFile, join(sysPaths.etcDir, "broam", "hook.yml")], "ca-file");
  const caFileToWrite = explicitCaFile ? resolve(expandHome(explicitCaFile, home)) : undefined;
  const caFileToTrust = effectiveCaFile ? resolve(expandHome(effectiveCaFile, home)) : undefined;
  if (caFileToTrust !== undefined) {
    try {
      trust(caFileToTrust, "ca-file");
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

  const keyResult = (deps.discoverKeysFn ?? discoverClientKeys)({ instances: installed, etcDir: sysPaths.etcDir });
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

  const claudeInstances = installed.filter((i) => i.agent === "claude-code");
  const codexInstances = installed.filter((i) => i.agent === "codex");
  const antigravityInstances = installed.filter((i) => i.agent === "antigravity");

  const claudeManaged = claudeInstances.length > 0 && isClaudeManagedElsewhere(sysPaths.etcDir);
  const codexManaged = codexInstances.length > 0 && isCodexManagedInToml(sysPaths.etcDir);

  const defaultHookSource = new URL(import.meta.url.endsWith(".mjs") ? "./hook.mjs" : "./main.ts", import.meta.url).pathname;
  const hookSourceFile = deps.hookSourceFile ?? defaultHookSource;
  let hookBytes: Buffer;
  try {
    hookBytes = readFileSync(hookSourceFile);
  } catch (error) {
    err(formatErrorLine(icons.bad, `Could not read hook script at ${hookSourceFile}: ${(error as Error).message} Nothing was changed.`));
    return 1;
  }

  const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;

  // 4. Preflight check: validate admin paths, user files, JSON/YAML syntax, permissions, symlinks, and disk space BEFORE writing anything.
  const wantMachineClaude = claudeInstances.length > 0 && !claudeManaged;
  const wantMachineCodex = codexInstances.length > 0 && !codexManaged;
  let useMachineWide = !userOnly && (wantMachineClaude || wantMachineCodex);

  if (useMachineWide) {
    const targetsToCheck = [
      sysPaths.hookFile,
      ...(wantMachineClaude ? [sysPaths.claudeFile] : []),
      ...(wantMachineCodex ? [sysPaths.codexFile] : []),
    ];
    let trustProblem: string | null = null;
    for (const target of targetsToCheck) {
      trustProblem = checkAdminPath(target, adminUid, systemRoot);
      if (trustProblem !== null) break;
    }
    if (trustProblem !== null) {
      err(formatErrorLine(icons.warn, `Cannot install machine-wide: ${trustProblem}.`));
      if (deps.confirmUserFallback !== undefined || isInteractive) {
        const accepted = await (deps.confirmUserFallback ?? defaultConfirmUserFallback)("Install in your user homes instead? [y/N] ");
        if (!accepted) {
          err("Nothing was changed.");
          return 1;
        }
        useMachineWide = false;
      } else {
        err("Run again with --user to install in each provider's home folder instead. Nothing was changed.");
        return 1;
      }
    }
  }

  const machineNode = chooseMachineNode(nodePath, adminUid);
  const systemCommandFor = (moment: "begin" | "end", agent: CodingAgent): string => shellCommand([machineNode, sysPaths.hookFile, moment, agent]);
  const userCommandFor = (moment: "begin" | "end", agent: CodingAgent): string => shellCommand([nodePath, paths.hookScript, moment, agent]);
  const ownedPaths = new Set([sysPaths.hookFile, paths.hookScript]);

  const preflightUserFiles = (includeUserClaudeCodex: boolean): void => {
    const spaceChecks: { readonly existingDir: string; readonly bytesNeeded: number; readonly label: string }[] = [];

    // Validate hook.yml target and existing YAML syntax.
    const hookYmlInfo = inspectUserTarget(paths.configFile);
    assertTargetWritable(hookYmlInfo);
    const previewYaml = mergeHookYaml(
      hookYmlInfo.bytes === null ? null : hookYmlInfo.bytes.toString("utf8"),
      { broamUrl, token: "brm_preflight_placeholder_token_000000000000", ...(caFileToWrite === undefined ? {} : { caFile: caFileToWrite }) },
      paths.configFile,
    );
    spaceChecks.push({ existingDir: hookYmlInfo.existingDir, bytesNeeded: Buffer.byteLength(previewYaml.content ?? ""), label: paths.configFile });

    // Validate user hook script target when needed.
    const needsUserHookCopy = includeUserClaudeCodex || antigravityInstances.length > 0;
    if (needsUserHookCopy) {
      const scriptInfo = inspectUserTarget(paths.hookScript);
      if (scriptInfo.bytes === null || !scriptInfo.bytes.equals(hookBytes)) {
        assertTargetWritable(scriptInfo);
        spaceChecks.push({ existingDir: scriptInfo.existingDir, bytesNeeded: hookBytes.length, label: paths.hookScript });
      }
    }

    // Validate Antigravity profile hooks.json files.
    const seen = new Set<string>();
    for (const instance of antigravityInstances) {
      const target = join(instance.homeDir, "config", "hooks.json");
      if (seen.has(target)) continue;
      seen.add(target);
      const info = inspectUserTarget(target);
      if (info.isLink && info.bytes !== null && hasBroamAntigravityHook(info.bytes.toString("utf8"))) continue;
      const change = mergeAntigravityHooks(info.bytes === null ? null : info.bytes.toString("utf8"), userCommandFor("begin", "antigravity"), userCommandFor("end", "antigravity"), ownedPaths, target, home);
      if (change.changed && change.content !== null) {
        assertTargetWritable(info);
        spaceChecks.push({ existingDir: info.existingDir, bytesNeeded: Buffer.byteLength(change.content), label: target });
      }
    }

    // Validate Claude & Codex user-home files (for user-home installs or cleaning leftover owned user hooks).
    const checkProviderHome = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string, mode: "install" | "cleanup"): void => {
      for (const instance of list) {
        const target = join(instance.homeDir, fileName);
        if (seen.has(target)) continue;
        seen.add(target);
        if (mode === "cleanup" && !existsSync(target)) continue;
        const info = inspectUserTarget(target);
        const text = info.bytes === null ? null : info.bytes.toString("utf8");
        const change =
          mode === "install"
            ? mergePromptAndStopHooks(text, userCommandFor("begin", agent), userCommandFor("end", agent), ownedPaths, target, home)
            : removePromptAndStopHooks(text!, ownedPaths, target, home);
        if (change.changed) {
          assertTargetWritable(info);
          if (change.content !== null) spaceChecks.push({ existingDir: info.existingDir, bytesNeeded: Buffer.byteLength(change.content), label: target });
        }
      }
    };

    if (claudeInstances.length > 0) {
      checkProviderHome(claudeInstances, "claude-code", "settings.json", includeUserClaudeCodex && !claudeManaged ? "install" : "cleanup");
    }
    if (codexInstances.length > 0) {
      checkProviderHome(codexInstances, "codex", "hooks.json", includeUserClaudeCodex && !codexManaged ? "install" : "cleanup");
    }

    checkDiskSpace(spaceChecks, statfsImpl);
  };

  try {
    // Also validate existing system JSON files before joining when using machine-wide.
    if (useMachineWide) {
      if (wantMachineClaude && existsSync(sysPaths.claudeFile)) {
        mergePromptAndStopHooks(readFileSync(sysPaths.claudeFile, "utf8"), systemCommandFor("begin", "claude-code"), systemCommandFor("end", "claude-code"), ownedPaths, sysPaths.claudeFile, home);
      }
      if (wantMachineCodex && existsSync(sysPaths.codexFile)) {
        mergePromptAndStopHooks(readFileSync(sysPaths.codexFile, "utf8"), systemCommandFor("begin", "codex"), systemCommandFor("end", "codex"), ownedPaths, sysPaths.codexFile, home);
      }
    }
    preflightUserFiles(!useMachineWide);
  } catch (error) {
    err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
    return 1;
  }

  // 5. Create one-time pairing code and join workspace with Broam.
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

  // 6. Apply machine-wide installation (at most ONE administrator prompt, with compare-before-replace retries).
  let systemInstalled = false;
  if (useMachineWide) {
    const applyBatch =
      deps.applySystemBatch ?? ((batch: SystemBatch) => defaultApplySystemBatch(batch, { systemRoot, adminUid, isRoot, isInteractive, ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}) }));

    let resolved = false;
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      const hookNeedsWrite = !existsSync(sysPaths.hookFile) || !readFileSync(sysPaths.hookFile).equals(hookBytes);
      let claudeOp: SystemBatch["claude"];
      let codexOp: SystemBatch["codex"];

      try {
        if (wantMachineClaude) {
          const exists = existsSync(sysPaths.claudeFile);
          const expected = exists ? readFileSync(sysPaths.claudeFile) : null;
          const mode = exists ? statSync(sysPaths.claudeFile).mode & 0o777 : 0o644;
          const change = mergePromptAndStopHooks(expected?.toString("utf8") ?? null, systemCommandFor("begin", "claude-code"), systemCommandFor("end", "claude-code"), ownedPaths, sysPaths.claudeFile, home);
          if (change.changed && change.content !== null) {
            claudeOp = { action: "write", expected, content: Buffer.from(change.content, "utf8"), mode };
          }
        }
        if (wantMachineCodex) {
          const exists = existsSync(sysPaths.codexFile);
          const expected = exists ? readFileSync(sysPaths.codexFile) : null;
          const mode = exists ? statSync(sysPaths.codexFile).mode & 0o777 : 0o644;
          const change = mergePromptAndStopHooks(expected?.toString("utf8") ?? null, systemCommandFor("begin", "codex"), systemCommandFor("end", "codex"), ownedPaths, sysPaths.codexFile, home);
          if (change.changed && change.content !== null) {
            codexOp = { action: "write", expected, content: Buffer.from(change.content, "utf8"), mode };
          }
        }
      } catch (error) {
        err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
        return 1;
      }

      if (!hookNeedsWrite && claudeOp === undefined && codexOp === undefined) {
        systemInstalled = true;
        resolved = true;
        break;
      }

      const batch: SystemBatch = {
        ...(hookNeedsWrite ? { hook: { action: "write", content: hookBytes } } : {}),
        ...(claudeOp !== undefined ? { claude: claudeOp } : {}),
        ...(codexOp !== undefined ? { codex: codexOp } : {}),
      };
      const outcome = applyBatch(batch);
      if (outcome === "ok") {
        systemInstalled = true;
        resolved = true;
        break;
      }
      if (outcome === "conflict") continue;
      if (outcome === "unsafe") {
        err(formatErrorLine(icons.bad, "Machine-wide destination failed safety checks before writing. Run again with --user to install in user homes. Nothing was changed."));
        return 1;
      }
      // `denied`: administrator elevation unavailable or declined -> fall back to user homes.
      systemInstalled = false;
      resolved = true;
      break;
    }

    if (!resolved) {
      err(formatErrorLine(icons.bad, "A machine-wide hook file kept changing while Broam was updating it. Run the command again. Nothing was changed."));
      return 1;
    }
  }

  // If machine-wide fell back to user homes, preflight ALL user-home files BEFORE writing anything!
  const claudeInUserHomes = wantMachineClaude && !systemInstalled;
  const codexInUserHomes = wantMachineCodex && !systemInstalled;
  if (useMachineWide && !systemInstalled) {
    try {
      preflightUserFiles(true);
    } catch (error) {
      err(formatErrorLine(icons.bad, `${(error as Error).message} Nothing was changed.`));
      return 1;
    }
  }

  // 7. Write user hook copy (only if needed) and update user-home hook files with compare-before-replace.
  const hookLines: string[] = [];
  const trialEntries: { readonly command: string; readonly agent: CodingAgent }[] = [];
  const recordTrial = (command: string, agent: CodingAgent): void => {
    if (!trialEntries.some((entry) => entry.command === command)) trialEntries.push({ command, agent });
  };

  try {
    if (claudeInUserHomes || codexInUserHomes || antigravityInstances.length > 0) {
      const scriptInfo = inspectUserTarget(paths.hookScript);
      if (scriptInfo.bytes === null || !scriptInfo.bytes.equals(hookBytes)) {
        writePreserving(scriptInfo, hookBytes, { newMode: 0o755, forceMode: 0o755, dirMode: 0o755, atomicOnly: true });
      }
    }

    const cleanupUserHomes = (list: readonly DiscoveredInstance[], fileName: string): void => {
      const seen = new Set<string>();
      for (const instance of list) {
        const target = join(instance.homeDir, fileName);
        if (seen.has(target) || !existsSync(target)) continue;
        seen.add(target);
        commitUserEdit(target, (text) => removePromptAndStopHooks(text!, ownedPaths, target, home), {
          ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
        });
      }
    };

    const installUserHomes = (list: readonly DiscoveredInstance[], agent: "claude-code" | "codex", fileName: string): void => {
      const seen = new Set<string>();
      const beginCmd = userCommandFor("begin", agent);
      const endCmd = userCommandFor("end", agent);
      for (const instance of list) {
        const target = join(instance.homeDir, fileName);
        if (!seen.has(target)) {
          seen.add(target);
          commitUserEdit(target, (text) => mergePromptAndStopHooks(text, beginCmd, endCmd, ownedPaths, target, home), {
            newMode: 0o644,
            ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
          });
        }
        const label = instanceLabel(list, instance);
        const shown = shortPath(target, home);
        if (agent === "claude-code") {
          hookLines.push(`${icons.warn} ${label.padEnd(18)} its hook is in ${shown}. It works from there too.`);
        } else {
          hookLines.push(`${icons.warn} ${label.padEnd(18)} its hook is in ${shown}, and Codex skips it until you approve it: start codex, type /hooks, and trust "broam-hook".`);
        }
      }
      recordTrial(beginCmd, agent);
    };

    if (claudeInstances.length === 0) {
      hookLines.push(`${icons.dim} ${"Claude Code".padEnd(18)} not installed in T3 Code, skipped`);
    } else if (claudeManaged) {
      cleanupUserHomes(claudeInstances, "settings.json");
      for (const instance of claudeInstances) {
        hookLines.push(`${icons.ok} ${instanceLabel(claudeInstances, instance).padEnd(18)} hook already managed for the whole machine`);
      }
    } else if (systemInstalled) {
      cleanupUserHomes(claudeInstances, "settings.json");
      recordTrial(systemCommandFor("begin", "claude-code"), "claude-code");
      for (const instance of claudeInstances) {
        hookLines.push(`${icons.ok} ${instanceLabel(claudeInstances, instance).padEnd(18)} hook installed for the whole machine`);
      }
    } else {
      installUserHomes(claudeInstances, "claude-code", "settings.json");
    }

    if (codexInstances.length === 0) {
      hookLines.push(`${icons.dim} ${"Codex".padEnd(18)} not installed in T3 Code, skipped`);
    } else if (codexManaged) {
      cleanupUserHomes(codexInstances, "hooks.json");
      for (const instance of codexInstances) {
        hookLines.push(`${icons.ok} ${instanceLabel(codexInstances, instance).padEnd(18)} hook already managed for the whole machine`);
      }
    } else if (systemInstalled) {
      cleanupUserHomes(codexInstances, "hooks.json");
      recordTrial(systemCommandFor("begin", "codex"), "codex");
      for (const instance of codexInstances) {
        hookLines.push(`${icons.ok} ${instanceLabel(codexInstances, instance).padEnd(18)} hook installed for the whole machine`);
      }
    } else {
      installUserHomes(codexInstances, "codex", "hooks.json");
    }

    if (antigravityInstances.length === 0) {
      hookLines.push(`${icons.dim} ${"Antigravity".padEnd(18)} not installed in T3 Code, skipped`);
    } else {
      const beginCmd = userCommandFor("begin", "antigravity");
      const endCmd = userCommandFor("end", "antigravity");
      for (const instance of antigravityInstances) {
        const target = join(instance.homeDir, "config", "hooks.json");
        const label = instanceLabel(antigravityInstances, instance);
        const info = inspectUserTarget(target);
        if (info.isLink && info.bytes !== null && hasBroamAntigravityHook(info.bytes.toString("utf8"))) {
          hookLines.push(`${icons.ok} ${label.padEnd(18)} hook already managed in T3 Code's profile`);
          continue;
        }
        const res = commitUserEdit(target, (text) => mergeAntigravityHooks(text, beginCmd, endCmd, ownedPaths, target, home), {
          newMode: 0o644,
          ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
        });
        recordTrial(beginCmd, "antigravity");
        if (res.disabled) {
          hookLines.push(`${icons.warn} ${label.padEnd(18)} hook is in ${shortPath(target, home)}, but its "${ANTIGRAVITY_GROUP}" group is switched off; enable it there for Broam to gate turns.`);
        } else {
          hookLines.push(`${icons.ok} ${label.padEnd(18)} hook installed in T3 Code's profile for it`);
        }
      }
    }

    // 8. Commit `~/.config/broam/hook.yml` LAST, atomically in ONE step, mode 0600, holding both URL and token.
    commitUserEdit(
      paths.configFile,
      (text) => mergeHookYaml(text, { broamUrl, token: joined.token, ...(caFileToWrite === undefined ? {} : { caFile: caFileToWrite }) }, paths.configFile),
      {
        newMode: 0o600,
        forceMode: 0o600,
        dirMode: 0o700,
        atomicOnly: true,
        ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
      },
    );
  } catch (error) {
    err(formatErrorLine(icons.bad, (error as Error).message));
    return 1;
  }

  // 9. Run the trial question through the exact written hook command entry (activates the new token).
  const runTrial = deps.runTrialCommand ?? defaultRunTrialCommand;
  if (trialEntries.length === 0) {
    // All agents were already externally managed; invoke the local hook source directly to activate the token.
    trialEntries.push({ command: shellCommand([nodePath, hookSourceFile, "begin", installed[0]!.agent]), agent: installed[0]!.agent });
  }
  const trialEnv: Record<string, string | undefined> = { ...env, HOME: home };
  let trialMs = 0;
  for (const entry of trialEntries) {
    const res = await runTrial(entry.command, entry.agent, trialEnv);
    trialMs = Math.max(trialMs, res.elapsedMs);
    if (!res.ok) {
      err(formatErrorLine(icons.bad, `Trial question failed running "${entry.command}": ${res.error ?? "unknown error"}`));
      return 1;
    }
  }

  // 10. Report everything clearly.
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

/** Runs `broam-hook remove`. Removes only Broam's own installed hooks and settings, preserving everything else. */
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
  const systemRoot = deps.systemRoot ?? "/";
  const adminUid = deps.adminUid ?? 0;
  const sysPaths = systemPathsFor(systemRoot);
  const icons = makeIcons(parsed.values["no-color"] === true);
  const paths = broamUserPaths(home, env);
  const ownedPaths = new Set([sysPaths.hookFile, paths.hookScript]);

  const removed: string[] = [];

  // 1. Machine-wide hook files & administrator-owned hook copy (with compare-before-replace retries).
  const isRoot = deps.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);
  const isInteractive = deps.isInteractive ?? process.stdin.isTTY === true;
  const applyBatch =
    deps.applySystemBatch ?? ((batch: SystemBatch) => defaultApplySystemBatch(batch, { systemRoot, adminUid, isRoot, isInteractive, ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}) }));

  let systemResolved = false;
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    let claudeOp: SystemBatch["claude"];
    let codexOp: SystemBatch["codex"];
    const hookExists = existsSync(sysPaths.hookFile);

    try {
      if (existsSync(sysPaths.claudeFile)) {
        const expected = readFileSync(sysPaths.claudeFile);
        const mode = statSync(sysPaths.claudeFile).mode & 0o777;
        const change = removePromptAndStopHooks(expected.toString("utf8"), ownedPaths, sysPaths.claudeFile, home);
        if (change.changed) {
          claudeOp = change.content === null ? { action: "remove", expected } : { action: "write", expected, content: Buffer.from(change.content, "utf8"), mode };
        }
      }
      if (existsSync(sysPaths.codexFile)) {
        const expected = readFileSync(sysPaths.codexFile);
        const mode = statSync(sysPaths.codexFile).mode & 0o777;
        const change = removePromptAndStopHooks(expected.toString("utf8"), ownedPaths, sysPaths.codexFile, home);
        if (change.changed) {
          codexOp = change.content === null ? { action: "remove", expected } : { action: "write", expected, content: Buffer.from(change.content, "utf8"), mode };
        }
      }
    } catch (error) {
      err(formatErrorLine(icons.bad, (error as Error).message));
      return 1;
    }

    if (!hookExists && claudeOp === undefined && codexOp === undefined) {
      systemResolved = true;
      break;
    }

    for (const target of [
      ...(hookExists ? [sysPaths.hookFile] : []),
      ...(claudeOp !== undefined ? [sysPaths.claudeFile] : []),
      ...(codexOp !== undefined ? [sysPaths.codexFile] : []),
    ]) {
      const problem = checkAdminPath(target, adminUid, systemRoot);
      if (problem !== null) {
        err(formatErrorLine(icons.bad, `Refusing to modify machine-wide path: ${problem}.`));
        return 1;
      }
    }

    const batch: SystemBatch = {
      ...(hookExists ? { hook: { action: "remove" } } : {}),
      ...(claudeOp !== undefined ? { claude: claudeOp } : {}),
      ...(codexOp !== undefined ? { codex: codexOp } : {}),
    };
    const outcome = applyBatch(batch);
    if (outcome === "ok") {
      if (claudeOp !== undefined) removed.push(sysPaths.claudeFile);
      if (codexOp !== undefined) removed.push(sysPaths.codexFile);
      if (hookExists) removed.push(sysPaths.hookFile);
      systemResolved = true;
      break;
    }
    if (outcome === "conflict") continue;
    if (outcome === "unsafe") {
      err(formatErrorLine(icons.bad, "Machine-wide destination failed safety checks before modifying."));
      return 1;
    }
    const list = [claudeOp !== undefined ? sysPaths.claudeFile : null, codexOp !== undefined ? sysPaths.codexFile : null, hookExists ? sysPaths.hookFile : null].filter(Boolean);
    err(formatErrorLine(icons.bad, `Administrator rights are needed to remove Broam's machine-wide hooks (${list.join(", ")}).`));
    return 1;
  }

  if (!systemResolved) {
    err(formatErrorLine(icons.bad, "A machine-wide hook file kept changing while Broam was updating it. Run the command again."));
    return 1;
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

  try {
    for (const file of [...claudeSettingsFiles, ...codexHookFiles]) {
      if (!existsSync(file)) continue;
      const res = commitUserEdit(file, (text) => removePromptAndStopHooks(text!, ownedPaths, file, home), {
        ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
      });
      if (res.changed) removed.push(shortPath(file, home));
    }

    for (const file of antigravityHookFiles) {
      if (!existsSync(file)) continue;
      const res = commitUserEdit(file, (text) => removeAntigravityHooks(text!, ownedPaths, file, home), {
        ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
      });
      if (res.changed) removed.push(shortPath(file, home));
    }

    // 3. Remove only Broam setup's settings from `~/.config/broam/hook.yml` (keeping comments & other settings).
    if (existsSync(paths.configFile)) {
      const res = commitUserEdit(paths.configFile, (text) => removeHookYaml(text!, paths.configFile), {
        emptyLinkFallback: Buffer.from("", "utf8"),
        ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
      });
      if (res.changed) {
        if (!existsSync(paths.configFile)) removeEmptyDir(paths.configDir);
        removed.push(shortPath(paths.configFile, home));
      }
    }

    // 4. Remove Broam's copied user hook script.
    if (existsSync(paths.hookScript)) {
      rmSync(paths.hookScript, { force: true });
      removeEmptyDir(paths.dataDir);
      removed.push(shortPath(paths.hookScript, home));
    }
  } catch (error) {
    err(formatErrorLine(icons.bad, (error as Error).message));
    return 1;
  }

  if (removed.length === 0) {
    out("Nothing of Broam was installed here.");
    return 0;
  }
  for (const item of removed) out(`${icons.ok} Removed ${item}`);
  out("");
  out("Broam's hook and settings have been removed. To remove this workspace from Broam itself, press Remove beside it on the budget page.");
  return 0;
}
