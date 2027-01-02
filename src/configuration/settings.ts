import type { JsonSchema } from "../interface/definitions.ts";

/** One value that a person can set, with the names that it has outside the file. */
export interface Setting {
  readonly path: readonly string[];
  readonly variable: string;
  /** `null` for what may not stand on a command line, which every user of the machine can read. */
  readonly flag: string | null;
  readonly isList: boolean;
  readonly isSwitch: boolean;
}

/** The schema that a reference leads to, with what stands beside the reference. `form` is what the first says of every value like it. */
function target({ $ref, ...beside }: JsonSchema, root: JsonSchema): JsonSchema {
  const shared = $ref === undefined ? undefined : root.$defs?.[$ref.split("/").at(-1)!];
  return shared === undefined ? beside : { ...shared, form: shared.description, ...beside };
}

/** Every setting that a schema has, but for a list of objects and a mapping with names of its own, which are in the file alone. */
export function settingsOf(schema: JsonSchema, prefix: string): Setting[] {
  const found = new Map<string, Setting>();
  const walk = (part: JsonSchema, path: readonly string[]): void => {
    const full = target(part, schema);
    for (const choice of full.oneOf?.map((one) => target(one, schema)) ?? [full]) {
      if (choice.properties !== undefined) for (const [name, property] of Object.entries(choice.properties)) walk(property, [...path, name]);
      else if (choice.type === "object") continue;
      else if (choice.type !== "array" || target(choice.items!, schema).type === "string") {
        const name = path.join("-");
        found.set(name, { path, variable: `${prefix}_${name.replaceAll("-", "_").toUpperCase()}`, flag: path.at(-1) === "value" ? null : name, isList: choice.type === "array", isSwitch: typeof choice["const"] === "boolean" });
      }
    }
  };
  walk(schema, []);
  return [...found.values()];
}

/** What a schema says of the setting at a path, as far as the path goes in it. */
export function described(schema: JsonSchema, path: readonly PropertyKey[]): JsonSchema {
  let at: JsonSchema = schema;
  for (const name of path) {
    const full = target(at, schema);
    const next = typeof name === "number" ? full.items : (full.oneOf?.map((one) => target(one, schema)) ?? [full]).map(({ properties }) => properties?.[String(name)]).find((one) => one !== undefined);
    if (next === undefined) return at;
    at = next;
  }
  return target(at, schema);
}

/** The settings that hold one value although they are mappings: a higher source replaces them whole. */
export const isUnit = (schema: JsonSchema, path: readonly string[]): boolean => described(schema, path).oneOf !== undefined;

/** The schema for one source alone, in which anything may be missing but a part of a value that is replaced whole. */
export function partial(schema: JsonSchema): JsonSchema {
  const optional = (part: JsonSchema): JsonSchema => {
    if (part.$ref === "#/$defs/VaultServer") return { ...optional(target(part, schema)) };
    if (part.properties === undefined) return part;
    const { required: _, anyOf: __, ...rest } = part;
    return { ...rest, properties: Object.fromEntries(Object.entries(part.properties).map(([name, property]) => [name, optional(property)])) };
  };
  return optional(schema);
}
