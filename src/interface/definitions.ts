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

export const validator = <Value>(schema: JsonSchema): z.ZodType<Value> => z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<Value>;

let api: { readonly components: { readonly schemas: Readonly<Record<string, JsonSchema>> } } | undefined;
const schemas = (): Readonly<Record<string, JsonSchema>> => (api ??= parse(read("http-api.openapi.yml")) as NonNullable<typeof api>).components.schemas;

/** Checks the payload of each action that a person can call, by the action. */
export const payloadValidators = (): ReadonlyMap<string, z.ZodType> =>
  new Map(schemas()["PeopleCall"]!.oneOf!.map(({ properties }) => [properties!["action"]!["const"] as string, apiValidator(properties!["payload"]!.$ref!.split("/").at(-1)!)]));

/** Checks a value against a schema of the HTTP API, by the schema's name. A member that the schema does not know passes. */
export function apiValidator<Value>(name: string): z.ZodType<Value> {
  const $defs = JSON.parse(JSON.stringify(schemas()).replaceAll("#/components/schemas/", "#/$defs/")) as Record<string, JsonSchema>;
  return validator<Value>({ $schema: "https://json-schema.org/draft/2020-12/schema", $ref: `#/$defs/${name}`, $defs });
}
