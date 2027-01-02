// The definitions in docs/specifications/, as the programs check what they are given against them.
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

import hook from "../../docs/specifications/configuration.hook.schema.v1.json" with { type: "json" };

export interface JsonSchema {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly oneOf?: readonly JsonSchema[];
  readonly items?: JsonSchema;
  readonly [keyword: string]: unknown;
}

const read = (name: string): string => readFileSync(new URL(`../../docs/specifications/${name}`, import.meta.url), "utf8");

export const serviceConfiguration = (): JsonSchema => JSON.parse(read("configuration.service.schema.v1.json")) as JsonSchema;

/** It is imported and not read, because the hook command is one file. */
export const hookConfiguration = (): JsonSchema => hook as JsonSchema;

const PRESENT: JsonSchema = { type: ["string", "number", "boolean", "object", "array", "null"] };

/** Removes `if`/`then`/`else` (which Zod's JSON Schema converter rejects), turns boolean `true` property schemas into `PRESENT`, and says that a part with `required` or `properties` is an object, without which the converter takes no notice of it. */
function stripConditionals(node: unknown, isSchema = true): unknown {
  if (isSchema && node === true) return PRESENT;
  if (Array.isArray(node)) return node.map((item) => stripConditionals(item, isSchema));
  if (node === null || typeof node !== "object") return node;
  const isObject = isSchema && ("required" in node || "properties" in node) && !("type" in node);
  return Object.fromEntries(
    Object.entries(isObject ? { type: "object", ...node } : node)
      .filter(([key]) => !(isSchema && (key === "if" || key === "then" || key === "else")))
      .map(([key, value]) => {
        if (isSchema && (key === "properties" || key === "$defs") && value !== null && typeof value === "object" && !Array.isArray(value)) {
          return [key, Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, stripConditionals(sub, true)]))];
        }
        const childIsSchema = isSchema && (key === "items" || key === "additionalProperties" || key === "oneOf" || key === "anyOf" || key === "allOf" || key === "not");
        return [key, stripConditionals(value, childIsSchema)];
      }),
  );
}

/** Converts a JSON Schema object (including top-level `if`/`then`/`else`) into a Zod validator. */
export function validator<Value>(schema: JsonSchema): z.ZodType<Value> {
  const base = z.fromJSONSchema(stripConditionals(schema) as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<Value>;
  const root = schema.$ref?.startsWith("#/$defs/") ? schema.$defs?.[schema.$ref.slice("#/$defs/".length)] : schema;
  if (root === undefined || root["if"] === undefined) return base;
  const defs = schema.$defs === undefined ? {} : { $defs: stripConditionals(schema.$defs) as Readonly<Record<string, JsonSchema>> };
  const branch = (part: unknown): z.ZodType => validator({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", ...(part as JsonSchema), ...defs });
  const when = branch(root["if"]);
  const thenBranch = root["then"] === undefined ? null : branch(root["then"]);
  const elseBranch = root["else"] === undefined ? null : branch(root["else"]);
  return base.superRefine((value, context) => {
    const target = when.safeParse(value).success ? thenBranch : elseBranch;
    if (target === null) return;
    const checked = target.safeParse(value);
    if (!checked.success) {
      for (const issue of checked.error.issues) context.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  });
}

/** The validators of one OpenAPI document, which is read when the first of them is asked for. */
export function apiValidators(text: () => string) {
  let api: { readonly components: { readonly schemas: Readonly<Record<string, JsonSchema>> } } | undefined;
  const schemas = (): Readonly<Record<string, JsonSchema>> => (api ??= parse(text()) as NonNullable<typeof api>).components.schemas;

  /** Checks a value against a schema of the HTTP API, by the schema's name. A member that the schema does not know passes. */
  function apiValidator<Value>(name: string): z.ZodType<Value> {
    const $defs = JSON.parse(JSON.stringify(schemas()).replaceAll("#/components/schemas/", "#/$defs/")) as Record<string, JsonSchema>;
    return validator<Value>({ $schema: "https://json-schema.org/draft/2020-12/schema", $ref: `#/$defs/${name}`, $defs });
  }

  /** Checks the payload of each action that a person can call, by the action. */
  const payloadValidators = (): ReadonlyMap<string, z.ZodType> =>
    new Map(schemas()["PeopleCall"]!.oneOf!.map(({ properties }) => [properties!["action"]!["const"] as string, apiValidator(properties!["payload"]!.$ref!.split("/").at(-1)!)]));

  return { apiValidator, payloadValidators };
}

export const { apiValidator, payloadValidators } = apiValidators(() => read("http-api.openapi.yml"));
