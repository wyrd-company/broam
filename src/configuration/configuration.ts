import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import type { z } from "zod";

import { validator, type JsonSchema } from "../interface/definitions.ts";
import { described, isUnit, partial, settingsOf, type Setting } from "./settings.ts";

/** Where a setting came from, as a person knows it, and the folder that its relative paths start at. */
export interface Origin {
  readonly name: string;
  readonly folder: string;
}

/** Everything that is wrong with a configuration, each with the setting and where it came from. */
export class ConfigurationError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.problems = problems;
  }
}

export interface Program {
  readonly schema: JsonSchema;
  /** `BROAM` for the service, whose file `BROAM_CONFIG` names. */
  readonly prefix: string;
  /** The file for the whole machine, which is read when none is named. It can be missing. */
  readonly file: string;
  /** A file below the user's configuration folder that is read as well then, and whose values win. */
  readonly userFile?: string;
  /** Names of the environment that other programs use for the same settings, the first of them first. */
  readonly aliases: Readonly<Record<string, (value: string) => { readonly path: readonly string[]; readonly value: unknown }>>;
}

const address = (value: string) => ({ path: ["vault", "address"], value });
const token = (value: string) => ({ path: ["vault", "auth"], value: { mode: "token", token: { value } } });
/** What other programs call the settings of an OpenBao server. */
export const VAULT_ALIASES: Program["aliases"] = { BAO_ADDR: address, VAULT_ADDR: address, BAO_TOKEN: token, VAULT_TOKEN: token };

export interface Given {
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The working folder. */
  readonly folder: string;
  readonly home: string;
}

interface Source {
  readonly values: Record<string, unknown>;
  readonly originOf: (path: readonly PropertyKey[]) => Origin;
}

export interface Loaded<Value> {
  readonly value: Value;
  /** Where a setting was set. */
  readonly originOf: (path: readonly string[]) => Origin;
}

const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function put(values: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let at = values;
  for (const name of path.slice(0, -1)) at = (at[name] ??= {}) as Record<string, unknown>;
  at[path.at(-1)!] = value;
}

/** What is wrong by a schema, in words: where, and what was expected. */
function problemsOf(schema: JsonSchema, issues: readonly z.core.$ZodIssue[], originOf: Source["originOf"]): string[] {
  return issues.flatMap((issue) => {
    const about = described(schema, issue.path);
    const example = Array.isArray(about["examples"]) ? ` For example ${String(about["examples"][0])}` : "";
    const expected = about.description === undefined ? "" : ` ${about.description}`;
    const say = (path: readonly PropertyKey[], text: string): string => `${originOf(path).name}${path.length === 0 ? "" : `, ${path.join(".")}`}: ${text}`;
    if (issue.code === "unrecognized_keys") return issue.keys.map((key) => say(issue.path, `there is no setting "${key}" here.`));
    if (issue.code === "invalid_type" && issue.input === undefined && /undefined/u.test(issue.message)) return [say(issue.path, `is missing.${expected}`)];
    if (issue.code === "invalid_union") {
      const missing = issue.errors.length > 0 && issue.errors.every((errors) => errors.some((error) => error.path.length === 0 && /undefined/u.test(error.message)));
      return [say(issue.path, missing ? `is missing.${expected}` : `is not as it has to be. ${typeof about["form"] === "string" ? about["form"] : about.description}`)];
    }
    if (issue.code === "invalid_value") return [say(issue.path, `has to be ${issue.values.map(String).join(", ")}.${expected}`)];
    return [say(issue.path, `is not as it has to be.${expected}${example}`)];
  });
}

/** Reads the settings of a program from its file, the environment and its flags, from the lowest to the highest. */
export function load<Value>(program: Program, given: Given): Loaded<Value> {
  const { schema, prefix } = program;
  const settings = settingsOf(schema, prefix);
  const files = fileSources(program, given, flagsOf(settings, given));
  const sources = [...files, environmentSource(program, settings, given), flagSource(settings, given)].filter((source) => source !== null);

  const alone = validator(partial(schema));
  const problems = sources.flatMap(({ values, originOf }) => problemsOf(schema, alone.safeParse(values).error?.issues ?? [], originOf));
  if (problems.length > 0) throw new ConfigurationError(problems);

  const merged: Record<string, unknown> = {};
  const origins = new Map<string, Origin>();
  let vaultOfSignIn: unknown;
  for (const { values, originOf } of sources) {
    const merge = (into: Record<string, unknown>, from: Record<string, unknown>, path: readonly string[]): void => {
      for (const [name, value] of Object.entries(from)) {
        const at = [...path, name];
        if (isMapping(value) && !isUnit(schema, at)) merge((into[name] ??= {}) as Record<string, unknown>, value, at);
        else {
          into[name] = absolute(at, value, originOf(at).folder, given.home);
          origins.set(at.join("."), originOf(at));
        }
      }
    };
    merge(merged, values, []);
    // A sign-in is for the server that was in effect where it was set, so that it is never sent to another.
    if (isMapping(values["vault"]) && "auth" in values["vault"]) vaultOfSignIn = (merged["vault"] as Record<string, unknown>)["address"];
  }
  const vault = merged["vault"];
  if (isMapping(vault) && vault["auth"] !== undefined && vault["address"] !== vaultOfSignIn) delete vault["auth"];

  const last = files.at(-1)?.originOf([]) ?? { name: usualFiles(program, given).at(-1)!, folder: given.folder };
  const originOf = (path: readonly PropertyKey[]): Origin => {
    for (let length = path.length; length > 0; length--) {
      const origin = origins.get(path.slice(0, length).join("."));
      if (origin !== undefined) return origin;
    }
    return last;
  };
  const whole = validator<Value>(schema).safeParse(merged);
  if (!whole.success) throw new ConfigurationError(problemsOf(schema, whole.error.issues, originOf));
  return { value: whole.data, originOf };
}

/** The settings that hold a path. */
const PATHS = ["file", "ca-file", "state-dir"];

/** Relative paths start where the setting was written, and `~/` at the home folder. */
function absolute(path: readonly string[], value: unknown, folder: string, home: string): unknown {
  const expand = (text: string): string => (text.startsWith("~/") ? join(home, text.slice(2)) : isAbsolute(text) ? text : resolve(folder, text));
  const walk = (at: readonly string[], part: unknown): unknown => {
    if (isMapping(part)) return Object.fromEntries(Object.entries(part).map(([name, one]) => [name, walk([...at, name], one)]));
    if (typeof part === "string" && part.startsWith("unix://")) return `unix://${expand(part.slice("unix://".length))}`;
    if (typeof part === "string" && PATHS.includes(at.at(-1)!)) return expand(part);
    // The helper itself can be named by a path. A bare name is looked up in PATH.
    if (Array.isArray(part) && at.at(-1) === "command" && String(part[0]).includes("/")) return [expand(String(part[0])), ...part.slice(1)];
    return part;
  };
  return walk(path, value);
}

function flagsOf(settings: readonly Setting[], given: Given): Record<string, string | undefined> {
  const options = Object.fromEntries(settings.flatMap(({ flag }) => (flag === null ? [] : [[flag, { type: "string" as const }]])));
  try {
    return parseArgs({ args: [...given.arguments], options: { ...options, config: { type: "string", short: "c" } }, strict: true, allowPositionals: false }).values as Record<string, string | undefined>;
  } catch (error) {
    throw new ConfigurationError([(error as Error).message]);
  }
}

/** The files that are read when none is named, the one whose values win last. */
function usualFiles({ file, userFile }: Program, { environment, home }: Pick<Given, "environment" | "home">): string[] {
  if (userFile === undefined) return [file];
  const own = environment["XDG_CONFIG_HOME"] ?? "";
  return [file, join(isAbsolute(own) ? own : join(home, ".config"), userFile)];
}

function fileSources(program: Program, given: Given, flags: Record<string, string | undefined>): Source[] {
  const named = flags["config"] ?? given.environment[`${program.prefix}_CONFIG`];
  return named === undefined ? usualFiles(program, given).flatMap((file) => fileSource(file, false) ?? []) : [fileSource(resolve(given.folder, named), true)!];
}

/** Formats a YAML syntax error using only file, line number, and error code — never echoing file source text that may contain secrets. */
export function formatYamlParseError(file: string, error: unknown): string {
  const err = error as { readonly code?: unknown; readonly linePos?: readonly { readonly line?: unknown }[] };
  const line = Array.isArray(err?.linePos) && typeof err.linePos[0]?.line === "number" ? err.linePos[0].line : undefined;
  const code = typeof err?.code === "string" ? err.code : "syntax error";
  return line !== undefined ? `${file} is not YAML that Broam can read (line ${line}: ${code}).` : `${file} is not YAML that Broam can read (${code}).`;
}

function fileSource(file: string, isNamed: boolean): Source | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (!isNamed && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ConfigurationError([`${file} cannot be read (${(error as NodeJS.ErrnoException).code}).`]);
  }
  const origin = { name: file, folder: dirname(file) };
  let values: unknown;
  try {
    values = parse(text) ?? {};
  } catch (error) {
    throw new ConfigurationError([formatYamlParseError(file, error)]);
  }
  if (!isMapping(values)) {
    throw new ConfigurationError([`${file} is not YAML that Broam can read (it has to hold settings by their names).`]);
  }
  return { values, originOf: () => origin };
}

/** Settings that are given one by one, each under a name of its own. */
function namedSource(given: readonly { readonly name: string; readonly path: readonly string[]; readonly value: unknown }[], folder: string): Source | null {
  if (given.length === 0) return null;
  const values: Record<string, unknown> = {};
  for (const { path, value } of given) put(values, path, value);
  const nameOf = (path: readonly PropertyKey[]): string => given.filter((one) => path.every((name, index) => index >= one.path.length || one.path[index] === name)).map(({ name }) => name).join(" and ");
  return { values, originOf: (path) => ({ name: nameOf(path), folder }) };
}

function valueOf({ isList, isSwitch }: Setting, name: string, text: string): unknown {
  if (isSwitch) return text === "true" ? true : text;
  if (!isList) return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigurationError([`${name}: has to be a JSON array, such as ["command", "argument"].`]);
  }
}

function environmentSource({ aliases }: Program, settings: readonly Setting[], { environment, folder }: Given): Source | null {
  const own = settings.flatMap((setting) => {
    const text = environment[setting.variable];
    return text === undefined ? [] : [{ name: setting.variable, path: setting.path, value: valueOf(setting, setting.variable, text) }];
  });
  for (const [name, read] of Object.entries(aliases)) {
    const text = environment[name];
    if (text === undefined) continue;
    const { path, value } = read(text);
    if (!own.some((one) => path.every((part, index) => one.path[index] === part))) own.push({ name, path, value });
  }
  return namedSource(own, folder);
}

function flagSource(settings: readonly Setting[], given: Given): Source | null {
  const flags = flagsOf(settings, given);
  return namedSource(settings.flatMap((setting) => {
    const text = setting.flag === null ? undefined : flags[setting.flag];
    return text === undefined ? [] : [{ name: `--${setting.flag}`, path: setting.path, value: valueOf(setting, `--${setting.flag}`, text) }];
  }), given.folder);
}
