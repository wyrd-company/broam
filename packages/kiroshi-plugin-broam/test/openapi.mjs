// OpenAPI contract validator shared by the plugin's interface tests and browser/unit test stand-ins.
// Reads docs/specifications/http-api.openapi.yml directly so any drift between the plugin,
// its test stand-ins, and Broam's HTTP API fails immediately.
import { existsSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { httpApi, isOpen, peopleActions, readYaml, ROOT } from "../../../scripts/specifications.mjs";

/** A JSON merge patch, as RFC 7386 defines it. */
function merged(target, patch) {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return patch;
  const result = typeof target === "object" && target !== null && !Array.isArray(target) ? { ...target } : {};
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) delete result[name];
    else result[name] = merged(result[name], value);
  }
  return result;
}

const next = "docs/specifications/http-api.next.yml";
const api = existsSync(ROOT + next) ? merged(httpApi(), readYaml(next)) : httpApi();

function closed(schema) {
  if (Array.isArray(schema)) return schema.map(closed);
  if (typeof schema !== "object" || schema === null) return schema;
  if (isOpen(schema)) return schema.anyOf[0];
  const copy = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => [key, ["example", "examples", "const", "enum", "default"].includes(key) ? value : closed(value)]),
  );
  return copy.type === "object" && copy.properties !== undefined ? { additionalProperties: false, ...copy } : copy;
}

const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true, multipleOfPrecision: 6 });
addFormats(ajv);
ajv.addVocabulary(["x-result", "discriminator", "example"]);

const rebased = (schema, base) => JSON.parse(JSON.stringify(schema).replaceAll("#/components/schemas/", `${base}#/$defs/`));
ajv.addSchema({ $id: "http-api", $defs: rebased(closed(api.components.schemas), "") });
ajv.addSchema({ $id: "http-api-as-read", $defs: rebased(api.components.schemas, "") });

const ACTIONS = peopleActions(api);
export const SPEC_API = api;
export const SPEC_ACTIONS = Object.freeze(ACTIONS.map(({ action }) => action));

const actionMap = new Map();
for (const { action, payload, result } of ACTIONS) {
  actionMap.set(action, {
    validatePayload: ajv.compile(rebased(closed(payload), "http-api")),
    validateResult: ajv.compile(rebased(closed(result), "http-api")),
    payloadRef: payload.$ref,
    resultRef: result.$ref,
  });
}

const validateRefusalClosed = ajv.compile({ $ref: "http-api#/$defs/Refusal" });
const validateRefusalOpen = ajv.compile({ $ref: "http-api-as-read#/$defs/Refusal" });

function formatErrors(errors) {
  return (errors ?? []).map(({ instancePath, message, params }) => `${instancePath || "/"} ${message} ${JSON.stringify(params)}`).join("; ");
}

export function getSpecPluginDeclaration() {
  const [, block] = /```json\n([\s\S]*?)```/u.exec(api.paths["/v1/people"].post.description);
  return JSON.parse(block);
}

export function getSpecEnums() {
  const s = api.components.schemas;
  return {
    refusalCodes: new Set(s.Refusal.properties.code.anyOf[0].enum),
    gateStates: new Set(s.GateState.enum),
    codingAgentStates: new Set(s.CodingAgentState.properties.state.enum),
    heldThreadStates: new Set(s.HeldThread.properties.state.enum),
    threadViewStates: new Set(s.ThreadView.properties.state.enum),
    overrideStates: new Set(s.Override.properties.state.enum),
    readyItemStates: new Set(s.ReadyItem.properties.state.enum),
    blockerKinds: new Set(s.Blocker.properties.kind.anyOf[0].enum),
    labelSources: new Set(s.LabelSource.enum),
    needStates: new Set(s.Need.oneOf.map(({ $ref }) => s[$ref.split("/").at(-1)].properties.state.const)),
    shareTargetKinds: new Set(s.ShareTarget.oneOf.map((branch) => branch.properties.kind.const)),
    sourceKinds: new Set(s.Source.oneOf.map(({ $ref }) => s[$ref.split("/").at(-1)].properties.kind.const)),
    readyItemKinds: new Set(s.ReadyWork.oneOf.map(({ $ref }) => s[$ref.split("/").at(-1)].properties.kind.const)),
    answerEnvelopeKeys: new Set(s.PeopleAnswer.oneOf.flatMap((branch) => branch.required)),
  };
}

export class OpenApiContractError extends Error {
  constructor(message) {
    super(message);
    this.name = "OpenApiContractError";
  }
}

/** Validates an outgoing `POST /v1/people` action payload against `docs/specifications/http-api.openapi.yml`. */
export function validatePeoplePayload(action, payload) {
  const entry = actionMap.get(action);
  if (!entry) {
    throw new OpenApiContractError(`OpenAPI spec has no /v1/people action ${JSON.stringify(action)}.`);
  }
  if (!entry.validatePayload(payload)) {
    throw new OpenApiContractError(`Action ${JSON.stringify(action)} payload does not fit ${entry.payloadRef}: ${formatErrors(entry.validatePayload.errors)}`);
  }
}

/** Validates a stand-in `POST /v1/people` answer (`{ result }` or `{ refused }`) against `docs/specifications/http-api.openapi.yml`. */
export function validatePeopleAnswer(action, body, { allowOpenRefusalCode = false } = {}) {
  const entry = actionMap.get(action);
  if (!entry) {
    throw new OpenApiContractError(`OpenAPI spec has no /v1/people action ${JSON.stringify(action)}.`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new OpenApiContractError(`Action ${JSON.stringify(action)} answer must be a plain object.`);
  }
  const hasResult = Object.hasOwn(body, "result");
  const hasRefused = Object.hasOwn(body, "refused");
  if (hasResult === hasRefused || Object.keys(body).length !== 1) {
    throw new OpenApiContractError(`Action ${JSON.stringify(action)} answer must contain exactly one of "result" or "refused", got keys: ${Object.keys(body).join(", ")}`);
  }
  if (hasResult) {
    if (!entry.validateResult(body.result)) {
      throw new OpenApiContractError(`Action ${JSON.stringify(action)} stand-in result does not fit ${entry.resultRef}: ${formatErrors(entry.validateResult.errors)}`);
    }
  } else {
    const validator = allowOpenRefusalCode ? validateRefusalOpen : validateRefusalClosed;
    if (!validator(body.refused)) {
      throw new OpenApiContractError(`Action ${JSON.stringify(action)} stand-in refusal does not fit Refusal: ${formatErrors(validator.errors)}`);
    }
  }
}
