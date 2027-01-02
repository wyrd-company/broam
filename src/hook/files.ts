import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { applyEdits, createScanner, getNodeValue, modify, parseTree, printParseErrorCode, type FormattingOptions, type Node as JsoncNode, type ParseError } from "jsonc-parser";
import { Document, isMap, isPair, isScalar, parseDocument, Scalar, YAMLMap } from "yaml";

import { formatYamlParseError } from "../configuration/configuration.ts";
import type { CodingAgent } from "../interface/v0-2/http-api.generated.ts";

/** One file edit computed in memory. `content === null` means delete the file. */
export interface FileChange {
  readonly changed: boolean;
  readonly content: string | null;
}

export interface AntigravityMergeResult extends FileChange {
  /** True when the user switched Broam's own Antigravity group off (`enabled: false`). */
  readonly disabled: boolean;
}

export type HookYamlOwnership = "absent" | "unconfigured" | "ours" | "external";

/** Dedicated Antigravity hook group owned by `broam-hook setup`. */
export const ANTIGRAVITY_GROUP = "broam-hook";

/** Content-addressed hook filename pattern: `broam-hook-<first 16 hex of sha256>.mjs`. */
export const HOOK_FILENAME_PATTERN = /^broam-hook-([0-9a-f]{16})\.mjs$/u;

const KNOWN_AGENTS: ReadonlySet<string> = new Set(["claude-code", "codex", "antigravity"]);
const MOMENTS: ReadonlySet<string> = new Set(["begin", "end"]);
const HOOK_TIMEOUT_SECONDS = 10;
const JSONC_LINE_COMMENT = 12;
const JSONC_BLOCK_COMMENT = 13;
const JSONC_EOF = 17;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const commandOf = (entry: unknown): string | null => (isRecord(entry) && typeof entry["command"] === "string" ? entry["command"] : null);

export const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Returns the 16-character lowercase hex digest prefix used in content-addressed hook filenames. */
export const hookDigestForBytes = (bytes: Buffer): string => sha256Hex(bytes).slice(0, 16);

/** Returns the content-addressed filename `broam-hook-<16 hex>.mjs` for `bytes`. */
export const hookFilenameForBytes = (bytes: Buffer): string => `broam-hook-${hookDigestForBytes(bytes)}.mjs`;

/** Extracts the 16-character hex digest from a content-addressed hook filename, or null if not one. */
export const parseContentAddressedHookName = (filename: string): string | null => HOOK_FILENAME_PATTERN.exec(filename)?.[1] ?? null;

/** True when `filePath`'s basename is `broam-hook-<16 hex>.mjs` and `bytes`'s SHA-256 starts with that digest. */
export function hookFileMatchesName(filePath: string, bytes: Buffer): boolean {
  const expected = parseContentAddressedHookName(basename(filePath));
  return expected !== null && hookDigestForBytes(bytes) === expected;
}

/** Quotes one shell word only when needed, keeping plain paths readable. */
export function shellQuote(word: string): string {
  if (word !== "" && /^[A-Za-z0-9_./:@%+=,-]+$/u.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Joins command parts into one POSIX shell command line. */
export const shellCommand = (parts: readonly string[]): string => parts.map(shellQuote).join(" ");

/** Splits a POSIX-style shell command line into words. */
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
  return name === "broam-hook" || name === "broam-hook.mjs" || HOOK_FILENAME_PATTERN.test(name);
};
const isNodeBinary = (word: string): boolean => basename(word) === "node" || basename(word) === "node.exe";

/** Whether a command invokes any Broam hook (used only to detect admin-managed configurations). */
export function isBroamHookCommand(command: string, expected?: { readonly moment?: "begin" | "end"; readonly agent?: CodingAgent }): boolean {
  const words = splitShellWords(command.trim());
  for (let i = 0; i < words.length; i++) {
    const offset =
      i + 3 < words.length && isNodeBinary(words[i]!) && isHookBinary(words[i + 1]!)
        ? i + 2
        : i + 2 < words.length && isHookBinary(words[i]!)
          ? i + 1
          : -1;
    if (offset < 0) continue;
    const moment = words[offset]!;
    const agent = words[offset + 1]!;
    if (!MOMENTS.has(moment) || !KNOWN_AGENTS.has(agent)) continue;
    if (expected?.moment !== undefined && moment !== expected.moment) continue;
    if (expected?.agent !== undefined && agent !== expected.agent) continue;
    return true;
  }
  return false;
}

/**
 * Anchored character-for-character ownership rule (Round 3 Ruling 2):
 * An entry is ours if and only if the ENTIRE command is, character for character,
 * `shellCommand([anyNodePath, "<ownedDir>/broam-hook-<16hex>.mjs", begin|end, agent])`.
 * No searching inside commands; any command wrapped or edited by a person is theirs.
 */
export function isOwnedHookCommand(
  command: string,
  ownedHookDirs: ReadonlySet<string>,
  expected?: { readonly moment?: "begin" | "end"; readonly agent?: CodingAgent },
): boolean {
  if (ownedHookDirs.size === 0) return false;
  const words = splitShellWords(command);
  if (words.length !== 4) return false;
  const [nodeWord, hookWord, moment, agent] = words as [string, string, string, string];
  if (!isNodeBinary(nodeWord)) return false;
  if (!MOMENTS.has(moment) || !KNOWN_AGENTS.has(agent)) return false;
  if (expected?.moment !== undefined && moment !== expected.moment) return false;
  if (expected?.agent !== undefined && agent !== expected.agent) return false;
  if (parseContentAddressedHookName(basename(hookWord)) === null) return false;
  if (!ownedHookDirs.has(dirname(hookWord))) return false;
  return command === shellCommand([nodeWord, hookWord, moment, agent]);
}

/** The file that T3 Code's list names. Its path stays the same, so no update of the hook or of Node.js changes the entry there. */
export const TOOLS_LAUNCHER = "broam-tools.sh";

/** What that file holds: the command that serves the tools with the hook file of now. The shell gives its process over to it. */
export const toolsLauncher = (nodePath: string, hookFile: string): string => `#!/bin/sh\nexec ${shellCommand([nodePath, hookFile, "mcp"])}\n`;

/** Whether a launcher is what `setup` writes, and nothing more. */
export function isOwnedLauncher(text: string, ownedHookDirs: ReadonlySet<string>): boolean {
  const [exec, node, hookFile, ...rest] = splitShellWords(text.split("\n")[1] ?? "");
  return exec === "exec" && node !== undefined && hookFile !== undefined && rest.length === 1 && isNodeBinary(node) && parseContentAddressedHookName(basename(hookFile)) !== null && ownedHookDirs.has(dirname(hookFile)) && text === toolsLauncher(node, hookFile);
}

/** Strips credentials, query strings, and fragments from a URL before printing it in messages. */
export function redactUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "[invalid address]";
    const path = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin}${path}`;
  } catch {
    return "[invalid address]";
  }
}

/** Finds events of hook entries in a settings file that mention any filename in `hookNames`, without returning command text. */
export function findReferencingEvents(
  text: string,
  hookNames: ReadonlySet<string>,
  kind: "prompt-stop" | "antigravity",
): string[] {
  if (hookNames.size === 0) return [];
  let root: Record<string, unknown>;
  try {
    root = parseJsoncObject(text, "hooks.json").value;
  } catch {
    return [];
  }
  const events = new Set<string>();
  const check = (event: string, cmd: string | null): void => {
    if (cmd === null) return;
    for (const name of hookNames) {
      if (cmd.includes(name)) {
        events.add(event);
        return;
      }
    }
  };
  if (kind === "prompt-stop") {
    if (isRecord(root["hooks"])) {
      for (const [event, groups] of Object.entries(root["hooks"])) {
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
          for (const entry of group["hooks"]) check(event, commandOf(entry));
        }
      }
    }
  } else {
    for (const group of Object.values(root)) {
      if (!isRecord(group)) continue;
      for (const [event, entries] of Object.entries(group)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) check(event, commandOf(entry));
      }
    }
  }
  return [...events];
}

/** Deterministic exact JSON written by `setup` for a machine-wide Claude Code or Codex file. */
export function formatSystemHookJson(beginCommand: string, endCommand: string): string {
  return `${JSON.stringify(
    {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: beginCommand, timeout: HOOK_TIMEOUT_SECONDS }] }],
        Stop: [{ hooks: [{ type: "command", command: endCommand, timeout: HOOK_TIMEOUT_SECONDS }] }],
      },
    },
    null,
    2,
  )}\n`;
}

/**
 * Recognizes a machine-wide file whose exact bytes are what `setup` writes (this version or an
 * older one with any node path and any 16-hex content-addressed filename inside `systemHookDir`).
 */
export function isRecognizedSystemHookFile(bytes: Buffer, agent: "claude-code" | "codex", systemHookDir: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return false;
  }
  if (!isRecord(parsed) || Object.keys(parsed).length !== 1 || !isRecord(parsed["hooks"])) return false;
  const hooks = parsed["hooks"];
  const dirs = new Set([systemHookDir]);
  const extract = (event: "UserPromptSubmit" | "Stop", moment: "begin" | "end"): string | null => {
    const groups = hooks[event];
    if (!Array.isArray(groups) || groups.length !== 1 || !isRecord(groups[0]) || !Array.isArray(groups[0]["hooks"]) || groups[0]["hooks"].length !== 1) return null;
    const entry = groups[0]["hooks"][0];
    if (!isRecord(entry) || entry["type"] !== "command" || entry["timeout"] !== HOOK_TIMEOUT_SECONDS || typeof entry["command"] !== "string") return null;
    return isOwnedHookCommand(entry["command"], dirs, { moment, agent }) ? entry["command"] : null;
  };
  const begin = extract("UserPromptSubmit", "begin");
  const end = extract("Stop", "end");
  if (begin === null || end === null) return false;
  return Buffer.from(formatSystemHookJson(begin, end), "utf8").equals(bytes);
}

// --- JSON/JSONC helpers ---

function detectFormatting(text: string | null): FormattingOptions {
  if (text === null) return { tabSize: 2, insertSpaces: true, eol: "\n" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const line of text.split(/\r?\n/u)) {
    const indent = /^([ \t]+)\S/u.exec(line)?.[1];
    if (indent === undefined) continue;
    return indent.startsWith("\t") ? { tabSize: 2, insertSpaces: false, eol } : { tabSize: indent.length, insertSpaces: true, eol };
  }
  return { tabSize: 2, insertSpaces: true, eol };
}

function hasJsoncComments(text: string): boolean {
  const scanner = createScanner(text, false);
  for (;;) {
    const token = scanner.scan() as number;
    if (token === JSONC_EOF) return false;
    if (token === JSONC_LINE_COMMENT || token === JSONC_BLOCK_COMMENT) return true;
  }
}

export function parseJsoncObject(text: string | null, fileLabel: string): { readonly tree: JsoncNode | null; readonly value: Record<string, unknown> } {
  if (text === null) return { tree: null, value: {} };
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw new Error(`${fileLabel} is not valid JSON (${printParseErrorCode(errors[0]!.error)} at offset ${errors[0]!.offset}).`);
  if (tree === undefined || tree.type !== "object") throw new Error(`${fileLabel} must hold a JSON object.`);
  return { tree, value: getNodeValue(tree) as Record<string, unknown> };
}

const applyJsoncModify = (text: string, path: readonly (string | number)[], value: unknown, formattingOptions: FormattingOptions): string =>
  applyEdits(text, modify(text, [...path], value, { formattingOptions }));

export function hasBroamPromptAndStopHooks(text: string, agent: "claude-code" | "codex"): boolean {
  let root: Record<string, unknown>;
  try {
    root = parseJsoncObject(text, "hooks.json").value;
  } catch {
    return false;
  }
  if (!isRecord(root["hooks"])) return false;
  const hooks = root["hooks"];
  const hasEvent = (event: string, moment: "begin" | "end"): boolean =>
    Array.isArray(hooks[event]) &&
    hooks[event].some((g) => isRecord(g) && Array.isArray(g["hooks"]) && g["hooks"].some((e) => {
      const cmd = commandOf(e);
      return cmd !== null && isBroamHookCommand(cmd, { moment, agent });
    }));
  return hasEvent("UserPromptSubmit", "begin") && hasEvent("Stop", "end");
}

// --- Strict Codex TOML [hooks] parser ---

function splitTomlPath(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) cur += raw[++i]!;
      else if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ".") {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts.filter(Boolean);
}

function parseTomlValue(source: string, start: number): { readonly value: unknown; readonly end: number } {
  let i = start;
  const skip = (): void => {
    while (i < source.length) {
      if (" \t\r\n".includes(source[i]!)) i++;
      else if (source[i] === "#") while (i < source.length && source[i] !== "\n") i++;
      else break;
    }
  };
  skip();
  if (i >= source.length) return { value: undefined, end: i };
  if (source.startsWith('"""', i)) {
    i += 3;
    if (source[i] === "\r" && source[i + 1] === "\n") i += 2;
    else if (source[i] === "\n") i++;
    let out = "";
    while (i < source.length) {
      if (source.startsWith('"""', i)) return { value: out, end: i + 3 };
      if (source[i] === "\\" && i + 1 < source.length) {
        const next = source[++i]!;
        if (next === "\n" || next === "\r") {
          while (i < source.length && " \t\r\n".includes(source[i]!)) i++;
          continue;
        }
        out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
        i++;
      } else out += source[i++]!;
    }
    return { value: out, end: i };
  }
  if (source.startsWith("'''", i)) {
    i += 3;
    if (source[i] === "\r" && source[i + 1] === "\n") i += 2;
    else if (source[i] === "\n") i++;
    const close = source.indexOf("'''", i);
    return close === -1 ? { value: source.slice(i), end: source.length } : { value: source.slice(i, close), end: close + 3 };
  }
  if (source[i] === '"') {
    i++;
    let out = "";
    while (i < source.length && source[i] !== "\n") {
      if (source[i] === '"') return { value: out, end: i + 1 };
      if (source[i] === "\\" && i + 1 < source.length) {
        const next = source[++i]!;
        out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
        i++;
      } else out += source[i++]!;
    }
    return { value: out, end: i };
  }
  if (source[i] === "'") {
    const startLit = ++i;
    while (i < source.length && source[i] !== "'" && source[i] !== "\n") i++;
    const val = source.slice(startLit, i);
    if (source[i] === "'") i++;
    return { value: val, end: i };
  }
  if (source[i] === "[") {
    i++;
    const items: unknown[] = [];
    for (;;) {
      skip();
      if (i >= source.length) break;
      if (source[i] === "]") { i++; break; }
      const p = parseTomlValue(source, i);
      items.push(p.value);
      i = p.end;
      skip();
      if (source[i] === ",") i++;
    }
    return { value: items, end: i };
  }
  if (source[i] === "{") {
    i++;
    const obj: Record<string, unknown> = {};
    for (;;) {
      skip();
      if (i >= source.length) break;
      if (source[i] === "}") { i++; break; }
      const ks = i;
      while (i < source.length && source[i] !== "=" && source[i] !== "}" && source[i] !== "\n") i++;
      if (source[i] !== "=") break;
      const kp = splitTomlPath(source.slice(ks, i).trim());
      const p = parseTomlValue(source, ++i);
      i = p.end;
      if (kp.length > 0) {
        let target = obj;
        for (const seg of kp.slice(0, -1)) target = (isRecord(target[seg]) ? target[seg] : (target[seg] = {})) as Record<string, unknown>;
        target[kp.at(-1)!] = p.value;
      }
      skip();
      if (source[i] === ",") i++;
    }
    return { value: obj, end: i };
  }
  const rs = i;
  while (i < source.length && !",]}\r\n#".includes(source[i]!)) i++;
  const raw = source.slice(rs, i).trim();
  return { value: raw === "true" ? true : raw === "false" ? false : /^-?\d+$/u.test(raw) ? Number(raw) : raw, end: i };
}

function parseTomlDocument(source: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  let i = 0;
  const ensureTable = (base: Record<string, unknown>, path: readonly string[], isArrayTable: boolean): Record<string, unknown> => {
    let node = base;
    for (let idx = 0; idx < path.length; idx++) {
      const seg = path[idx]!;
      const existing = node[seg];
      if (idx === path.length - 1 && isArrayTable) {
        const arr = Array.isArray(existing) ? existing : [];
        const entry: Record<string, unknown> = {};
        arr.push(entry);
        node[seg] = arr;
        return entry;
      }
      node = (Array.isArray(existing) && isRecord(existing.at(-1)) ? existing.at(-1) : isRecord(existing) ? existing : (node[seg] = {})) as Record<string, unknown>;
    }
    return node;
  };
  while (i < source.length) {
    while (i < source.length && " \t\r\n".includes(source[i]!)) i++;
    if (i >= source.length) break;
    if (source[i] === "#") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (source[i] === "[") {
      const isArr = source[i + 1] === "[";
      i += isArr ? 2 : 1;
      const close = source.indexOf(isArr ? "]]" : "]", i);
      if (close === -1) break;
      const path = splitTomlPath(source.slice(i, close).trim());
      i = close + (isArr ? 2 : 1);
      while (i < source.length && source[i] !== "\n") i++;
      if (path.length > 0) current = ensureTable(root, path, isArr);
      continue;
    }
    const lineEnd = source.indexOf("\n", i);
    const eq = source.indexOf("=", i);
    if (eq === -1 || (lineEnd !== -1 && eq > lineEnd)) { i = lineEnd === -1 ? source.length : lineEnd + 1; continue; }
    const kp = splitTomlPath(source.slice(i, eq).trim());
    const p = parseTomlValue(source, eq + 1);
    i = p.end;
    if (kp.length > 0) {
      let target = current;
      for (const seg of kp.slice(0, -1)) target = (isRecord(target[seg]) ? target[seg] : (target[seg] = {})) as Record<string, unknown>;
      target[kp.at(-1)!] = p.value;
    }
    while (i < source.length && source[i] !== "\n") i++;
  }
  return root;
}

/** True only when `/etc/codex/config.toml` holds both real `hooks.UserPromptSubmit` (`begin codex`) and `hooks.Stop` (`end codex`). */
export function hasBroamCodexTomlHook(toml: string): boolean {
  const hooks = parseTomlDocument(toml)["hooks"];
  if (!isRecord(hooks)) return false;
  const hasEvent = (event: "UserPromptSubmit" | "Stop", moment: "begin" | "end"): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    const match = (e: unknown): boolean => isRecord(e) && (e["type"] === undefined || e["type"] === "command") && commandOf(e) !== null && isBroamHookCommand(commandOf(e)!, { moment, agent: "codex" });
    return groups.some((g) => isRecord(g) && (Array.isArray(g["hooks"]) ? g["hooks"].some(match) : match(g)));
  };
  return hasEvent("UserPromptSubmit", "begin") && hasEvent("Stop", "end");
}

export function hasBroamAntigravityHook(text: string): boolean {
  let root: Record<string, unknown>;
  try {
    root = parseJsoncObject(text, "hooks.json").value;
  } catch {
    return false;
  }
  return Object.values(root).some((g) => {
    if (!isRecord(g) || g["enabled"] === false) return false;
    const pre = Array.isArray(g["PreInvocation"]) && g["PreInvocation"].some((e) => commandOf(e) !== null && isBroamHookCommand(commandOf(e)!, { moment: "begin", agent: "antigravity" }));
    const post = Array.isArray(g["PostInvocation"]) && g["PostInvocation"].some((e) => commandOf(e) !== null && isBroamHookCommand(commandOf(e)!, { moment: "end", agent: "antigravity" }));
    return pre && post;
  });
}

// --- User-home JSON/JSONC surgical edits ---

function exactPromptStopOwnedPresent(root: Record<string, unknown>, beginCommand: string, endCommand: string, ownedHookDirs: ReadonlySet<string>): boolean {
  if (!isRecord(root["hooks"])) return false;
  const hooks = root["hooks"];
  const check = (event: "UserPromptSubmit" | "Stop", expected: string): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    let count = 0;
    for (const g of groups) {
      if (!isRecord(g) || !Array.isArray(g["hooks"])) continue;
      for (const e of g["hooks"]) {
        const cmd = commandOf(e);
        if (cmd === null || !isOwnedHookCommand(cmd, ownedHookDirs)) continue;
        if (cmd === expected && e["type"] === "command") count++;
        else return false;
      }
    }
    return count === 1;
  };
  return check("UserPromptSubmit", beginCommand) && check("Stop", endCommand);
}

export function mergePromptAndStopHooks(existingText: string | null, beginCommand: string, endCommand: string, ownedHookDirs: ReadonlySet<string>, fileLabel: string): FileChange {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  if (existingText !== null && exactPromptStopOwnedPresent(root, beginCommand, endCommand, ownedHookDirs)) {
    return { changed: false, content: existingText };
  }
  if (existingText === null) return { changed: true, content: formatSystemHookJson(beginCommand, endCommand) };

  const fmt = detectFormatting(existingText);
  let text = existingText;
  for (const [event, command] of [["UserPromptSubmit", beginCommand], ["Stop", endCommand]] as const) {
    const cur = parseJsoncObject(text, fileLabel).value;
    const groups = isRecord(cur["hooks"]) && Array.isArray(cur["hooks"][event]) ? (cur["hooks"][event] as unknown[]) : undefined;
    if (groups !== undefined) {
      for (let g = groups.length - 1; g >= 0; g--) {
        const group = groups[g];
        if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
        const inner = group["hooks"];
        const ownedIdx = inner.flatMap((e, h) => (commandOf(e) !== null && isOwnedHookCommand(commandOf(e)!, ownedHookDirs) ? [h] : []));
        if (ownedIdx.length === 0) continue;
        if (ownedIdx.length === inner.length) text = applyJsoncModify(text, ["hooks", event, g], undefined, fmt);
        else for (let k = ownedIdx.length - 1; k >= 0; k--) text = applyJsoncModify(text, ["hooks", event, g, "hooks", ownedIdx[k]!], undefined, fmt);
      }
      text = applyJsoncModify(text, ["hooks", event, -1], { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] }, fmt);
    } else {
      text = applyJsoncModify(text, ["hooks", event], [{ hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] }], fmt);
    }
  }
  return { changed: text !== existingText, content: text };
}

export function removePromptAndStopHooks(existingText: string, ownedHookDirs: ReadonlySet<string>, fileLabel: string): FileChange {
  const { value: initial } = parseJsoncObject(existingText, fileLabel);
  if (!isRecord(initial["hooks"])) return { changed: false, content: existingText };

  const fmt = detectFormatting(existingText);
  let text = existingText;
  let removedAny = false;

  for (const event of ["UserPromptSubmit", "Stop"] as const) {
    const cur = parseJsoncObject(text, fileLabel).value;
    const groups = isRecord(cur["hooks"]) && Array.isArray(cur["hooks"][event]) ? (cur["hooks"][event] as unknown[]) : undefined;
    if (groups === undefined) continue;
    let eventRemoved = false;
    for (let g = groups.length - 1; g >= 0; g--) {
      const group = groups[g];
      if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
      const inner = group["hooks"];
      const ownedIdx = inner.flatMap((e, h) => (commandOf(e) !== null && isOwnedHookCommand(commandOf(e)!, ownedHookDirs) ? [h] : []));
      if (ownedIdx.length === 0) continue;
      eventRemoved = removedAny = true;
      if (ownedIdx.length === inner.length) text = applyJsoncModify(text, ["hooks", event, g], undefined, fmt);
      else for (let k = ownedIdx.length - 1; k >= 0; k--) text = applyJsoncModify(text, ["hooks", event, g, "hooks", ownedIdx[k]!], undefined, fmt);
    }
    if (eventRemoved) {
      const after = parseJsoncObject(text, fileLabel).value;
      if (isRecord(after["hooks"]) && Array.isArray(after["hooks"][event]) && after["hooks"][event].length === 0) {
        text = applyJsoncModify(text, ["hooks", event], undefined, fmt);
      }
    }
  }
  if (!removedAny) return { changed: false, content: existingText };
  const afterRoot = parseJsoncObject(text, fileLabel).value;
  if (isRecord(afterRoot["hooks"]) && Object.keys(afterRoot["hooks"]).length === 0) text = applyJsoncModify(text, ["hooks"], undefined, fmt);
  const finalRoot = parseJsoncObject(text, fileLabel).value;
  return Object.keys(finalRoot).length === 0 && !hasJsoncComments(text) ? { changed: true, content: null } : { changed: true, content: text };
}

export function mergeAntigravityHooks(existingText: string | null, beginCommand: string, endCommand: string, ownedHookDirs: ReadonlySet<string>, fileLabel: string): AntigravityMergeResult {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  const existingGroup = isRecord(root[ANTIGRAVITY_GROUP]) ? root[ANTIGRAVITY_GROUP] : undefined;
  const disabled = existingGroup !== undefined && existingGroup["enabled"] === false;

  const exactPresent = (): boolean => {
    if (!existingGroup) return false;
    const check = (event: "PreInvocation" | "PostInvocation", expected: string): boolean => {
      const entries = existingGroup[event];
      if (!Array.isArray(entries)) return false;
      let count = 0;
      for (const e of entries) {
        const cmd = commandOf(e);
        if (cmd === null || !isOwnedHookCommand(cmd, ownedHookDirs)) continue;
        if (cmd === expected && e["type"] === "command") count++;
        else return false;
      }
      return count === 1;
    };
    return check("PreInvocation", beginCommand) && check("PostInvocation", endCommand);
  };
  if (existingText !== null && exactPresent()) return { changed: false, content: existingText, disabled };

  const freshGroup = {
    enabled: true,
    PreInvocation: [{ type: "command", command: beginCommand, timeout: HOOK_TIMEOUT_SECONDS }],
    PostInvocation: [{ type: "command", command: endCommand, timeout: HOOK_TIMEOUT_SECONDS }],
  };
  if (existingText === null) return { changed: true, content: `${JSON.stringify({ [ANTIGRAVITY_GROUP]: freshGroup }, null, 2)}\n`, disabled: false };

  const fmt = detectFormatting(existingText);
  if (existingGroup === undefined) {
    const next = applyJsoncModify(existingText, [ANTIGRAVITY_GROUP], freshGroup, fmt);
    return { changed: next !== existingText, content: next, disabled: false };
  }

  let text = existingText;
  for (const [event, command] of [["PreInvocation", beginCommand], ["PostInvocation", endCommand]] as const) {
    const curGroup = parseJsoncObject(text, fileLabel).value[ANTIGRAVITY_GROUP];
    const entries = isRecord(curGroup) && Array.isArray(curGroup[event]) ? (curGroup[event] as unknown[]) : undefined;
    if (entries !== undefined) {
      for (let idx = entries.length - 1; idx >= 0; idx--) {
        const cmd = commandOf(entries[idx]);
        if (cmd !== null && isOwnedHookCommand(cmd, ownedHookDirs)) text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, idx], undefined, fmt);
      }
      text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, -1], { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }, fmt);
    } else {
      text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event], [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }], fmt);
    }
  }
  return { changed: text !== existingText, content: text, disabled };
}

export function removeAntigravityHooks(existingText: string, ownedHookDirs: ReadonlySet<string>, fileLabel: string): FileChange {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  if (!isRecord(root[ANTIGRAVITY_GROUP])) return { changed: false, content: existingText };

  const fmt = detectFormatting(existingText);
  let text = existingText;
  let removedAny = false;
  for (const event of ["PreInvocation", "PostInvocation"] as const) {
    const curGroup = parseJsoncObject(text, fileLabel).value[ANTIGRAVITY_GROUP];
    const entries = isRecord(curGroup) && Array.isArray(curGroup[event]) ? (curGroup[event] as unknown[]) : undefined;
    if (entries === undefined) continue;
    let eventRemoved = false;
    for (let idx = entries.length - 1; idx >= 0; idx--) {
      const cmd = commandOf(entries[idx]);
      if (cmd !== null && isOwnedHookCommand(cmd, ownedHookDirs)) {
        text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, idx], undefined, fmt);
        eventRemoved = removedAny = true;
      }
    }
    if (eventRemoved) {
      const afterGroup = parseJsoncObject(text, fileLabel).value[ANTIGRAVITY_GROUP];
      if (isRecord(afterGroup) && Array.isArray(afterGroup[event]) && afterGroup[event].length === 0) {
        text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event], undefined, fmt);
      }
    }
  }
  if (!removedAny) return { changed: false, content: existingText };
  const afterGroup = parseJsoncObject(text, fileLabel).value[ANTIGRAVITY_GROUP];
  if (isRecord(afterGroup) && Object.keys(afterGroup).every((k) => k === "enabled")) text = applyJsoncModify(text, [ANTIGRAVITY_GROUP], undefined, fmt);
  const finalRoot = parseJsoncObject(text, fileLabel).value;
  return Object.keys(finalRoot).length === 0 && !hasJsoncComments(text) ? { changed: true, content: null } : { changed: true, content: text };
}

// --- Secret-safe YAML edits and multi-digest ownership for `hook.yml` ---

/** The servers for agents in the text of a settings file of T3 Code, or `undefined` when there are none that can be read. */
export function serversIn(text: string | null): Readonly<Record<string, unknown>> | undefined {
  try {
    return parseJsoncObject(text, "settings.json").value["mcpServers"] as Readonly<Record<string, unknown>> | undefined;
  } catch {
    return undefined;
  }
}

/** Takes one server out of that list when it is ours as it stands there now, and changes nothing else. */
export function withoutServer(existingText: string | null, name: string, isOurs: (entry: unknown) => boolean): FileChange {
  if (existingText === null || !isOurs(serversIn(existingText)?.[name])) return { changed: false, content: existingText };
  return { changed: true, content: applyJsoncModify(existingText, ["mcpServers", name], undefined, detectFormatting(existingText)) };
}

function parseHookYamlDoc(existingText: string, fileLabel: string): ReturnType<typeof parseDocument> {
  const doc = parseDocument(existingText, { keepSourceTokens: true });
  if (doc.errors.length > 0) throw new Error(formatYamlParseError(fileLabel, doc.errors[0]));
  if (doc.contents !== null && !isMap(doc.contents)) throw new Error(`${fileLabel} must hold a YAML mapping.`);
  return doc;
}

const appendComment = (base: string | null | undefined, extra: string | null | undefined): string | null => (!extra ? (base ?? null) : !base ? extra : `${base}\n${extra}`);

function deleteYamlKeyPreservingComments(doc: ReturnType<typeof parseDocument>, key: string): boolean {
  if (!isMap(doc.contents)) return false;
  const items = doc.contents.items;
  const idx = items.findIndex((item) => isPair(item) && isScalar(item.key) && item.key.value === key);
  if (idx === -1) return false;
  const pair = items[idx]!;
  const keyComment = isScalar(pair.key) ? pair.key.commentBefore : null;
  items.splice(idx, 1);
  if (keyComment) {
    const next = items[idx];
    if (next && isPair(next) && isScalar(next.key)) next.key.commentBefore = appendComment(keyComment, next.key.commentBefore);
    else doc.comment = appendComment(doc.comment, keyComment);
  }
  return true;
}

/** Classifies whether `hook.yml` belongs to `setup` using any recorded token SHA-256 digest (in-use or in-flight). */
export function classifyHookYaml(existingText: string | null, recordedDigests: ReadonlySet<string>, fileLabel: string): HookYamlOwnership {
  if (existingText === null) return "absent";
  const doc = parseHookYamlDoc(existingText, fileLabel);
  if (doc.contents === null) return "unconfigured";
  const map = doc.contents as YAMLMap;
  const hasUrl = map.has("broam-url");
  const tokenPair = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "token");
  if (!hasUrl && tokenPair === undefined) return "unconfigured";
  if (
    recordedDigests.size > 0 &&
    tokenPair !== undefined &&
    isPair(tokenPair) &&
    isMap(tokenPair.value) &&
    tokenPair.value.items.length === 1 &&
    tokenPair.value.has("value")
  ) {
    const valPair = tokenPair.value.items[0]!;
    if (isPair(valPair) && isScalar(valPair.value) && typeof valPair.value.value === "string" && recordedDigests.has(sha256Hex(valPair.value.value))) {
      return "ours";
    }
  }
  return "external";
}

export function mergeHookYaml(
  existingText: string | null,
  recordedDigests: ReadonlySet<string>,
  input: { readonly broamUrl: string; readonly token: string; readonly caFile?: string },
  fileLabel: string,
): FileChange {
  const ownership = classifyHookYaml(existingText, recordedDigests, fileLabel);
  if (ownership === "external") {
    throw new Error(`${fileLabel} was set up another way and has to be changed there.`);
  }
  const makeFresh = (): YAMLMap => {
    const map = new YAMLMap();
    map.set("broam-url", input.broamUrl);
    const tokenMap = new YAMLMap();
    tokenMap.set("value", input.token);
    map.set("token", tokenMap);
    if (input.caFile !== undefined) map.set("ca-file", input.caFile);
    return map;
  };
  if (existingText === null) return { changed: true, content: new Document(makeFresh()).toString() };

  const doc = parseHookYamlDoc(existingText, fileLabel);
  if (doc.contents === null) {
    const fresh = new Document(makeFresh());
    fresh.commentBefore = doc.commentBefore;
    fresh.comment = doc.comment;
    const next = fresh.toString();
    return { changed: next !== existingText, content: next };
  }
  const map = doc.contents as YAMLMap;
  const setScalar = (key: string, value: string): void => {
    const pair = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === key);
    if (pair && isPair(pair) && isScalar(pair.value)) pair.value.value = value;
    else map.set(key, new Scalar(value));
  };
  setScalar("broam-url", input.broamUrl);
  const tokenPair = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "token");
  if (tokenPair && isPair(tokenPair) && isMap(tokenPair.value) && tokenPair.value.items.length === 1 && tokenPair.value.has("value") && isPair(tokenPair.value.items[0]) && isScalar(tokenPair.value.items[0].value)) {
    tokenPair.value.items[0].value.value = input.token;
  } else {
    const tokenMap = new YAMLMap();
    tokenMap.set("value", input.token);
    map.set("token", tokenMap);
  }
  if (input.caFile !== undefined) setScalar("ca-file", input.caFile);
  const next = doc.toString();
  return { changed: next !== existingText, content: next };
}

/** The path in `ca-file`, or `undefined` when there is none. */
export function caFileIn(existingText: string | null, fileLabel: string): string | undefined {
  const value = existingText === null ? undefined : parseHookYamlDoc(existingText, fileLabel).get("ca-file");
  return typeof value === "string" ? value : undefined;
}

/** Takes out what `setup` wrote: the address, the token, and `ca-file` when `isOurCaFile` says so of its path. */
export function removeHookYaml(existingText: string, recordedDigests: ReadonlySet<string>, fileLabel: string, isOurCaFile: (path: string) => boolean): FileChange {
  if (classifyHookYaml(existingText, recordedDigests, fileLabel) !== "ours") {
    return { changed: false, content: existingText };
  }
  const doc = parseHookYamlDoc(existingText, fileLabel);
  deleteYamlKeyPreservingComments(doc, "broam-url");
  deleteYamlKeyPreservingComments(doc, "token");
  const caFile = caFileIn(existingText, fileLabel);
  if (caFile !== undefined && isOurCaFile(caFile)) deleteYamlKeyPreservingComments(doc, "ca-file");

  const hasKeys = isMap(doc.contents) && doc.contents.items.length > 0;
  const hasComments = Boolean(doc.commentBefore || doc.comment || (isMap(doc.contents) && (doc.contents.commentBefore || doc.contents.comment)));
  if (!hasKeys && !hasComments) return { changed: true, content: null };
  if (!hasKeys) {
    const lines = [doc.commentBefore, isMap(doc.contents) ? doc.contents.commentBefore : null, isMap(doc.contents) ? doc.contents.comment : null, doc.comment]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .flatMap((part) => part.split(/\r?\n/u).map((line) => `#${line}`));
    return { changed: true, content: `${lines.join("\n")}\n` };
  }
  return { changed: true, content: doc.toString() };
}
