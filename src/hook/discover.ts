import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml, TomlError } from "smol-toml";

import type { CodingAgent } from "../interface/v0-2/http-api.generated.ts";

export interface RunningT3Server {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly origin: string;
  readonly host: string | undefined;
  readonly port: number;
  readonly id: string;
  readonly name: string;
  readonly serverVersion: string | undefined;
}

export interface DiscoveredInstance {
  readonly id: string;
  readonly name: string;
  readonly agent: CodingAgent;
  readonly installed: boolean;
  /** For Claude Code: CLAUDE_CONFIG_DIR (default `~/.claude`). For Codex: CODEX_HOME (default `~/.codex`). For Antigravity: T3 Code's profile folder. */
  readonly homeDir: string;
  /** True when the instance uses a non-default home folder. */
  readonly hasCustomHome: boolean;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Set when Codex uses a T3 Code shadow home (`shadowHomePath`). */
  readonly shadowHomeDir?: string;
  /** Optional CLI launch arguments configured on the T3 Code provider instance. */
  readonly launchArgs?: string;
  /** User home directory for `~` expansion in paths such as Codex `auth.cwd`. */
  readonly home?: string;
}

export interface ClientKeyGroup {
  readonly sha256: string;
  readonly "coding-agents": readonly CodingAgent[];
}

export interface KeyDiscoveryIssue {
  readonly instanceId: string;
  readonly instanceName: string;
  readonly agent: CodingAgent;
  readonly kind: "helper-failed" | "ambiguous" | "invalid-file" | "no-gateway";
  readonly message: string;
}

export interface KeyDiscoveryResult {
  readonly keys: readonly ClientKeyGroup[];
  readonly byInstance: Readonly<Record<string, string>>;
  readonly issues: readonly KeyDiscoveryIssue[];
}

export type HelperRunResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

export interface CodexAuthRunSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface ClaudeHelperRunSpec {
  readonly command: string;
  readonly timeoutMs: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Codex 0.180.0 `DEFAULT_PROVIDER_AUTH_TIMEOUT_MS` (`codex-rs/protocol/src/config_types.rs`). */
export const DEFAULT_CODEX_AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_CLAUDE_HELPER_TIMEOUT_MS = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const hasNul = (value: string): boolean => value.includes("\0");

export const expandHome = (path: string, home: string): string => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** T3 Code's exact Antigravity profile directory formula (`resolveAntigravityInstanceDirectories`). */
export const antigravityProfileDir = (stateDir: string, instanceId: string): string => join(stateDir, "providers", "antigravity", sha256(instanceId));

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function commandExists(command: string, env: Readonly<Record<string, string | undefined>>, extraDirs: readonly string[] = []): boolean {
  if (command.includes("/")) return isExecutable(command);
  const dirs = [...(env["PATH"] ?? "").split(":").filter(Boolean), ...extraDirs];
  return dirs.some((dir) => isExecutable(join(dir, command)));
}

/** Finds the running local T3 Code server from `server-runtime.json` and verifies its descriptor. */
export async function discoverT3Server(options: {
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly baseDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly isPidAlive?: (pid: number) => boolean;
}): Promise<RunningT3Server | null> {
  const { home, env, fetchImpl = fetch, isPidAlive = isProcessAlive } = options;
  const rawBase = options.baseDir ?? env["T3CODE_HOME"] ?? join(home, ".t3");
  const baseDir = resolve(expandHome(rawBase, home));
  for (const variant of ["userdata", "dev"] as const) {
    const stateDir = join(baseDir, variant);
    const runtimeFile = join(stateDir, "server-runtime.json");
    if (!existsSync(runtimeFile)) continue;
    let runtime: unknown;
    try {
      runtime = JSON.parse(readFileSync(runtimeFile, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(runtime) || typeof runtime["pid"] !== "number" || typeof runtime["origin"] !== "string" || typeof runtime["port"] !== "number") continue;
    if (!isPidAlive(runtime["pid"])) continue;
    try {
      const url = `${runtime["origin"].replace(/\/+$/u, "")}/.well-known/t3/environment`;
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) continue;
      const descriptor = (await response.json()) as unknown;
      if (!isRecord(descriptor) || typeof descriptor["environmentId"] !== "string" || typeof descriptor["label"] !== "string") continue;
      return {
        baseDir,
        stateDir,
        origin: runtime["origin"],
        host: typeof runtime["host"] === "string" ? runtime["host"] : undefined,
        port: runtime["port"],
        id: descriptor["environmentId"],
        name: descriptor["label"],
        serverVersion: typeof runtime["serverVersion"] === "string" ? runtime["serverVersion"] : typeof descriptor["serverVersion"] === "string" ? descriptor["serverVersion"] : undefined,
      };
    } catch {
      continue;
    }
  }
  return null;
}

const DRIVER_TO_AGENT: Readonly<Record<string, CodingAgent>> = {
  claudeAgent: "claude-code",
  codex: "codex",
  antigravity: "antigravity",
};

const DEFAULT_BINARIES: Record<CodingAgent, readonly string[]> = {
  "claude-code": ["claude"],
  codex: ["codex"],
  antigravity: ["agy", "antigravity"],
};

function instanceEnv(baseEnv: Readonly<Record<string, string | undefined>>, raw: unknown): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  if (!Array.isArray(raw)) return merged;
  for (const item of raw) {
    if (!isRecord(item) || typeof item["name"] !== "string") continue;
    if (typeof item["value"] === "string" && item["value"] !== "") merged[item["name"]] = item["value"];
  }
  return merged;
}

/** Reads T3 Code's `settings.json` and lists every enabled Claude Code, Codex and Antigravity provider instance. */
export function discoverInstances(options: {
  readonly home: string;
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly hasCommand?: (cmd: string, env: Readonly<Record<string, string | undefined>>, extraDirs: readonly string[]) => boolean;
  readonly includeDisabled?: boolean;
}): DiscoveredInstance[] {
  const { home, stateDir, env, hasCommand = commandExists } = options;
  const settingsFile = join(stateDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsFile, "utf8"));
      if (isRecord(parsed)) settings = parsed;
    } catch {
      // Malformed settings.json falls back to T3 Code's own defaults.
    }
  }

  interface RawInstance {
    readonly id: string;
    readonly driver: string;
    readonly displayName: string | undefined;
    readonly enabled: boolean | undefined;
    readonly environment: unknown;
    readonly config: Record<string, unknown>;
  }

  const byId = new Map<string, RawInstance>();
  if (isRecord(settings["providerInstances"])) {
    for (const [id, entry] of Object.entries(settings["providerInstances"])) {
      if (!isRecord(entry) || typeof entry["driver"] !== "string") continue;
      if (!(entry["driver"] in DRIVER_TO_AGENT)) continue;
      const config = isRecord(entry["config"]) ? entry["config"] : {};
      const explicitEnabled = typeof entry["enabled"] === "boolean" ? entry["enabled"] : typeof config["enabled"] === "boolean" ? config["enabled"] : undefined;
      byId.set(id, {
        id,
        driver: entry["driver"],
        displayName: typeof entry["displayName"] === "string" && entry["displayName"].trim() !== "" ? entry["displayName"].trim() : undefined,
        enabled: explicitEnabled,
        environment: entry["environment"],
        config,
      });
    }
  }

  if (isRecord(settings["providers"])) {
    for (const [driver, blob] of Object.entries(settings["providers"])) {
      if (!(driver in DRIVER_TO_AGENT) || !isRecord(blob) || byId.has(driver)) continue;
      const explicitEnabled = typeof blob["enabled"] === "boolean" ? blob["enabled"] : undefined;
      byId.set(driver, { id: driver, driver, displayName: undefined, enabled: explicitEnabled, environment: undefined, config: blob });
    }
  }

  for (const driver of ["claudeAgent", "codex", "antigravity"] as const) {
    if (!byId.has(driver)) {
      const hasAntigravityProfile = driver === "antigravity" && existsSync(antigravityProfileDir(stateDir, driver));
      byId.set(driver, {
        id: driver,
        driver,
        displayName: undefined,
        enabled: driver === "antigravity" ? hasAntigravityProfile : true,
        environment: undefined,
        config: {},
      });
    }
  }

  const extraDirs = [join(stateDir, "bin"), join(home, ".local/bin")];
  const instances: DiscoveredInstance[] = [];
  for (const entry of byId.values()) {
    const agent = DRIVER_TO_AGENT[entry.driver]!;
    if (!(entry.enabled ?? entry.driver !== "antigravity") && !options.includeDisabled) continue;

    const mergedEnv = instanceEnv(env, entry.environment);
    const configuredBin = typeof entry.config["binaryPath"] === "string" && entry.config["binaryPath"].trim() !== "" ? expandHome(entry.config["binaryPath"].trim(), home) : undefined;
    const binaries = configuredBin !== undefined ? [configuredBin] : DEFAULT_BINARIES[agent];
    const binFound = binaries.some((cmd) => hasCommand(cmd, mergedEnv, extraDirs));

    let homeDir: string;
    let hasCustomHome = false;
    let shadowHomeDir: string | undefined;
    if (agent === "antigravity") {
      homeDir = antigravityProfileDir(stateDir, entry.id);
      hasCustomHome = entry.id !== "antigravity";
    } else if (agent === "claude-code") {
      const defaultHome = join(home, ".claude");
      const rawHome = typeof entry.config["homePath"] === "string" && entry.config["homePath"].trim() !== "" ? entry.config["homePath"].trim() : mergedEnv["CLAUDE_CONFIG_DIR"]?.trim() || "";
      homeDir = rawHome !== "" ? resolve(expandHome(rawHome, home)) : defaultHome;
      hasCustomHome = homeDir !== resolve(defaultHome);
      if (hasCustomHome) mergedEnv["CLAUDE_CONFIG_DIR"] = homeDir;
    } else {
      const defaultHome = join(home, ".codex");
      const rawHome = typeof entry.config["homePath"] === "string" && entry.config["homePath"].trim() !== "" ? entry.config["homePath"].trim() : mergedEnv["CODEX_HOME"]?.trim() || "";
      homeDir = rawHome !== "" ? resolve(expandHome(rawHome, home)) : defaultHome;
      hasCustomHome = homeDir !== resolve(defaultHome);
      if (hasCustomHome) mergedEnv["CODEX_HOME"] = homeDir;
      const rawShadow = typeof entry.config["shadowHomePath"] === "string" && entry.config["shadowHomePath"].trim() !== "" ? entry.config["shadowHomePath"].trim() : undefined;
      if (rawShadow !== undefined) shadowHomeDir = resolve(expandHome(rawShadow, home));
    }

    const rawLaunchArgs = typeof entry.config["launchArgs"] === "string" && entry.config["launchArgs"].trim() !== "" ? entry.config["launchArgs"].trim() : undefined;
    const installed = binFound || (agent === "antigravity" && existsSync(homeDir));
    instances.push({
      id: entry.id,
      name: entry.displayName ?? entry.id,
      agent,
      installed,
      homeDir,
      hasCustomHome,
      environment: mergedEnv,
      ...(shadowHomeDir === undefined ? {} : { shadowHomeDir }),
      ...(rawLaunchArgs === undefined ? {} : { launchArgs: rawLaunchArgs }),
      home,
    });
  }
  return instances;
}

/** Parses Codex `config.toml` with `smol-toml`. Throws `TomlError` on duplicate keys or syntax errors. */
export function parseCodexToml(text: string): {
  readonly modelProvider?: string;
  readonly profile?: string;
  readonly openaiBaseUrl?: string;
  readonly hasProfileProviders: boolean;
  readonly providers: Record<string, Record<string, unknown>>;
} {
  const root = parseToml(text) as Record<string, unknown>;
  const modelProvider = typeof root["model_provider"] === "string" && root["model_provider"].trim() !== "" ? root["model_provider"].trim() : undefined;
  const profile = typeof root["profile"] === "string" && root["profile"].trim() !== "" ? root["profile"].trim() : undefined;
  const openaiBaseUrl = typeof root["openai_base_url"] === "string" && root["openai_base_url"].trim() !== "" ? root["openai_base_url"].trim() : undefined;
  let hasProfileProviders = false;
  if (isRecord(root["profiles"])) {
    for (const entry of Object.values(root["profiles"])) {
      if (isRecord(entry) && typeof entry["model_provider"] === "string" && entry["model_provider"].trim() !== "") hasProfileProviders = true;
    }
  }
  const providers: Record<string, Record<string, unknown>> = {};
  if (isRecord(root["model_providers"])) {
    for (const [name, entry] of Object.entries(root["model_providers"])) {
      if (isRecord(entry)) providers[name] = entry;
    }
  }
  return {
    ...(modelProvider === undefined ? {} : { modelProvider }),
    ...(profile === undefined ? {} : { profile }),
    ...(openaiBaseUrl === undefined ? {} : { openaiBaseUrl }),
    hasProfileProviders,
    providers,
  };
}

/** Splits a CLI launchArgs string without invoking a shell. */
export function splitLaunchArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < raw.length && /["\\$`]/u.test(raw[i + 1]!)) current += raw[++i]!;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < raw.length) {
      current += raw[++i]!;
      hasToken = true;
    } else if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

const isOfficialHost = (rawUrl: string | undefined, officialHosts: readonly string[]): boolean => {
  if (rawUrl === undefined || rawUrl.trim() === "") return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return officialHosts.some((official) => host === official || host.endsWith(`.${official}`));
  } catch {
    return true;
  }
};

/** Resolves Codex's `auth.command` as `resolve_provider_auth_program` in Codex 0.180.0 does. */
export function resolveCodexAuthProgram(command: string, cwd: string): string {
  if (isAbsolute(command)) return command;
  if (command.includes("/") || (sep !== "/" && command.includes(sep))) return resolve(cwd, command);
  return command;
}

/** Runs a child process with a hard deadline (process-group SIGKILL and reaping) and secret-safe errors. */
function runBoundedProcess(options: {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}): Promise<HelperRunResult> {
  const { program, args, cwd, env, timeoutMs } = options;
  if (hasNul(program) || args.some(hasNul) || (cwd !== undefined && hasNul(cwd))) {
    return Promise.resolve({ ok: false, reason: "has an invalid argument" });
  }
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (hasNul(k) || hasNul(v)) return Promise.resolve({ ok: false, reason: "has an invalid environment value" });
    cleanEnv[k] = v;
  }
  if (cwd !== undefined && !existsSync(cwd)) {
    return Promise.resolve({ ok: false, reason: "could not be started (working directory does not exist)" });
  }

  return new Promise((resolveResult) => {
    let child;
    try {
      child = spawn(program, [...args], {
        ...(cwd === undefined ? {} : { cwd }),
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      resolveResult({ ok: false, reason: `could not be started (${code ?? "invalid spawn input"})` });
      return;
    }

    let settled = false;
    let timedOut = false;
    let exited = false;
    let stdoutDone = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];

    const finish = (result: HelperRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      resolveResult(result);
    };

    const killProcessGroup = (): void => {
      const pid = child.pid;
      if (pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process group already exited.
          }
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    };

    const destroyStdio = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const settleAfterExit = (): void => {
      if (timedOut) {
        finish({ ok: false, reason: `timed out after ${timeoutMs} ms` });
      } else if (exitSignal !== null) {
        finish({ ok: false, reason: `was terminated by signal ${exitSignal}` });
      } else if (exitCode !== 0) {
        finish({ ok: false, reason: `failed with exit code ${exitCode ?? "unknown"}` });
      } else {
        const value = Buffer.concat(chunks).toString("utf8").trim();
        finish(value === "" ? { ok: false, reason: "returned no key" } : { ok: true, value });
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup();
      destroyStdio();
      if (exited) finish({ ok: false, reason: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);

    const onStdoutDone = (): void => {
      if (stdoutDone) return;
      stdoutDone = true;
      if (exited) settleAfterExit();
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (!timedOut) chunks.push(chunk);
    });
    child.stdout?.on("end", onStdoutDone);
    child.stdout?.on("close", onStdoutDone);
    // Drain stderr without retaining it so the helper cannot block on a full pipe and stderr is never leaked.
    child.stderr?.resume();

    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish({ ok: false, reason: `could not be started (${code ?? "spawn error"})` });
    });
    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (timedOut) {
        finish({ ok: false, reason: `timed out after ${timeoutMs} ms` });
        return;
      }
      // The helper itself has ended: terminate any background children it left behind,
      // then take whatever stdout was printed once the pipe drains (bounded by a short grace window).
      killProcessGroup();
      if (stdoutDone) {
        settleAfterExit();
      } else {
        drainTimer = setTimeout(() => {
          destroyStdio();
          settleAfterExit();
        }, 50);
      }
    });
  });
}

/** Runs Codex's `[model_providers.<id>.auth]` helper directly (never via shell) with a hard deadline. */
export function runCodexAuthHelper(spec: CodexAuthRunSpec): Promise<HelperRunResult> {
  if (hasNul(spec.command) || hasNul(spec.cwd)) return Promise.resolve({ ok: false, reason: "has an invalid argument" });
  const program = resolveCodexAuthProgram(spec.command, spec.cwd);
  return runBoundedProcess({ program, args: spec.args, cwd: spec.cwd, env: spec.env, timeoutMs: spec.timeoutMs });
}

/** Runs Claude Code's `apiKeyHelper` via `/bin/sh -c` with a hard deadline. */
export function runClaudeApiKeyHelper(spec: ClaudeHelperRunSpec): Promise<HelperRunResult> {
  return runBoundedProcess({ program: "/bin/sh", args: ["-c", spec.command], env: spec.env, timeoutMs: spec.timeoutMs });
}

const hasAuthHeaderMap = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).some((k) => {
    const lower = k.trim().toLowerCase();
    return lower === "authorization" || lower === "x-api-key";
  });

const hasAuthCustomHeaders = (raw: string | undefined): boolean =>
  raw !== undefined &&
  raw.split(/\r?\n/u).some((line) => {
    const idx = line.indexOf(":");
    if (idx <= 0) return false;
    const name = line.slice(0, idx).trim().toLowerCase();
    return name === "authorization" || name === "x-api-key";
  });

type AgentKeyOutcome =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "optional-unset" }
  | { readonly kind: "issue"; readonly issue: KeyDiscoveryIssue };

const makeIssue = (instance: DiscoveredInstance, kind: KeyDiscoveryIssue["kind"], message: string): AgentKeyOutcome => ({
  kind: "issue",
  issue: { instanceId: instance.id, instanceName: instance.name, agent: instance.agent, kind, message },
});

const instanceTag = (instance: DiscoveredInstance, label: string): string =>
  instance.name === instance.id && (instance.id === "codex" || instance.id === "claudeAgent" || instance.id === "antigravity")
    ? label
    : `${label} (${instance.name})`;

const codexLaunchArgsTouchConfig = (raw: string | undefined): boolean =>
  raw !== undefined &&
  splitLaunchArgs(raw).some(
    (tok) =>
      tok === "-c" ||
      tok.startsWith("-c=") ||
      /^-c[^-].*=/u.test(tok) ||
      tok === "--config" ||
      tok.startsWith("--config=") ||
      tok === "-p" ||
      tok.startsWith("-p=") ||
      /^-p[^-]/u.test(tok) ||
      tok === "--profile" ||
      tok.startsWith("--profile="),
  );

async function claudeKeyOf(
  instance: DiscoveredInstance,
  etcDir: string,
  runClaudeHelper: typeof runClaudeApiKeyHelper,
): Promise<AgentKeyOutcome> {
  const tag = instanceTag(instance, "Claude Code");
  if (instance.launchArgs !== undefined) {
    const tokens = splitLaunchArgs(instance.launchArgs);
    if (
      tokens.some(
        (tok) =>
          tok === "--settings" ||
          tok.startsWith("--settings=") ||
          tok === "--setting-sources" ||
          tok.startsWith("--setting-sources="),
      )
    ) {
      return makeIssue(instance, "ambiguous", `${tag}: launch arguments pass --settings or --setting-sources, so setup will not guess its key.`);
    }
  }

  const localFile = join(instance.homeDir, "settings.local.json");
  if (existsSync(localFile)) {
    const errors: ParseError[] = [];
    let parsed: unknown;
    try {
      parsed = parseJsonc(readFileSync(localFile, "utf8"), errors, { allowTrailingComma: true });
    } catch {
      return makeIssue(instance, "invalid-file", `${tag}: ${localFile} could not be read.`);
    }
    if (errors.length > 0 || !isRecord(parsed)) {
      return makeIssue(instance, "invalid-file", `${tag}: ${localFile} could not be parsed as JSON.`);
    }
    const envObj = isRecord(parsed["env"]) ? parsed["env"] : {};
    const touches =
      typeof parsed["apiKeyHelper"] === "string" ||
      ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS"].some((k) => typeof envObj[k] === "string");
    if (touches) {
      return makeIssue(instance, "ambiguous", `${tag}: ${localFile} overrides Claude Code gateway or key settings, so setup will not guess its key.`);
    }
  }

  interface ClaudeSource {
    readonly label: string;
    readonly env: Record<string, string | undefined>;
    readonly apiKeyHelper?: string;
  }

  const sources: ClaudeSource[] = [{ label: "its environment", env: instance.environment }];
  const settingsFiles = [join(instance.homeDir, "settings.json"), join(etcDir, "claude-code", "managed-settings.json")];
  const managedDir = join(etcDir, "claude-code", "managed-settings.d");
  if (existsSync(managedDir)) {
    for (const file of readdirSync(managedDir).filter((name) => name.endsWith(".json")).sort()) settingsFiles.push(join(managedDir, file));
  }

  for (const file of settingsFiles) {
    if (!existsSync(file)) continue;
    const errors: ParseError[] = [];
    let parsed: unknown;
    try {
      parsed = parseJsonc(readFileSync(file, "utf8"), errors, { allowTrailingComma: true });
    } catch {
      return makeIssue(instance, "invalid-file", `${tag}: ${file} could not be read.`);
    }
    if (errors.length > 0 || !isRecord(parsed)) {
      return makeIssue(instance, "invalid-file", `${tag}: ${file} could not be parsed as JSON.`);
    }
    const env: Record<string, string> = {};
    if (isRecord(parsed["env"])) {
      for (const [k, v] of Object.entries(parsed["env"])) {
        if (typeof v === "string") env[k] = v;
      }
    }
    const apiKeyHelper = typeof parsed["apiKeyHelper"] === "string" && parsed["apiKeyHelper"].trim() !== "" ? parsed["apiKeyHelper"].trim() : undefined;
    sources.push({ label: file, env, ...(apiKeyHelper === undefined ? {} : { apiKeyHelper }) });
  }

  const baseUrls: { readonly value: string; readonly source: string }[] = [];
  const keyCandidates: { readonly kind: "token" | "api-key" | "helper"; readonly value: string; readonly source: string }[] = [];
  const mergedEnv: Record<string, string | undefined> = {};

  for (const src of sources) {
    for (const [k, v] of Object.entries(src.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
    if (hasAuthCustomHeaders(src.env["ANTHROPIC_CUSTOM_HEADERS"])) {
      return makeIssue(instance, "ambiguous", `${tag}: ${src.label} sets custom auth headers in ANTHROPIC_CUSTOM_HEADERS, so setup will not guess its key.`);
    }
    const base = src.env["ANTHROPIC_BASE_URL"]?.trim();
    if (base) baseUrls.push({ value: base, source: src.label });
    const token = src.env["ANTHROPIC_AUTH_TOKEN"]?.trim();
    if (token) keyCandidates.push({ kind: "token", value: token, source: src.label });
    const apiKey = src.env["ANTHROPIC_API_KEY"]?.trim();
    if (apiKey) keyCandidates.push({ kind: "api-key", value: apiKey, source: src.label });
    if (src.apiKeyHelper !== undefined) keyCandidates.push({ kind: "helper", value: src.apiKeyHelper, source: src.label });
  }

  const distinctUrls = [...new Set(baseUrls.map((u) => u.value))];
  if (distinctUrls.length > 1) {
    const where = [...new Set(baseUrls.map((u) => u.source))].join(" and ");
    return makeIssue(instance, "ambiguous", `${tag}: ${where} set different ANTHROPIC_BASE_URL values, so setup will not guess.`);
  }
  const activeUrl = baseUrls[0];
  if (!activeUrl || isOfficialHost(activeUrl.value, ["anthropic.com", "claude.ai"])) {
    return makeIssue(
      instance,
      "no-gateway",
      `${tag}: found no gateway in its environment, ${join(instance.homeDir, "settings.json")}, or ${join(etcDir, "claude-code")}. Project-level settings (such as .claude/settings.local.json) are not read here.`,
    );
  }

  if (keyCandidates.length === 0) {
    return makeIssue(instance, "ambiguous", `${tag}: ${activeUrl.source} points ANTHROPIC_BASE_URL at a gateway, but no token, API key, or apiKeyHelper was found.`);
  }

  const distinctKeys = new Set(keyCandidates.map((c) => `${c.kind}:${c.value}`));
  if (distinctKeys.size > 1) {
    const where = [...new Set(keyCandidates.map((c) => c.source))].join(" and ");
    return makeIssue(instance, "ambiguous", `${tag}: ${where} configure more than one key source, so setup will not guess which key it uses.`);
  }

  const chosen = keyCandidates[0]!;
  if (chosen.kind !== "helper") return { kind: "key", key: chosen.value };
  const res = await runClaudeHelper({ command: chosen.value, env: mergedEnv, timeoutMs: DEFAULT_CLAUDE_HELPER_TIMEOUT_MS });
  if (res.ok) return { kind: "key", key: res.value };
  return makeIssue(instance, "helper-failed", `${tag}: apiKeyHelper in ${chosen.source} ${res.reason}.`);
}

async function codexKeyOf(
  instance: DiscoveredInstance,
  etcDir: string,
  home: string,
  runCodexHelper: typeof runCodexAuthHelper,
): Promise<AgentKeyOutcome> {
  const tag = instanceTag(instance, "Codex");
  if (instance.shadowHomeDir !== undefined) {
    return makeIssue(instance, "ambiguous", `${tag}: uses a shadow home, so setup will not guess which key it uses.`);
  }
  if (codexLaunchArgsTouchConfig(instance.environment["T3CODE_CODEX_LAUNCH_ARGS"])) {
    return makeIssue(instance, "ambiguous", `${tag}: T3CODE_CODEX_LAUNCH_ARGS overrides Codex provider or profile settings, so setup will not guess its key.`);
  }
  if (codexLaunchArgsTouchConfig(instance.launchArgs)) {
    return makeIssue(instance, "ambiguous", `${tag}: launch arguments override Codex provider or profile settings, so setup will not guess its key.`);
  }

  const configFiles = [join(etcDir, "codex", "config.toml"), join(instance.homeDir, "config.toml"), join(etcDir, "codex", "managed_config.toml")];
  const parsedFiles: { readonly file: string; readonly parsed: ReturnType<typeof parseCodexToml> }[] = [];

  for (const file of configFiles) {
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return makeIssue(instance, "invalid-file", `${tag}: ${file} could not be read.`);
    }
    try {
      parsedFiles.push({ file, parsed: parseCodexToml(text) });
    } catch (error) {
      const line = error instanceof TomlError ? ` (line ${error.line})` : "";
      return makeIssue(instance, "invalid-file", `${tag}: ${file} could not be parsed as TOML${line}.`);
    }
  }

  for (const { file, parsed } of parsedFiles) {
    if (parsed.profile !== undefined || parsed.hasProfileProviders) {
      return makeIssue(instance, "ambiguous", `${tag}: ${file} configures a Codex profile, so setup will not guess its key.`);
    }
  }

  const filesWithProviderSettings = parsedFiles.filter(
    ({ parsed }) => parsed.modelProvider !== undefined || parsed.openaiBaseUrl !== undefined || Object.keys(parsed.providers).length > 0,
  );
  if (filesWithProviderSettings.length > 1) {
    const names = filesWithProviderSettings.map(({ file }) => file).join(" and ");
    return makeIssue(instance, "ambiguous", `${tag}: ${names} both set provider configuration, so setup will not guess which layer wins.`);
  }

  if (filesWithProviderSettings.length === 1) {
    const { file, parsed } = filesWithProviderSettings[0]!;
    if (parsed.openaiBaseUrl !== undefined && !isOfficialHost(parsed.openaiBaseUrl, ["openai.com", "chatgpt.com"])) {
      return makeIssue(instance, "ambiguous", `${tag}: ${file} sets openai_base_url without a single custom model_provider, so setup will not guess its key.`);
    }
    if (parsed.modelProvider !== undefined && parsed.modelProvider !== "openai") {
      const provider = parsed.providers[parsed.modelProvider];
      if (!provider) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} selects a model_provider that is not defined in this file.`);
      }
      const baseUrl = typeof provider["base_url"] === "string" ? provider["base_url"].trim() : undefined;
      if (!baseUrl) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} defines the active provider without a base_url.`);
      }
      if (isOfficialHost(baseUrl, ["openai.com", "chatgpt.com"])) {
        return makeIssue(
          instance,
          "no-gateway",
          `${tag}: found no gateway in ${join(instance.homeDir, "config.toml")}, ${join(etcDir, "codex")}, or OPENAI_BASE_URL. Project-level settings (such as .codex/config.toml) are not read here.`,
        );
      }

      const hasEnvKey = typeof provider["env_key"] === "string" && provider["env_key"].trim() !== "";
      const hasBearer = typeof provider["experimental_bearer_token"] === "string" && provider["experimental_bearer_token"].trim() !== "";
      const hasAuth = provider["auth"] !== undefined;
      const hasHeaderAuth = hasAuthHeaderMap(provider["http_headers"]) || hasAuthHeaderMap(provider["env_http_headers"]);
      const hasOtherAuth = provider["requires_openai_auth"] === true || provider["gateway_oauth"] !== undefined || provider["aws"] !== undefined;
      const authCount = [hasEnvKey, hasBearer, hasAuth, hasHeaderAuth, hasOtherAuth].filter(Boolean).length;

      if (authCount > 1) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} configures more than one key source on the active provider, so setup will not guess.`);
      }
      if (hasHeaderAuth || hasOtherAuth) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} configures header or non-standard provider auth, so setup will not guess its key.`);
      }
      if (authCount === 0) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} points the active provider at a gateway with no key configured.`);
      }

      if (hasEnvKey) {
        const val = instance.environment[(provider["env_key"] as string).trim()]?.trim();
        if (val) return { kind: "key", key: val };
        return makeIssue(instance, "ambiguous", `${tag}: ${file} configures an env_key that is not set in Codex's environment.`);
      }
      if (hasBearer) return { kind: "key", key: (provider["experimental_bearer_token"] as string).trim() };

      const auth = provider["auth"];
      if (!isRecord(auth) || typeof auth["command"] !== "string" || auth["command"].trim() === "") {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} has an invalid provider auth configuration (command must be a non-empty string).`);
      }
      const rawArgs = auth["args"];
      if (rawArgs !== undefined && (!Array.isArray(rawArgs) || !rawArgs.every((a): a is string => typeof a === "string"))) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} has an invalid provider auth configuration (args must be an array of strings).`);
      }
      const rawCwd = auth["cwd"];
      if (rawCwd !== undefined && (typeof rawCwd !== "string" || rawCwd.trim() === "")) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} has an invalid provider auth configuration (cwd must be a non-empty string).`);
      }
      const rawTimeout = auth["timeout_ms"];
      if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout <= 0)) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} has an invalid provider auth configuration (timeout_ms must be a positive integer).`);
      }

      const configBaseDir = dirname(file);
      const cwd = rawCwd !== undefined ? resolve(configBaseDir, expandHome(rawCwd, home)) : configBaseDir;
      const timeoutMs = rawTimeout ?? DEFAULT_CODEX_AUTH_TIMEOUT_MS;
      const res = await runCodexHelper({ command: auth["command"].trim(), args: rawArgs ?? [], cwd, timeoutMs, env: instance.environment });
      if (res.ok) return { kind: "key", key: res.value };
      return makeIssue(instance, "helper-failed", `${tag}: auth helper in ${file} ${res.reason}.`);
    }

    // No custom model_provider selected: refuse to guess if the file customizes openai or defines a gateway provider.
    const openaiOverride = parsed.providers["openai"];
    if (openaiOverride !== undefined) {
      const baseUrl = typeof openaiOverride["base_url"] === "string" ? openaiOverride["base_url"].trim() : undefined;
      if (!isOfficialHost(baseUrl, ["openai.com", "chatgpt.com"])) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} customizes the built-in openai provider, so setup will not guess its key.`);
      }
    }
    for (const [id, entry] of Object.entries(parsed.providers)) {
      if (id === "openai") continue;
      const baseUrl = typeof entry["base_url"] === "string" ? entry["base_url"].trim() : undefined;
      if (!isOfficialHost(baseUrl, ["openai.com", "chatgpt.com"])) {
        return makeIssue(instance, "ambiguous", `${tag}: ${file} defines a gateway provider without selecting it via model_provider.`);
      }
    }
  }

  // Environment-only fallback: OPENAI_BASE_URL + OPENAI_API_KEY (unless auth.json also carries a different key).
  if (!isOfficialHost(instance.environment["OPENAI_BASE_URL"], ["openai.com", "chatgpt.com"])) {
    const envKey = instance.environment["OPENAI_API_KEY"]?.trim();
    const authJson = join(instance.homeDir, "auth.json");
    let authJsonKey: string | undefined;
    if (existsSync(authJson)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(authJson, "utf8"));
        if (!isRecord(parsed)) return makeIssue(instance, "invalid-file", `${tag}: ${authJson} could not be parsed as JSON.`);
        if (typeof parsed["OPENAI_API_KEY"] === "string" && parsed["OPENAI_API_KEY"].trim() !== "") authJsonKey = parsed["OPENAI_API_KEY"].trim();
      } catch {
        return makeIssue(instance, "invalid-file", `${tag}: ${authJson} could not be parsed as JSON.`);
      }
    }
    if (envKey && authJsonKey && envKey !== authJsonKey) {
      return makeIssue(instance, "ambiguous", `${tag}: both OPENAI_API_KEY and ${authJson} set different keys, so setup will not guess.`);
    }
    if (envKey) return { kind: "key", key: envKey };
    if (authJsonKey) return { kind: "key", key: authJsonKey };
    return makeIssue(instance, "ambiguous", `${tag}: OPENAI_BASE_URL points at a gateway, but OPENAI_API_KEY is not set.`);
  }

  return makeIssue(
    instance,
    "no-gateway",
    `${tag}: found no gateway in ${join(instance.homeDir, "config.toml")}, ${join(etcDir, "codex")}, or OPENAI_BASE_URL. Project-level settings (such as .codex/config.toml) are not read here.`,
  );
}

function antigravityKeyOf(instance: DiscoveredInstance): AgentKeyOutcome {
  const tag = instanceTag(instance, "Antigravity");
  const upper = instance.environment["HTTPS_PROXY"]?.trim();
  const lower = instance.environment["https_proxy"]?.trim();
  if (upper && lower && upper !== lower) {
    return makeIssue(instance, "ambiguous", `${tag}: both HTTPS_PROXY and https_proxy are set to different values, so setup will not guess.`);
  }
  const proxy = upper || lower;
  if (!proxy) return { kind: "optional-unset" };
  try {
    const parsed = new URL(proxy);
    if (parsed.password !== "") return { kind: "key", key: decodeURIComponent(parsed.password) };
  } catch {
    // Fall through to secret-safe diagnostic without printing the URL.
  }
  return makeIssue(instance, "ambiguous", `${tag}: proxy environment variable does not contain a valid URL with a client key password.`);
}

/** Discovers SHA-256 digests of the Xolotl client keys for the workspace's installed coding agents. Never returns raw keys. */
export async function discoverClientKeys(options: {
  readonly instances: readonly DiscoveredInstance[];
  readonly etcDir?: string;
  readonly home?: string;
  readonly runCodexHelper?: typeof runCodexAuthHelper;
  readonly runClaudeHelper?: typeof runClaudeApiKeyHelper;
}): Promise<KeyDiscoveryResult> {
  const {
    instances,
    etcDir = "/etc",
    home = homedir(),
    runCodexHelper = runCodexAuthHelper,
    runClaudeHelper = runClaudeApiKeyHelper,
  } = options;
  const agentsByDigest = new Map<string, Set<CodingAgent>>();
  const byInstance: Record<string, string> = {};
  const issues: KeyDiscoveryIssue[] = [];

  for (const instance of instances) {
    if (!instance.installed) continue;
    const effectiveHome = instance.home ?? home;
    let outcome: AgentKeyOutcome;
    if (instance.agent === "claude-code") outcome = await claudeKeyOf(instance, etcDir, runClaudeHelper);
    else if (instance.agent === "codex") outcome = await codexKeyOf(instance, etcDir, effectiveHome, runCodexHelper);
    else outcome = antigravityKeyOf(instance);

    if (outcome.kind === "key") {
      const digest = sha256(outcome.key);
      byInstance[instance.id] = digest;
      const set = agentsByDigest.get(digest) ?? new Set<CodingAgent>();
      set.add(instance.agent);
      agentsByDigest.set(digest, set);
    } else if (outcome.kind === "issue") {
      issues.push(outcome.issue);
    }
  }

  const keys: ClientKeyGroup[] = [...agentsByDigest.entries()].map(([digest, agents]) => ({
    sha256: digest,
    "coding-agents": [...agents],
  }));
  return { keys, byInstance, issues };
}

const isLoopbackHost = (host: string): boolean => {
  const clean = host.replace(/^\[|\]$/gu, "").toLowerCase();
  return clean === "localhost" || clean === "::1" || clean.startsWith("127.");
};

const isWildcardHost = (host: string): boolean => {
  const clean = host.replace(/^\[|\]$/gu, "");
  return clean === "0.0.0.0" || clean === "::" || clean === "";
};

/** Builds ordered candidate URLs at which Broam can reach this machine's T3 Code server. */
export function candidateAddresses(options: {
  readonly host: string | undefined;
  readonly port: number;
  readonly origin: string;
  readonly broamUrl: string;
  readonly explicitUrl?: string;
  readonly hostName?: string;
  readonly interfaces?: ReturnType<typeof networkInterfaces>;
}): string[] {
  if (options.explicitUrl !== undefined) return [options.explicitUrl.replace(/\/+$/u, "")];
  const candidates: string[] = [];
  const add = (url: string): void => {
    const clean = url.replace(/\/+$/u, "");
    if (!candidates.includes(clean)) candidates.push(clean);
  };
  const { host, port, origin, broamUrl, hostName = hostname(), interfaces = networkInterfaces() } = options;
  if (host !== undefined && !isWildcardHost(host) && !isLoopbackHost(host)) {
    const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    add(`http://${formatted}:${port}`);
  }
  if (hostName !== "" && !isLoopbackHost(hostName)) add(`http://${hostName}:${port}`);
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.internal) continue;
      if (info.family === "IPv4") add(`http://${info.address}:${port}`);
      else if (info.family === "IPv6" && !info.address.toLowerCase().startsWith("fe80:")) add(`http://[${info.address}]:${port}`);
    }
  }
  let broamIsLoopback = false;
  try {
    broamIsLoopback = isLoopbackHost(new URL(broamUrl).hostname);
  } catch {
    broamIsLoopback = false;
  }
  if (broamIsLoopback || candidates.length === 0) add(origin);
  return candidates;
}

/** Resolves XDG directories for hook config (`hook.yml`) and user data (`broam-hook-<digest>.mjs`, `setup-token.sha256`). */
export function broamUserPaths(home: string, env: Readonly<Record<string, string | undefined>>): {
  readonly configDir: string;
  readonly configFile: string;
  readonly dataDir: string;
  readonly tokenDigestFile: string;
} {
  const xdg = (name: string, fallback: string): string => {
    const value = env[name];
    return value !== undefined && isAbsolute(value) ? value : join(home, fallback);
  };
  const configDir = join(xdg("XDG_CONFIG_HOME", ".config"), "broam");
  const dataDir = join(xdg("XDG_DATA_HOME", ".local/share"), "broam");
  return {
    configDir,
    configFile: join(configDir, "hook.yml"),
    dataDir,
    tokenDigestFile: join(dataDir, "setup-token.sha256"),
  };
}
