import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

type Json = Record<string, any>;

/** The definition with every object closed and only the values there are, because Broam may not say what it does not define. */
function closed(schema: any): any {
  if (Array.isArray(schema)) return schema.map(closed);
  if (typeof schema !== "object" || schema === null) return schema;
  if (schema.anyOf?.length === 2 && schema.anyOf[0].enum !== undefined && schema.anyOf[1].type === "string") return schema.anyOf[0];
  const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, ["example", "examples", "const", "enum", "default"].includes(key) ? value : closed(value)]));
  return copy["type"] === "object" && copy["properties"] !== undefined ? { additionalProperties: false, ...copy } : copy;
}
/** The checks by the definitions in one folder, `http-api.openapi.yml` and `gate-events.schema.v1.json`. */
export function checksOf(folder: string) {
  const read = (name: string): string => readFileSync(new URL(`${folder}/${name}`, import.meta.url), "utf8");
  const api = parse(read("http-api.openapi.yml")) as Json;
  const gateEventsSchema = JSON.parse(read("gate-events.schema.v1.json")) as Json;
  const ajv = new Ajv2020({ strict: false, allErrors: true, multipleOfPrecision: 6 });
  (addFormats as unknown as (ajv: Ajv2020) => void)(ajv);
  const rebased = (schema: Json): Json => JSON.parse(JSON.stringify(closed(schema)).replaceAll("#/components/schemas/", "api#/$defs/")) as Json;
  ajv.addSchema({ $id: "api", $defs: JSON.parse(JSON.stringify(closed(api["components"].schemas)).replaceAll("#/components/schemas/", "#/$defs/")) as Json });
  const validateGateEvent = ajv.compile(closed({ ...gateEventsSchema, oneOf: ["GateEvent", "GateRemovedEvent", "ReadyEvent", "ResetEvent"].map((name) => ({ $ref: `#/$defs/${name}` })) }));
  const resolve = (part: Json): Json => (part["$ref"] === undefined ? part : (part["$ref"] as string).split("/").slice(1).reduce((at, name) => at[name], api));

  /** Fails when an event fits none that this version knows of in `gate-events.schema.v1.json`. */
  function assertGateEvent(event: unknown): void {
    assert.ok(validateGateEvent(event), `Event: ${validateGateEvent.errors?.map(({ instancePath, message, params }) => `${instancePath} ${message} ${JSON.stringify(params)}`).join("\n")}`);
  }

  /** Fails when an answer is not as the definition has it for its operation. */
  function assertDefined(method: string, path: string, status: number, body: unknown): void {
    const response = api["paths"][path]?.[method.toLowerCase()]?.responses[status];
    assert.ok(response, `${method} ${path} has no answer ${status}`);
    assertFits(resolve(response)["content"]["application/json"].schema, body, `${method} ${path} ${status}`);
  }

  /** Fails when what Broam is sent is not as the definition has it for its operation. */
  function assertRequest(method: string, path: string, body: unknown): void {
    assertFits(api["paths"][path][method.toLowerCase()].requestBody.content["application/json"].schema, body, `${method} ${path}`);
  }

  /** Fails when what an action gave is not as the definition has it. */
  function assertResult(action: string, result: unknown): void {
    const call = api["components"].schemas.PeopleCall.oneOf.find((one: Json) => one["properties"].action.const === action);
    assertFits(call["x-result"], result, action);
  }

  function assertFits(schema: Json, value: unknown, what: string): void {
    const validate = ajv.compile(rebased(schema));
    assert.ok(validate(value), `${what}: ${validate.errors?.map(({ instancePath, message, params }) => `${instancePath} ${message} ${JSON.stringify(params)}`).join("\n")}`);
  }

  /** Fails when a value does not fit a schema, by its name. */
  const assertFitsSchema = (name: string, value: unknown): void => assertFits({ $ref: `#/components/schemas/${name}` }, value, name);

  return { assertGateEvent, assertDefined, assertRequest, assertResult, assertFitsSchema };
}

export const { assertGateEvent, assertDefined, assertRequest, assertResult, assertFitsSchema } = checksOf("../docs/specifications");
