import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import type { CodingAgent } from "../interface/http-api.generated.ts";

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
}

export interface ClientKeyGroup {
  readonly sha256: string;
  readonly "coding-agents": readonly CodingAgent[];
}

export interface KeyDiscoveryResult {
  readonly keys: readonly ClientKeyGroup[];
  /** Coding agents that are installed in T3 Code and do not go through Xolotl. */
  readonly withoutXolotl: readonly CodingAgent[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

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
    readonly explicit: boolean;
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
        explicit: true,
      });
    }
  }

  // Legacy `providers` map, matching T3 Code's serverSettings.ts migration rules.
  if (isRecord(settings["providers"])) {
    for (const [driver, blob] of Object.entries(settings["providers"])) {
      if (!(driver in DRIVER_TO_AGENT) || !isRecord(blob) || byId.has(driver)) continue;
      const explicitEnabled = typeof blob["enabled"] === "boolean" ? blob["enabled"] : undefined;
      byId.set(driver, { id: driver, driver, displayName: undefined, enabled: explicitEnabled, environment: undefined, config: blob, explicit: true });
    }
  }

  // Default instances that T3 Code enables even when settings.json omits them.
  for (const driver of ["claudeAgent", "codex", "antigravity"] as const) {
    if (!byId.has(driver)) {
      const hasAntigravityProfile = driver === "antigravity" && existsSync(antigravityProfileDir(stateDir, driver));
      byId.set(driver, {
        id: driver,
        driver,
        displayName: undefined,
        enabled: driver === "antigravity" ? (hasAntigravityProfile ? true : false) : true,
        environment: undefined,
        config: {},
        explicit: false,
      });
    }
  }

  const extraDirs = [join(stateDir, "bin"), join(home, ".local/bin")];
  const instances: DiscoveredInstance[] = [];
  for (const entry of byId.values()) {
    const agent = DRIVER_TO_AGENT[entry.driver]!;
    const defaultEnabled = entry.driver !== "antigravity";
    const isEnabled = entry.enabled ?? defaultEnabled;
    if (!isEnabled) continue;

    const mergedEnv = instanceEnv(env, entry.environment);
    const configuredBin = typeof entry.config["binaryPath"] === "string" && entry.config["binaryPath"].trim() !== "" ? expandHome(entry.config["binaryPath"].trim(), home) : undefined;
    const binaries = configuredBin !== undefined ? [configuredBin] : DEFAULT_BINARIES[agent];
    const binFound = binaries.some((cmd) => hasCommand(cmd, mergedEnv, extraDirs));

    let homeDir: string;
    let hasCustomHome = false;
    if (agent === "antigravity") {
      homeDir = antigravityProfileDir(stateDir, entry.id);
      hasCustomHome = entry.id !== "antigravity";
    } else if (agent === "claude-code") {
      const defaultHome = join(home, ".claude");
      const rawHome = typeof entry.config["homePath"] === "string" && entry.config["homePath"].trim() !== "" ? entry.config["homePath"].trim() : mergedEnv["CLAUDE_CONFIG_DIR"]?.trim() || "";
      homeDir = rawHome !== "" ? resolve(expandHome(rawHome, home)) : defaultHome;
      hasCustomHome = homeDir !== resolve(defaultHome);
    } else {
      const defaultHome = join(home, ".codex");
      const rawHome = typeof entry.config["homePath"] === "string" && entry.config["homePath"].trim() !== "" ? entry.config["homePath"].trim() : mergedEnv["CODEX_HOME"]?.trim() || "";
      homeDir = rawHome !== "" ? resolve(expandHome(rawHome, home)) : defaultHome;
      hasCustomHome = homeDir !== resolve(defaultHome);
    }

    const installed = binFound || (agent === "antigravity" && existsSync(homeDir));
    instances.push({
      id: entry.id,
      name: entry.displayName ?? entry.id,
      agent,
      installed,
      homeDir,
      hasCustomHome,
      environment: mergedEnv,
    });
  }
  return instances;
}

/** Minimal TOML reader for Codex's `config.toml` (`model_provider` and `[model_providers.<name>]` / `.auth`). */
export function parseCodexToml(text: string): {
  readonly modelProvider?: string;
  readonly providers: Record<string, { baseUrl?: string; envKey?: string; bearerToken?: string; authCommand?: string }>;
} {
  let modelProvider: string | undefined;
  const providers: Record<string, { baseUrl?: string; envKey?: string; bearerToken?: string; authCommand?: string }> = {};
  let section = "";

  const unquote = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
    return trimmed;
  };

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#(?=(?:[^"']*["'][^"']*["'])*[^"']*$).*$/u, "").trim();
    if (line === "") continue;
    const header = /^\[([^\]]+)\]$/u.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u.exec(line);
    if (!pair) continue;
    const key = pair[1]!;
    const value = unquote(pair[2]!);
    if (section === "" && key === "model_provider") modelProvider = value;
    const providerMatch = /^model_providers\.([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)+")(?:\.(auth))?$/u.exec(section);
    if (!providerMatch) continue;
    const name = unquote(providerMatch[1]!);
    const sub = providerMatch[2];
    const target = (providers[name] ??= {});
    if (sub === undefined) {
      if (key === "base_url") target.baseUrl = value;
      else if (key === "env_key") target.envKey = value;
      else if (key === "experimental_bearer_token") target.bearerToken = value;
    } else if (sub === "auth" && key === "command") {
      const trimmed = pair[2]!.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
          const items = JSON.parse(trimmed) as unknown;
          if (Array.isArray(items) && items.every((item) => typeof item === "string")) target.authCommand = items.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
        } catch {
          target.authCommand = value;
        }
      } else {
        target.authCommand = value;
      }
    }
  }
  return { ...(modelProvider === undefined ? {} : { modelProvider }), providers };
}

function readJsonEnvAndHelper(filePath: string): { readonly env: Record<string, string>; readonly apiKeyHelper?: string } {
  if (!existsSync(filePath)) return { env: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed)) return { env: {} };
    const env: Record<string, string> = {};
    if (isRecord(parsed["env"])) {
      for (const [k, v] of Object.entries(parsed["env"])) {
        if (typeof v === "string") env[k] = v;
      }
    }
    const apiKeyHelper = typeof parsed["apiKeyHelper"] === "string" && parsed["apiKeyHelper"].trim() !== "" ? parsed["apiKeyHelper"].trim() : undefined;
    return { env, ...(apiKeyHelper === undefined ? {} : { apiKeyHelper }) };
  } catch {
    return { env: {} };
  }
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

function runKeyHelper(command: string, env: Readonly<Record<string, string | undefined>>): string | null {
  try {
    const out = execFileSync("/bin/sh", ["-c", command], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

function claudeKeyOf(instance: DiscoveredInstance, etcDir: string, runHelper: typeof runKeyHelper): string | null {
  const mergedEnv: Record<string, string | undefined> = {};
  let helper: string | undefined;
  const apply = (filePath: string): void => {
    const read = readJsonEnvAndHelper(filePath);
    Object.assign(mergedEnv, read.env);
    if (read.apiKeyHelper !== undefined) helper = read.apiKeyHelper;
  };
  apply(join(instance.homeDir, "settings.json"));
  apply(join(etcDir, "claude-code", "managed-settings.json"));
  const managedDir = join(etcDir, "claude-code", "managed-settings.d");
  if (existsSync(managedDir)) {
    for (const file of readdirSync(managedDir).filter((name) => name.endsWith(".json")).sort()) apply(join(managedDir, file));
  }
  for (const [k, v] of Object.entries(instance.environment)) {
    if (v !== undefined) mergedEnv[k] = v;
  }
  if (isOfficialHost(mergedEnv["ANTHROPIC_BASE_URL"], ["anthropic.com", "claude.ai"])) return null;
  const direct = mergedEnv["ANTHROPIC_AUTH_TOKEN"]?.trim() || mergedEnv["ANTHROPIC_API_KEY"]?.trim();
  if (direct) return direct;
  if (helper !== undefined) return runHelper(helper, mergedEnv);
  return null;
}

function codexKeyOf(instance: DiscoveredInstance, etcDir: string, runHelper: typeof runKeyHelper): string | null {
  let modelProvider: string | undefined;
  const providers: Record<string, { baseUrl?: string; envKey?: string; bearerToken?: string; authCommand?: string }> = {};
  for (const file of [join(etcDir, "codex", "config.toml"), join(instance.homeDir, "config.toml")]) {
    if (!existsSync(file)) continue;
    const parsed = parseCodexToml(readFileSync(file, "utf8"));
    if (parsed.modelProvider !== undefined) modelProvider = parsed.modelProvider;
    for (const [name, entry] of Object.entries(parsed.providers)) {
      providers[name] = { ...providers[name], ...entry };
    }
  }
  if (modelProvider !== undefined && providers[modelProvider] !== undefined) {
    const provider = providers[modelProvider]!;
    if (!isOfficialHost(provider.baseUrl, ["openai.com", "chatgpt.com"])) {
      if (provider.envKey !== undefined) {
        const val = instance.environment[provider.envKey]?.trim();
        if (val) return val;
      }
      if (provider.bearerToken?.trim()) return provider.bearerToken.trim();
      if (provider.authCommand !== undefined) return runHelper(provider.authCommand, instance.environment);
    }
    return null;
  }
  if (!isOfficialHost(instance.environment["OPENAI_BASE_URL"], ["openai.com", "chatgpt.com"])) {
    const val = instance.environment["OPENAI_API_KEY"]?.trim();
    if (val) return val;
  }
  return null;
}

function antigravityKeyOf(instance: DiscoveredInstance): string | null {
  const proxy = instance.environment["HTTPS_PROXY"]?.trim() || instance.environment["https_proxy"]?.trim();
  if (!proxy) return null;
  try {
    const parsed = new URL(proxy);
    if (parsed.password === "") return null;
    return decodeURIComponent(parsed.password);
  } catch {
    return null;
  }
}

/** Discovers the SHA-256 digests of the Xolotl client keys used by the workspace's installed coding agents. Never returns raw keys. */
export function discoverClientKeys(options: {
  readonly instances: readonly DiscoveredInstance[];
  readonly etcDir?: string;
  readonly runHelper?: typeof runKeyHelper;
}): KeyDiscoveryResult {
  const { instances, etcDir = "/etc", runHelper = runKeyHelper } = options;
  const agentsByDigest = new Map<string, Set<CodingAgent>>();
  const withoutXolotl = new Set<CodingAgent>();

  for (const instance of instances) {
    if (!instance.installed) continue;
    let rawKey: string | null = null;
    if (instance.agent === "claude-code") rawKey = claudeKeyOf(instance, etcDir, runHelper);
    else if (instance.agent === "codex") rawKey = codexKeyOf(instance, etcDir, runHelper);
    else rawKey = antigravityKeyOf(instance);

    if (rawKey !== null) {
      const digest = sha256(rawKey);
      const set = agentsByDigest.get(digest) ?? new Set<CodingAgent>();
      set.add(instance.agent);
      agentsByDigest.set(digest, set);
    } else if (instance.agent !== "antigravity") {
      withoutXolotl.add(instance.agent);
    }
  }

  const keys: ClientKeyGroup[] = [...agentsByDigest.entries()].map(([digest, agents]) => ({
    sha256: digest,
    "coding-agents": [...agents],
  }));
  return { keys, withoutXolotl: [...withoutXolotl] };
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

/** Resolves XDG directories for hook config, state (token), and data (hook script). */
export function broamUserPaths(home: string, env: Readonly<Record<string, string | undefined>>): {
  readonly configDir: string;
  readonly configFile: string;
  readonly stateDir: string;
  readonly tokenFile: string;
  readonly dataDir: string;
  readonly hookScript: string;
} {
  const xdg = (name: string, fallback: string): string => {
    const value = env[name];
    return value !== undefined && isAbsolute(value) ? value : join(home, fallback);
  };
  const configDir = join(xdg("XDG_CONFIG_HOME", ".config"), "broam");
  const stateDir = join(xdg("XDG_STATE_HOME", ".local/state"), "broam");
  const dataDir = join(xdg("XDG_DATA_HOME", ".local/share"), "broam");
  return {
    configDir,
    configFile: join(configDir, "hook.yml"),
    stateDir,
    tokenFile: join(stateDir, "workspace-token"),
    dataDir,
    hookScript: join(dataDir, "broam-hook.mjs"),
  };
}
