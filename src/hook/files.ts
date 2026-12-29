import { basename, join, resolve } from "node:path";
import { applyEdits, createScanner, getNodeValue, modify, parseTree, printParseErrorCode, type FormattingOptions, type Node as JsoncNode, type ParseError } from "jsonc-parser";
import { Document, isMap, isPair, isScalar, parseDocument, Scalar, YAMLMap } from "yaml";

import type { CodingAgent } from "../interface/http-api.generated.ts";

/** One file edit computed in memory. `content === null` means delete the file. */
export interface FileChange {
  readonly changed: boolean;
  readonly content: string | null;
}

export interface AntigravityMergeResult extends FileChange {
  /** True when the user switched Broam's own Antigravity group off (`enabled: false`). */
  readonly disabled: boolean;
}

/** Dedicated Antigravity hook group owned by `broam-hook setup`. */
export const ANTIGRAVITY_GROUP = "broam-hook";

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
  return name === "broam-hook" || name === "broam-hook.mjs";
};

const isNodeBinary = (word: string): boolean => {
  const name = basename(word);
  return name === "node" || name === "node.exe";
};

/** Whether a hook command runs any Broam hook (used only to detect admin-managed configurations). */
export function isBroamHookCommand(command: string, expected?: { readonly moment?: "begin" | "end"; readonly agent?: CodingAgent }): boolean {
  const words = splitShellWords(command.trim());
  for (let i = 0; i < words.length; i++) {
    let offset = -1;
    if (i + 3 < words.length && isNodeBinary(words[i]!) && isHookBinary(words[i + 1]!)) offset = i + 2;
    else if (i + 2 < words.length && isHookBinary(words[i]!)) offset = i + 1;
    if (offset < 0) continue;
    const moment = words[offset];
    const agent = words[offset + 1];
    if (moment === undefined || agent === undefined || !MOMENTS.has(moment) || !KNOWN_AGENTS.has(agent)) continue;
    if (expected?.moment !== undefined && moment !== expected.moment) continue;
    if (expected?.agent !== undefined && agent !== expected.agent) continue;
    return true;
  }
  return false;
}

function normalizePathWord(word: string, home?: string): string {
  const expanded = home !== undefined && (word === "~" || word.startsWith("~/")) ? (word === "~" ? home : join(home, word.slice(2))) : word;
  return expanded.startsWith("/") ? resolve(expanded) : expanded;
}

/**
 * Ownership rule: an entry is ours if and only if its command runs a copy of the hook that
 * `setup` installed, identified by that file's exact path, however the command around it looks
 * (wrappers, env prefixes, nested `sh -c '...'`, quotes). Every other Broam command stays untouched.
 */
export function isOwnedHookCommand(command: string, ownedHookPaths: ReadonlySet<string>, home?: string): boolean {
  if (ownedHookPaths.size === 0) return false;
  const normalizedOwned = new Set([...ownedHookPaths].map((path) => normalizePathWord(path, home)));

  const visit = (text: string, depth: number): boolean => {
    const words = splitShellWords(text.trim());
    for (const word of words) {
      if (normalizedOwned.has(normalizePathWord(word, home))) return true;
      // Handle `sh -c "node /path/to/broam-hook.mjs begin claude-code"` wrappers.
      if (depth < 4 && /\s/u.test(word) && visit(word, depth + 1)) return true;
    }
    return false;
  };
  return visit(command, 0);
}

const commandOf = (entry: unknown): string | null => (isRecord(entry) && typeof entry["command"] === "string" ? entry["command"] : null);

function detectFormatting(text: string | null): FormattingOptions {
  if (text === null) return { tabSize: 2, insertSpaces: true, eol: "\n" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const line of text.split(/\r?\n/u)) {
    const indent = /^([ \t]+)\S/u.exec(line)?.[1];
    if (indent === undefined) continue;
    if (indent.startsWith("\t")) return { tabSize: 2, insertSpaces: false, eol };
    return { tabSize: indent.length, insertSpaces: true, eol };
  }
  return { tabSize: 2, insertSpaces: true, eol };
}

const JSONC_LINE_COMMENT = 12;
const JSONC_BLOCK_COMMENT = 13;
const JSONC_EOF = 17;

function hasJsoncComments(text: string): boolean {
  const scanner = createScanner(text, false);
  for (;;) {
    const token = scanner.scan() as number;
    if (token === JSONC_EOF) return false;
    if (token === JSONC_LINE_COMMENT || token === JSONC_BLOCK_COMMENT) return true;
  }
}

/** Parses JSON or JSONC strictly, returning its AST root (guaranteed to be an object) and JS value. */
export function parseJsoncObject(text: string | null, fileLabel: string): { readonly tree: JsoncNode | null; readonly value: Record<string, unknown> } {
  if (text === null) return { tree: null, value: {} };
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const first = errors[0]!;
    throw new Error(`${fileLabel} is not valid JSON (${printParseErrorCode(first.error)} at offset ${first.offset}).`);
  }
  if (tree === undefined || tree.type !== "object") {
    throw new Error(`${fileLabel} must hold a JSON object.`);
  }
  return { tree, value: getNodeValue(tree) as Record<string, unknown> };
}

function applyJsoncModify(text: string, path: readonly (string | number)[], value: unknown, formattingOptions: FormattingOptions): string {
  const edits = modify(text, [...path], value, { formattingOptions });
  return applyEdits(text, edits);
}

/** Checks whether a Claude Code / Codex hooks JSON/JSONC file already has Broam's UserPromptSubmit and Stop hooks. */
export function hasBroamPromptAndStopHooks(text: string, agent: "claude-code" | "codex"): boolean {
  let root: Record<string, unknown>;
  try {
    root = parseJsoncObject(text, "hooks.json").value;
  } catch {
    return false;
  }
  if (!isRecord(root["hooks"])) return false;
  const hooks = root["hooks"];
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

// --- Strict Codex TOML [hooks] parser (Rule 8) ---

function splitTomlPath(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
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
  return parts.filter((part) => part !== "");
}

function parseTomlValue(source: string, start: number): { readonly value: unknown; readonly end: number } {
  let i = start;
  const skipWsAndComments = (): void => {
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === "#") {
        while (i < source.length && source[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };
  skipWsAndComments();
  if (i >= source.length) return { value: undefined, end: i };

  // Multiline basic string """..."""
  if (source.startsWith('"""', i)) {
    i += 3;
    if (source[i] === "\r" && source[i + 1] === "\n") i += 2;
    else if (source[i] === "\n") i += 1;
    let out = "";
    while (i < source.length) {
      if (source.startsWith('"""', i)) {
        i += 3;
        return { value: out, end: i };
      }
      if (source[i] === "\\" && i + 1 < source.length) {
        const next = source[++i]!;
        if (next === "\n" || next === "\r") {
          while (i < source.length && " \t\r\n".includes(source[i]!)) i++;
          continue;
        }
        out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
        i++;
      } else {
        out += source[i++]!;
      }
    }
    return { value: out, end: i };
  }

  // Multiline literal string '''...'''
  if (source.startsWith("'''", i)) {
    i += 3;
    if (source[i] === "\r" && source[i + 1] === "\n") i += 2;
    else if (source[i] === "\n") i += 1;
    const close = source.indexOf("'''", i);
    if (close === -1) return { value: source.slice(i), end: source.length };
    return { value: source.slice(i, close), end: close + 3 };
  }

  // Single-line basic string "..."
  if (source[i] === '"') {
    i++;
    let out = "";
    while (i < source.length && source[i] !== "\n") {
      if (source[i] === '"') return { value: out, end: i + 1 };
      if (source[i] === "\\" && i + 1 < source.length) {
        const next = source[++i]!;
        out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
        i++;
      } else {
        out += source[i++]!;
      }
    }
    return { value: out, end: i };
  }

  // Single-line literal string '...'
  if (source[i] === "'") {
    i++;
    const startLiteral = i;
    while (i < source.length && source[i] !== "'" && source[i] !== "\n") i++;
    const val = source.slice(startLiteral, i);
    if (source[i] === "'") i++;
    return { value: val, end: i };
  }

  // Array [...]
  if (source[i] === "[") {
    i++;
    const items: unknown[] = [];
    for (;;) {
      skipWsAndComments();
      if (i >= source.length) break;
      if (source[i] === "]") {
        i++;
        break;
      }
      const parsed = parseTomlValue(source, i);
      items.push(parsed.value);
      i = parsed.end;
      skipWsAndComments();
      if (source[i] === ",") i++;
    }
    return { value: items, end: i };
  }

  // Inline table {...}
  if (source[i] === "{") {
    i++;
    const obj: Record<string, unknown> = {};
    for (;;) {
      skipWsAndComments();
      if (i >= source.length) break;
      if (source[i] === "}") {
        i++;
        break;
      }
      const keyStart = i;
      while (i < source.length && source[i] !== "=" && source[i] !== "}" && source[i] !== "\n") i++;
      if (source[i] !== "=") break;
      const keyPath = splitTomlPath(source.slice(keyStart, i).trim());
      i++;
      const parsed = parseTomlValue(source, i);
      i = parsed.end;
      if (keyPath.length > 0) {
        let target = obj;
        for (const seg of keyPath.slice(0, -1)) {
          if (!isRecord(target[seg])) target[seg] = {};
          target = target[seg] as Record<string, unknown>;
        }
        target[keyPath.at(-1)!] = parsed.value;
      }
      skipWsAndComments();
      if (source[i] === ",") i++;
    }
    return { value: obj, end: i };
  }

  // Bare scalar (boolean, number, unquoted token)
  const rawStart = i;
  while (i < source.length && !",]}\r\n#".includes(source[i]!)) i++;
  const raw = source.slice(rawStart, i).trim();
  if (raw === "true") return { value: true, end: i };
  if (raw === "false") return { value: false, end: i };
  if (/^-?\d+$/u.test(raw)) return { value: Number(raw), end: i };
  return { value: raw, end: i };
}

function parseTomlDocument(source: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  let i = 0;

  const ensureTable = (base: Record<string, unknown>, path: readonly string[], isArrayTable: boolean): Record<string, unknown> => {
    let node: Record<string, unknown> = base;
    for (let idx = 0; idx < path.length; idx++) {
      const seg = path[idx]!;
      const isLast = idx === path.length - 1;
      const existing = node[seg];
      if (isLast && isArrayTable) {
        const arr = Array.isArray(existing) ? existing : [];
        const entry: Record<string, unknown> = {};
        arr.push(entry);
        node[seg] = arr;
        return entry;
      }
      if (Array.isArray(existing) && existing.length > 0 && isRecord(existing.at(-1))) {
        node = existing.at(-1) as Record<string, unknown>;
      } else if (isRecord(existing)) {
        node = existing;
      } else {
        const created: Record<string, unknown> = {};
        node[seg] = created;
        node = created;
      }
    }
    return node;
  };

  while (i < source.length) {
    while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\r" || source[i] === "\n")) i++;
    if (i >= source.length) break;
    if (source[i] === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === "[") {
      const isArrayTable = source[i + 1] === "[";
      i += isArrayTable ? 2 : 1;
      const closeToken = isArrayTable ? "]]" : "]";
      const closeIdx = source.indexOf(closeToken, i);
      if (closeIdx === -1) break;
      const header = source.slice(i, closeIdx).trim();
      i = closeIdx + closeToken.length;
      while (i < source.length && source[i] !== "\n") i++;
      const path = splitTomlPath(header);
      if (path.length > 0) current = ensureTable(root, path, isArrayTable);
      continue;
    }
    const lineEnd = source.indexOf("\n", i);
    const eqIdx = source.indexOf("=", i);
    if (eqIdx === -1 || (lineEnd !== -1 && eqIdx > lineEnd)) {
      i = lineEnd === -1 ? source.length : lineEnd + 1;
      continue;
    }
    const keyPath = splitTomlPath(source.slice(i, eqIdx).trim());
    const parsed = parseTomlValue(source, eqIdx + 1);
    i = parsed.end;
    if (keyPath.length > 0) {
      let target = current;
      for (const seg of keyPath.slice(0, -1)) {
        if (!isRecord(target[seg])) target[seg] = {};
        target = target[seg] as Record<string, unknown>;
      }
      target[keyPath.at(-1)!] = parsed.value;
    }
    while (i < source.length && source[i] !== "\n") i++;
  }
  return root;
}

/**
 * Checks whether `/etc/codex/config.toml` actually configures BOTH real Codex hook entries
 * (`hooks.UserPromptSubmit` with `broam-hook begin codex` and `hooks.Stop` with `broam-hook end codex`).
 * Arbitrary mentions in strings such as `developer_instructions` or comments never match.
 */
export function hasBroamCodexTomlHook(toml: string): boolean {
  const doc = parseTomlDocument(toml);
  const hooks = doc["hooks"];
  if (!isRecord(hooks)) return false;

  const hasHookEntry = (event: "UserPromptSubmit" | "Stop", moment: "begin" | "end"): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    const matchesEntry = (entry: unknown): boolean => {
      if (!isRecord(entry)) return false;
      const cmd = commandOf(entry);
      if (cmd === null) return false;
      if (entry["type"] !== undefined && entry["type"] !== "command") return false;
      return isBroamHookCommand(cmd, { moment, agent: "codex" });
    };
    return groups.some((group) => {
      if (!isRecord(group)) return false;
      if (Array.isArray(group["hooks"])) return group["hooks"].some(matchesEntry);
      return matchesEntry(group);
    });
  };

  return hasHookEntry("UserPromptSubmit", "begin") && hasHookEntry("Stop", "end");
}

/** Checks whether an Antigravity `hooks.json` already has an enabled group with Broam's PreInvocation and PostInvocation hooks. */
export function hasBroamAntigravityHook(text: string): boolean {
  let root: Record<string, unknown>;
  try {
    root = parseJsoncObject(text, "hooks.json").value;
  } catch {
    return false;
  }
  return Object.values(root).some((group) => {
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

function exactPromptStopOwnedPresent(
  root: Record<string, unknown>,
  beginCommand: string,
  endCommand: string,
  ownedHookPaths: ReadonlySet<string>,
  home?: string,
): boolean {
  if (!isRecord(root["hooks"])) return false;
  const hooks = root["hooks"];
  const check = (event: "UserPromptSubmit" | "Stop", expectedCommand: string): boolean => {
    const groups = hooks[event];
    if (!Array.isArray(groups)) return false;
    let exactCount = 0;
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
      for (const entry of group["hooks"]) {
        const cmd = commandOf(entry);
        if (cmd === null || !isOwnedHookCommand(cmd, ownedHookPaths, home)) continue;
        if (cmd === expectedCommand && entry["type"] === "command") exactCount++;
        else return false;
      }
    }
    return exactCount === 1;
  };
  return check("UserPromptSubmit", beginCommand) && check("Stop", endCommand);
}

/**
 * Surgically adds or updates Broam's UserPromptSubmit and Stop hooks in a Claude Code or Codex
 * JSON/JSONC file using `jsonc-parser` text edits. Preserves comments, formatting, unrelated keys,
 * and every non-owned entry (including independently provisioned Broam hooks).
 */
export function mergePromptAndStopHooks(
  existingText: string | null,
  beginCommand: string,
  endCommand: string,
  ownedHookPaths: ReadonlySet<string>,
  fileLabel: string,
  home?: string,
): FileChange {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  if (existingText !== null && exactPromptStopOwnedPresent(root, beginCommand, endCommand, ownedHookPaths, home)) {
    return { changed: false, content: existingText };
  }

  if (existingText === null) {
    const fresh = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: beginCommand, timeout: HOOK_TIMEOUT_SECONDS }] }],
        Stop: [{ hooks: [{ type: "command", command: endCommand, timeout: HOOK_TIMEOUT_SECONDS }] }],
      },
    };
    return { changed: true, content: `${JSON.stringify(fresh, null, 2)}\n` };
  }

  const fmt = detectFormatting(existingText);
  let text = existingText;

  const upsertEvent = (event: "UserPromptSubmit" | "Stop", command: string): void => {
    const currentRoot = parseJsoncObject(text, fileLabel).value;
    const hooksObj = isRecord(currentRoot["hooks"]) ? currentRoot["hooks"] : undefined;
    const groups = hooksObj && Array.isArray(hooksObj[event]) ? hooksObj[event] : undefined;

    if (groups !== undefined) {
      // Remove any existing owned entries in reverse order so array indices stay valid.
      for (let g = groups.length - 1; g >= 0; g--) {
        const group = groups[g];
        if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
        const inner = group["hooks"];
        const ownedIndices: number[] = [];
        for (let h = 0; h < inner.length; h++) {
          const cmd = commandOf(inner[h]);
          if (cmd !== null && isOwnedHookCommand(cmd, ownedHookPaths, home)) ownedIndices.push(h);
        }
        if (ownedIndices.length === 0) continue;
        if (ownedIndices.length === inner.length) {
          text = applyJsoncModify(text, ["hooks", event, g], undefined, fmt);
        } else {
          for (let k = ownedIndices.length - 1; k >= 0; k--) {
            text = applyJsoncModify(text, ["hooks", event, g, "hooks", ownedIndices[k]!], undefined, fmt);
          }
        }
      }
      // Append our new entry group to the existing event array.
      text = applyJsoncModify(text, ["hooks", event, -1], { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] }, fmt);
    } else {
      text = applyJsoncModify(text, ["hooks", event], [{ hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] }], fmt);
    }
  };

  upsertEvent("UserPromptSubmit", beginCommand);
  upsertEvent("Stop", endCommand);
  return { changed: text !== existingText, content: text };
}

/**
 * Surgically removes only entries owned by `setup` (matched strictly by installed hook file path)
 * from a Claude Code or Codex JSON/JSONC file. Every other byte stays untouched.
 * Returns `content: null` only when removing our entries leaves an empty object with no comments.
 */
export function removePromptAndStopHooks(
  existingText: string,
  ownedHookPaths: ReadonlySet<string>,
  fileLabel: string,
  home?: string,
): FileChange {
  const { value: initialRoot } = parseJsoncObject(existingText, fileLabel);
  if (!isRecord(initialRoot["hooks"])) return { changed: false, content: existingText };

  const fmt = detectFormatting(existingText);
  let text = existingText;
  let removedAny = false;

  for (const event of ["UserPromptSubmit", "Stop"] as const) {
    const currentRoot = parseJsoncObject(text, fileLabel).value;
    const hooksObj = isRecord(currentRoot["hooks"]) ? currentRoot["hooks"] : undefined;
    const groups = hooksObj && Array.isArray(hooksObj[event]) ? hooksObj[event] : undefined;
    if (groups === undefined) continue;

    let eventRemoved = false;
    for (let g = groups.length - 1; g >= 0; g--) {
      const group = groups[g];
      if (!isRecord(group) || !Array.isArray(group["hooks"])) continue;
      const inner = group["hooks"];
      const ownedIndices: number[] = [];
      for (let h = 0; h < inner.length; h++) {
        const cmd = commandOf(inner[h]);
        if (cmd !== null && isOwnedHookCommand(cmd, ownedHookPaths, home)) ownedIndices.push(h);
      }
      if (ownedIndices.length === 0) continue;
      eventRemoved = true;
      removedAny = true;
      if (ownedIndices.length === inner.length) {
        text = applyJsoncModify(text, ["hooks", event, g], undefined, fmt);
      } else {
        for (let k = ownedIndices.length - 1; k >= 0; k--) {
          text = applyJsoncModify(text, ["hooks", event, g, "hooks", ownedIndices[k]!], undefined, fmt);
        }
      }
    }

    if (eventRemoved) {
      const afterEvent = parseJsoncObject(text, fileLabel).value;
      const afterHooks = isRecord(afterEvent["hooks"]) ? afterEvent["hooks"] : undefined;
      if (afterHooks && Array.isArray(afterHooks[event]) && afterHooks[event].length === 0) {
        text = applyJsoncModify(text, ["hooks", event], undefined, fmt);
      }
    }
  }

  if (!removedAny) return { changed: false, content: existingText };

  const afterRoot = parseJsoncObject(text, fileLabel).value;
  if (isRecord(afterRoot["hooks"]) && Object.keys(afterRoot["hooks"]).length === 0) {
    text = applyJsoncModify(text, ["hooks"], undefined, fmt);
  }
  const finalRoot = parseJsoncObject(text, fileLabel).value;
  if (Object.keys(finalRoot).length === 0 && !hasJsoncComments(text)) {
    return { changed: true, content: null };
  }
  return { changed: true, content: text };
}

function exactAntigravityOwnedPresent(
  root: Record<string, unknown>,
  beginCommand: string,
  endCommand: string,
  ownedHookPaths: ReadonlySet<string>,
  home?: string,
): boolean {
  const group = root[ANTIGRAVITY_GROUP];
  if (!isRecord(group)) return false;
  const check = (event: "PreInvocation" | "PostInvocation", expected: string): boolean => {
    const entries = group[event];
    if (!Array.isArray(entries)) return false;
    let exactCount = 0;
    for (const entry of entries) {
      const cmd = commandOf(entry);
      if (cmd === null || !isOwnedHookCommand(cmd, ownedHookPaths, home)) continue;
      if (cmd === expected && entry["type"] === "command") exactCount++;
      else return false;
    }
    return exactCount === 1;
  };
  return check("PreInvocation", beginCommand) && check("PostInvocation", endCommand);
}

/**
 * Surgically adds or updates Broam's dedicated `broam-hook` group in an Antigravity `config/hooks.json`.
 * Never touches any other group or its `enabled` flag. When a person switched `broam-hook` off
 * (`enabled: false`), leaves `enabled: false` intact and sets `disabled: true`.
 */
export function mergeAntigravityHooks(
  existingText: string | null,
  beginCommand: string,
  endCommand: string,
  ownedHookPaths: ReadonlySet<string>,
  fileLabel: string,
  home?: string,
): AntigravityMergeResult {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  const existingGroup = isRecord(root[ANTIGRAVITY_GROUP]) ? root[ANTIGRAVITY_GROUP] : undefined;
  const disabled = existingGroup !== undefined && existingGroup["enabled"] === false;

  if (existingText !== null && exactAntigravityOwnedPresent(root, beginCommand, endCommand, ownedHookPaths, home)) {
    return { changed: false, content: existingText, disabled };
  }

  if (existingText === null) {
    const fresh = {
      [ANTIGRAVITY_GROUP]: {
        enabled: true,
        PreInvocation: [{ type: "command", command: beginCommand, timeout: HOOK_TIMEOUT_SECONDS }],
        PostInvocation: [{ type: "command", command: endCommand, timeout: HOOK_TIMEOUT_SECONDS }],
      },
    };
    return { changed: true, content: `${JSON.stringify(fresh, null, 2)}\n`, disabled: false };
  }

  const fmt = detectFormatting(existingText);
  let text = existingText;

  if (existingGroup === undefined) {
    text = applyJsoncModify(
      text,
      [ANTIGRAVITY_GROUP],
      {
        enabled: true,
        PreInvocation: [{ type: "command", command: beginCommand, timeout: HOOK_TIMEOUT_SECONDS }],
        PostInvocation: [{ type: "command", command: endCommand, timeout: HOOK_TIMEOUT_SECONDS }],
      },
      fmt,
    );
    return { changed: text !== existingText, content: text, disabled: false };
  }

  // Group already exists: leave `enabled` completely untouched (never flip false -> true!).
  const upsertEvent = (event: "PreInvocation" | "PostInvocation", command: string): void => {
    const curRoot = parseJsoncObject(text, fileLabel).value;
    const curGroup = isRecord(curRoot[ANTIGRAVITY_GROUP]) ? curRoot[ANTIGRAVITY_GROUP] : {};
    const entries = Array.isArray(curGroup[event]) ? curGroup[event] : undefined;
    if (entries !== undefined) {
      for (let idx = entries.length - 1; idx >= 0; idx--) {
        const cmd = commandOf(entries[idx]);
        if (cmd !== null && isOwnedHookCommand(cmd, ownedHookPaths, home)) {
          text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, idx], undefined, fmt);
        }
      }
      text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, -1], { type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }, fmt);
    } else {
      text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event], [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }], fmt);
    }
  };

  upsertEvent("PreInvocation", beginCommand);
  upsertEvent("PostInvocation", endCommand);
  return { changed: text !== existingText, content: text, disabled };
}

/**
 * Surgically removes only entries owned by `setup` from Antigravity's `broam-hook` group.
 * Never touches any other group or its `enabled` flag.
 */
export function removeAntigravityHooks(
  existingText: string,
  ownedHookPaths: ReadonlySet<string>,
  fileLabel: string,
  home?: string,
): FileChange {
  const { value: root } = parseJsoncObject(existingText, fileLabel);
  const group = root[ANTIGRAVITY_GROUP];
  if (!isRecord(group)) return { changed: false, content: existingText };

  const fmt = detectFormatting(existingText);
  let text = existingText;
  let removedAny = false;

  for (const event of ["PreInvocation", "PostInvocation"] as const) {
    const curRoot = parseJsoncObject(text, fileLabel).value;
    const curGroup = isRecord(curRoot[ANTIGRAVITY_GROUP]) ? curRoot[ANTIGRAVITY_GROUP] : undefined;
    const entries = curGroup && Array.isArray(curGroup[event]) ? curGroup[event] : undefined;
    if (entries === undefined) continue;
    let eventRemoved = false;
    for (let idx = entries.length - 1; idx >= 0; idx--) {
      const cmd = commandOf(entries[idx]);
      if (cmd !== null && isOwnedHookCommand(cmd, ownedHookPaths, home)) {
        text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event, idx], undefined, fmt);
        eventRemoved = true;
        removedAny = true;
      }
    }
    if (eventRemoved) {
      const afterEvent = parseJsoncObject(text, fileLabel).value;
      const afterGroup = isRecord(afterEvent[ANTIGRAVITY_GROUP]) ? afterEvent[ANTIGRAVITY_GROUP] : undefined;
      if (afterGroup && Array.isArray(afterGroup[event]) && afterGroup[event].length === 0) {
        text = applyJsoncModify(text, [ANTIGRAVITY_GROUP, event], undefined, fmt);
      }
    }
  }

  if (!removedAny) return { changed: false, content: existingText };

  const afterRoot = parseJsoncObject(text, fileLabel).value;
  const afterGroup = isRecord(afterRoot[ANTIGRAVITY_GROUP]) ? afterRoot[ANTIGRAVITY_GROUP] : undefined;
  if (afterGroup) {
    const remainingKeys = Object.keys(afterGroup).filter((key) => key !== "enabled");
    if (remainingKeys.length === 0) {
      text = applyJsoncModify(text, [ANTIGRAVITY_GROUP], undefined, fmt);
    }
  }

  const finalRoot = parseJsoncObject(text, fileLabel).value;
  if (Object.keys(finalRoot).length === 0 && !hasJsoncComments(text)) {
    return { changed: true, content: null };
  }
  return { changed: true, content: text };
}

// --- Text-preserving YAML edits for `~/.config/broam/hook.yml` (Rule 9) ---

function parseHookYamlDoc(existingText: string, fileLabel: string): ReturnType<typeof parseDocument> {
  const doc = parseDocument(existingText, { keepSourceTokens: true });
  if (doc.errors.length > 0) {
    throw new Error(`${fileLabel} is not valid YAML: ${doc.errors[0]!.message}`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`${fileLabel} must hold a YAML mapping.`);
  }
  return doc;
}

function appendComment(base: string | null | undefined, extra: string | null | undefined): string | null {
  if (!extra) return base ?? null;
  if (!base) return extra;
  return `${base}\n${extra}`;
}

function deleteYamlKeyPreservingComments(doc: ReturnType<typeof parseDocument>, key: string): boolean {
  if (!isMap(doc.contents)) return false;
  const items = doc.contents.items;
  const index = items.findIndex((item) => isPair(item) && isScalar(item.key) && item.key.value === key);
  if (index === -1) return false;
  const pair = items[index]!;
  const keyComment = isScalar(pair.key) ? pair.key.commentBefore : null;
  items.splice(index, 1);
  if (keyComment) {
    const next = items[index];
    if (next && isPair(next) && isScalar(next.key)) {
      next.key.commentBefore = appendComment(keyComment, next.key.commentBefore);
    } else {
      doc.comment = appendComment(doc.comment, keyComment);
    }
  }
  return true;
}

/**
 * Updates `~/.config/broam/hook.yml` with `broam-url`, `token: { value }` (and `ca-file` when
 * given), keeping any existing comments and other settings intact.
 */
export function mergeHookYaml(
  existingText: string | null,
  input: { readonly broamUrl: string; readonly token: string; readonly caFile?: string },
  fileLabel: string,
): FileChange {
  if (existingText === null) {
    const map = new YAMLMap();
    map.set("broam-url", input.broamUrl);
    const tokenMap = new YAMLMap();
    tokenMap.set("value", input.token);
    map.set("token", tokenMap);
    if (input.caFile !== undefined) map.set("ca-file", input.caFile);
    return { changed: true, content: new Document(map).toString() };
  }

  const doc = parseHookYamlDoc(existingText, fileLabel);
  if (doc.contents === null) {
    const map = new YAMLMap();
    map.set("broam-url", input.broamUrl);
    const tokenMap = new YAMLMap();
    tokenMap.set("value", input.token);
    map.set("token", tokenMap);
    if (input.caFile !== undefined) map.set("ca-file", input.caFile);
    const fresh = new Document(map);
    fresh.commentBefore = doc.commentBefore;
    fresh.comment = doc.comment;
    const next = fresh.toString();
    return { changed: next !== existingText, content: next };
  }
  const map = doc.contents as YAMLMap;

  const setOrUpdateScalar = (key: string, value: string): void => {
    const existing = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === key);
    if (existing && isPair(existing) && isScalar(existing.value)) {
      existing.value.value = value;
    } else {
      map.set(key, new Scalar(value));
    }
  };

  setOrUpdateScalar("broam-url", input.broamUrl);
  const existingToken = map.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "token");
  if (existingToken && isPair(existingToken) && isMap(existingToken.value) && existingToken.value.items.length === 1 && existingToken.value.has("value")) {
    const valPair = existingToken.value.items[0]!;
    if (isPair(valPair) && isScalar(valPair.value)) valPair.value.value = input.token;
    else existingToken.value.set("value", new Scalar(input.token));
  } else {
    const tokenMap = new YAMLMap();
    tokenMap.set("value", input.token);
    map.set("token", tokenMap);
  }
  if (input.caFile !== undefined) setOrUpdateScalar("ca-file", input.caFile);

  const next = doc.toString();
  return { changed: next !== existingText, content: next };
}

/**
 * Removes only Broam `setup`'s own settings (`broam-url`, `token` when it holds `{ value }`, and
 * `ca-file` when no user comment is attached) from `~/.config/broam/hook.yml`. Preserves comments
 * and other settings; returns `content: null` only when nothing else remains in the file.
 */
export function removeHookYaml(existingText: string, fileLabel: string): FileChange {
  const doc = parseHookYamlDoc(existingText, fileLabel);
  if (!isMap(doc.contents)) return { changed: false, content: existingText };

  // Only treat `hook.yml` as holding `setup`'s token when `token` is a `{ value: ... }` mapping.
  const tokenPair = doc.contents.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "token");
  const isSetupToken =
    tokenPair !== undefined &&
    isPair(tokenPair) &&
    isMap(tokenPair.value) &&
    tokenPair.value.items.length === 1 &&
    tokenPair.value.has("value");
  if (!isSetupToken) return { changed: false, content: existingText };

  deleteYamlKeyPreservingComments(doc, "broam-url");
  deleteYamlKeyPreservingComments(doc, "token");

  const caPair = doc.contents.items.find((item) => isPair(item) && isScalar(item.key) && item.key.value === "ca-file");
  if (caPair && isPair(caPair)) {
    const hasOwnComment = Boolean((isScalar(caPair.key) && (caPair.key.commentBefore || caPair.key.comment)) || (isScalar(caPair.value) && caPair.value.comment));
    if (!hasOwnComment) deleteYamlKeyPreservingComments(doc, "ca-file");
  }

  const hasRemainingKeys = doc.contents.items.length > 0;
  const hasAnyComments = Boolean(doc.commentBefore || doc.comment || doc.contents.commentBefore || doc.contents.comment);
  if (!hasRemainingKeys && !hasAnyComments) return { changed: true, content: null };

  if (!hasRemainingKeys) {
    // Only comments remain: emit the preserved comments cleanly without an empty `{}` if comments exist.
    const commentLines = [doc.commentBefore, doc.contents.commentBefore, doc.contents.comment, doc.comment]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .flatMap((part) => part.split(/\r?\n/u).map((line) => `#${line}`));
    return { changed: true, content: `${commentLines.join("\n")}\n` };
  }

  return { changed: true, content: doc.toString() };
}
