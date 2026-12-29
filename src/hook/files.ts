import { basename } from "node:path";

import type { CodingAgent } from "../interface/http-api.generated.ts";

/** One file edit computed in memory. `content === null` means remove the file. */
export interface FileChange {
  readonly changed: boolean;
  readonly content: string | null;
}

const KNOWN_AGENTS: ReadonlySet<string> = new Set(["claude-code", "codex", "antigravity"]);
const MOMENTS: ReadonlySet<string> = new Set(["begin", "end"]);
const HOOK_TIMEOUT_SECONDS = 10;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Quotes one shell word only when needed, keeping plain paths readable. */
export function shellQuote(word: string): string {
  if (word !== "" && /^[A-Za-z0-9_./:@%+=,-]+$/u.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Joins command parts into one POSIX shell command line. */
export const shellCommand = (parts: readonly string[]): string => parts.map(shellQuote).join(" ");

/** Splits a POSIX-style shell command line into words so Broam's own hook commands can be recognized reliably. */
export function splitShellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasWord = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
    } else if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) current += command[++i]!;
      else current += ch;
    } else if (ch === "\\") {
      hasWord = true;
      if (i + 1 < command.length) current += command[++i]!;
    } else if (ch === "'") {
      inSingle = true;
      hasWord = true;
    } else if (ch === '"') {
      inDouble = true;
      hasWord = true;
    } else if (/\s/u.test(ch)) {
      if (hasWord) {
        words.push(current);
        current = "";
        hasWord = false;
      }
    } else {
      current += ch;
      hasWord = true;
    }
  }
  if (hasWord) words.push(current);
  return words;
}

const isHookBinary = (word: string): boolean => {
  const name = basename(word);
  return name === "broam-hook" || name === "broam-hook.mjs";
};

const isNodeBinary = (word: string): boolean => {
  const name = basename(word);
  return name === "node" || name === "node.exe";
};

/** Whether a hook command runs Broam's hook, optionally restricted to one coding agent and moment. */
export function isBroamHookCommand(command: string, expected?: { readonly moment?: "begin" | "end"; readonly agent?: CodingAgent }): boolean {
  const words = splitShellWords(command.trim());
  let offset = 0;
  if (words.length >= 4 && isNodeBinary(words[0]!) && isHookBinary(words[1]!)) offset = 2;
  else if (words.length >= 3 && isHookBinary(words[0]!)) offset = 1;
  else return false;
  const moment = words[offset];
  const agent = words[offset + 1];
  if (moment === undefined || agent === undefined || !MOMENTS.has(moment) || !KNOWN_AGENTS.has(agent)) return false;
  if (expected?.moment !== undefined && moment !== expected.moment) return false;
  if (expected?.agent !== undefined && agent !== expected.agent) return false;
  return true;
}

function parseJsonObject(text: string | null, fileLabel: string): Record<string, unknown> {
  if (text === null || text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${fileLabel} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${fileLabel} must hold a JSON object.`);
  return parsed;
}

const commandOf = (entry: unknown): string | null => (isRecord(entry) && typeof entry["command"] === "string" ? entry["command"] : null);

/** Checks whether a Claude Code / Codex hooks JSON file already has Broam's UserPromptSubmit and Stop hooks. */
export function hasBroamPromptAndStopHooks(text: string, agent: "claude-code" | "codex"): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed["hooks"])) return false;
  const hooks = parsed["hooks"];
  const hasEvent = (event: string, moment: "begin" | "end"): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    return groups.some((group) => {
      if (!isRecord(group) || !Array.isArray(group["hooks"])) return false;
      return group["hooks"].some((entry) => {
        const cmd = commandOf(entry);
        return cmd !== null && isBroamHookCommand(cmd, { moment, agent });
      });
    });
  };
  return hasEvent("UserPromptSubmit", "begin") && hasEvent("Stop", "end");
}

/** Checks whether `/etc/codex/config.toml` already configures a Broam hook (outside comments). */
export function hasBroamCodexTomlHook(toml: string): boolean {
  for (const rawLine of toml.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "");
    if (/\bbroam-hook(?:\.mjs)?\b/u.test(line)) return true;
  }
  return false;
}

/** Checks whether an Antigravity `hooks.json` already has an enabled group with Broam's PreInvocation and PostInvocation hooks. */
export function hasBroamAntigravityHook(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  return Object.values(parsed).some((group) => {
    if (!isRecord(group) || group["enabled"] === false) return false;
    const pre = Array.isArray(group["PreInvocation"]) && group["PreInvocation"].some((e) => {
      const cmd = commandOf(e);
      return cmd !== null && isBroamHookCommand(cmd, { moment: "begin", agent: "antigravity" });
    });
    const post = Array.isArray(group["PostInvocation"]) && group["PostInvocation"].some((e) => {
      const cmd = commandOf(e);
      return cmd !== null && isBroamHookCommand(cmd, { moment: "end", agent: "antigravity" });
    });
    return pre && post;
  });
}

function exactPromptStopPresent(root: Record<string, unknown>, agent: "claude-code" | "codex", beginCommand: string, endCommand: string): boolean {
  if (!isRecord(root["hooks"])) return false;
  const hooks = root["hooks"];
  const check = (event: string, moment: "begin" | "end", expectedCommand: string): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    let exactCount = 0;
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
      for (const entry of group["hooks"]) {
        const cmd = commandOf(entry);
        if (cmd === null || !isBroamHookCommand(cmd, { agent })) continue;
        if (cmd === expectedCommand && isBroamHookCommand(cmd, { moment, agent }) && entry["type"] === "command") exactCount++;
        else return false;
      }
    }
    return exactCount === 1;
  };
  return check("UserPromptSubmit", "begin", beginCommand) && check("Stop", "end", endCommand);
}

/**
 * Adds or updates Broam's UserPromptSubmit and Stop hooks in a Claude Code settings.json,
 * Claude Code managed-settings.d/broam.json, or Codex hooks.json. Preserves all other settings
 * and hooks. Returns `changed: false` with the original text when Broam's exact hooks are already there.
 */
export function mergePromptAndStopHooks(existingText: string | null, agent: "claude-code" | "codex", beginCommand: string, endCommand: string, fileLabel: string): FileChange {
  const root = parseJsonObject(existingText, fileLabel);
  if (existingText !== null && exactPromptStopPresent(root, agent, beginCommand, endCommand)) {
    return { changed: false, content: existingText };
  }
  const hooks = isRecord(root["hooks"]) ? { ...root["hooks"] } : {};
  const upsert = (event: "UserPromptSubmit" | "Stop", command: string): void => {
    const existing = Array.isArray(hooks[event]) ? hooks[event] : [];
    const cleaned: unknown[] = [];
    for (const group of existing) {
      if (!isRecord(group) || !Array.isArray(group["hooks"])) {
        cleaned.push(group);
        continue;
      }
      const hadBroam = group["hooks"].some((entry) => {
        const cmd = commandOf(entry);
        return cmd !== null && isBroamHookCommand(cmd, { agent });
      });
      if (!hadBroam) {
        cleaned.push(group);
        continue;
      }
      const kept = group["hooks"].filter((entry) => {
        const cmd = commandOf(entry);
        return cmd === null || !isBroamHookCommand(cmd, { agent });
      });
      if (kept.length > 0) cleaned.push({ ...group, hooks: kept });
    }
    cleaned.push({ hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] });
    hooks[event] = cleaned;
  };
  upsert("UserPromptSubmit", beginCommand);
  upsert("Stop", endCommand);
  return { changed: true, content: `${JSON.stringify({ ...root, hooks }, null, 2)}\n` };
}

/**
 * Removes only Broam's hook entries from a Claude Code or Codex JSON file.
 * Returns `changed: false` with the original bytes when nothing of Broam was present.
 * Returns `content: null` when removing Broam leaves an empty JSON object.
 */
export function removePromptAndStopHooks(existingText: string, agent: "claude-code" | "codex", fileLabel: string): FileChange {
  const root = parseJsonObject(existingText, fileLabel);
  if (!isRecord(root["hooks"])) return { changed: false, content: existingText };
  const hooks = { ...root["hooks"] };
  let removedAny = false;
  for (const event of ["UserPromptSubmit", "Stop"] as const) {
    const existing = hooks[event];
    if (!Array.isArray(existing)) continue;
    let eventChanged = false;
    const nextGroups: unknown[] = [];
    for (const group of existing) {
      if (!isRecord(group) || !Array.isArray(group["hooks"])) {
        nextGroups.push(group);
        continue;
      }
      const hadBroam = group["hooks"].some((entry) => {
        const cmd = commandOf(entry);
        return cmd !== null && isBroamHookCommand(cmd, { agent });
      });
      if (!hadBroam) {
        nextGroups.push(group);
        continue;
      }
      eventChanged = true;
      removedAny = true;
      const kept = group["hooks"].filter((entry) => {
        const cmd = commandOf(entry);
        return cmd === null || !isBroamHookCommand(cmd, { agent });
      });
      if (kept.length > 0) nextGroups.push({ ...group, hooks: kept });
    }
    if (eventChanged) {
      if (nextGroups.length === 0) delete hooks[event];
      else hooks[event] = nextGroups;
    }
  }
  if (!removedAny) return { changed: false, content: existingText };
  const nextRoot = { ...root };
  if (Object.keys(hooks).length === 0) delete nextRoot["hooks"];
  else nextRoot["hooks"] = hooks;
  if (Object.keys(nextRoot).length === 0) return { changed: true, content: null };
  return { changed: true, content: `${JSON.stringify(nextRoot, null, 2)}\n` };
}

function exactAntigravityPresent(root: Record<string, unknown>, beginCommand: string, endCommand: string): boolean {
  const broam = root["broam"];
  if (!isRecord(broam) || broam["enabled"] !== true) return false;
  const check = (event: "PreInvocation" | "PostInvocation", moment: "begin" | "end", expected: string): boolean => {
    const entries = broam[event];
    if (!Array.isArray(entries)) return false;
    let exactCount = 0;
    for (const entry of entries) {
      const cmd = commandOf(entry);
      if (cmd === null || !isBroamHookCommand(cmd, { agent: "antigravity" })) continue;
      if (cmd === expected && isBroamHookCommand(cmd, { moment, agent: "antigravity" }) && entry["type"] === "command") exactCount++;
      else return false;
    }
    return exactCount === 1;
  };
  return check("PreInvocation", "begin", beginCommand) && check("PostInvocation", "end", endCommand);
}

/**
 * Adds or updates Broam's PreInvocation and PostInvocation hooks in an Antigravity `config/hooks.json`.
 * Preserves all other groups and entries. Returns `changed: false` when already installed with the same commands.
 */
export function mergeAntigravityHooks(existingText: string | null, beginCommand: string, endCommand: string, fileLabel: string): FileChange {
  const root = parseJsonObject(existingText, fileLabel);
  if (existingText !== null && exactAntigravityPresent(root, beginCommand, endCommand)) {
    return { changed: false, content: existingText };
  }
  const existingGroup = isRecord(root["broam"]) ? root["broam"] : {};
  const upsert = (event: "PreInvocation" | "PostInvocation", command: string): unknown[] => {
    const entries = Array.isArray(existingGroup[event]) ? existingGroup[event] : [];
    const kept = entries.filter((entry) => {
      const cmd = commandOf(entry);
      return cmd === null || !isBroamHookCommand(cmd, { agent: "antigravity" });
    });
    return [...kept, { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }];
  };
  const nextGroup = {
    ...existingGroup,
    enabled: true,
    PreInvocation: upsert("PreInvocation", beginCommand),
    PostInvocation: upsert("PostInvocation", endCommand),
  };
  return { changed: true, content: `${JSON.stringify({ ...root, broam: nextGroup }, null, 2)}\n` };
}

/**
 * Removes only Broam's hook entries from an Antigravity `config/hooks.json`.
 * Returns `changed: false` with original bytes when nothing of Broam was present.
 * Returns `content: null` when removing Broam leaves an empty JSON object.
 */
export function removeAntigravityHooks(existingText: string, fileLabel: string): FileChange {
  const root = parseJsonObject(existingText, fileLabel);
  const nextRoot: Record<string, unknown> = {};
  let removedAny = false;
  for (const [groupName, value] of Object.entries(root)) {
    if (!isRecord(value)) {
      nextRoot[groupName] = value;
      continue;
    }
    const nextGroup = { ...value };
    let groupChanged = false;
    for (const event of ["PreInvocation", "PostInvocation"] as const) {
      const entries = nextGroup[event];
      if (!Array.isArray(entries)) continue;
      const kept = entries.filter((entry) => {
        const cmd = commandOf(entry);
        return cmd === null || !isBroamHookCommand(cmd, { agent: "antigravity" });
      });
      if (kept.length !== entries.length) {
        groupChanged = true;
        removedAny = true;
        if (kept.length === 0) delete nextGroup[event];
        else nextGroup[event] = kept;
      }
    }
    if (!groupChanged) {
      nextRoot[groupName] = value;
      continue;
    }
    const remainingKeys = Object.keys(nextGroup).filter((key) => key !== "enabled");
    if (remainingKeys.length > 0) nextRoot[groupName] = nextGroup;
  }
  if (!removedAny) return { changed: false, content: existingText };
  if (Object.keys(nextRoot).length === 0) return { changed: true, content: null };
  return { changed: true, content: `${JSON.stringify(nextRoot, null, 2)}\n` };
}

const yamlScalar = (value: string): string => (/^[A-Za-z0-9_./:@~+-]+$/u.test(value) ? value : JSON.stringify(value));

/** Formats `~/.config/broam/hook.yml` cleanly and deterministically. */
export function formatHookConfig(input: { readonly broamUrl: string; readonly tokenFile: string; readonly caFile?: string }): string {
  const lines = [`broam-url: ${yamlScalar(input.broamUrl)}`, "token:", `  file: ${yamlScalar(input.tokenFile)}`];
  if (input.caFile !== undefined) lines.push(`ca-file: ${yamlScalar(input.caFile)}`);
  return `${lines.join("\n")}\n`;
}
