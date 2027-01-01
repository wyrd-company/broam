// Checks the HTTP API that comes of docs/specifications/http-api.next.yml: what the tasks of 0.2.0 make of the definition.
// Both go once the last part of it is in http-api.openapi.yml, whose own checks are in specifications.test.mjs.
import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Validator } from "@seriousme/openapi-schema-validator";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { httpApi, isOpen, peopleActions, readYaml } from "./specifications.mjs";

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

const api = merged(httpApi(), readYaml("docs/specifications/http-api.next.yml"));
const { schemas } = api.components;
const actions = peopleActions(api);

/** The schema with every object closed and only the values there are, so that a misspelled one in an example is found. */
function closed(schema) {
  if (Array.isArray(schema)) return schema.map(closed);
  if (typeof schema !== "object" || schema === null) return schema;
  if (isOpen(schema)) return schema.anyOf[0];
  const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, ["example", "examples", "const", "enum", "default"].includes(key) ? value : closed(value)]));
  return copy.type === "object" && copy.properties !== undefined ? { additionalProperties: false, ...copy } : copy;
}
const ajv = new Ajv2020({ strict: true, strictTypes: false, allErrors: true, multipleOfPrecision: 6 });
addFormats(ajv);
ajv.addVocabulary(["x-result", "discriminator", "example"]);
ajv.addSchema({ $id: "next", $defs: JSON.parse(JSON.stringify(closed(schemas)).replaceAll("#/components/schemas/", "#/$defs/")) });
function errors(name, value) {
  const validate = ajv.getSchema(`next#/$defs/${name}`);
  return validate(value) ? [] : validate.errors.map(({ instancePath, message, params }) => `${instancePath || "/"} ${message} ${JSON.stringify(params)}`);
}
const nameOf = ({ $ref }) => $ref.split("/").at(-1);

suite("the HTTP API of 0.2.0", () => {
  test("is an OpenAPI 3.1 document", async () => {
    const { valid, errors: problems } = await new Validator().validate(structuredClone(api));
    assert.ok(valid, JSON.stringify(problems, null, 2));
  });

  test("has examples of every payload and result, and all of its examples fit", () => {
    for (const { action, payload, result } of actions) for (const part of [payload, result]) assert.notEqual(schemas[nameOf(part)].examples?.length ?? 0, 0, `${action}: ${nameOf(part)} has no example`);
    for (const [name, { examples = [] }] of Object.entries(schemas)) for (const value of examples) assert.deepEqual(errors(name, value), [], `an example of ${name}`);
  });

  test("defines everything that is used, and nothing that is not", () => {
    const used = new Set([...JSON.stringify(api).matchAll(/"#\/components\/schemas\/([^"]+)"/gu)].map(([, name]) => name));
    assert.deepEqual([...used].sort(), Object.keys(schemas).sort());
  });

  test("names the same actions in its list, its description and the plugin's declaration", () => {
    const { description } = api.paths["/v1/people"].post;
    const names = actions.map(({ action }) => action);
    const rows = description.split("| Action |")[1].split("\n").filter((line) => line.startsWith("| `"));
    assert.deepEqual(rows.flatMap((row) => [...row.split("|")[1].matchAll(/`([^`]+)`/gu)].map(([, name]) => name)).sort(), names.toSorted());
    assert.deepEqual(JSON.parse(/```json\n([\s\S]*?)```/u.exec(description)[1]).connections[0].actions, names);
  });

  test("takes a change ID with every change, and none with a read", () => {
    const reads = ["budgets", "budget", "choices", "environments", "notifications", "report", "thread", "threads", "turn.check", "shares.preview", "budget.preview", "label.preview"];
    for (const { action, payload, result } of actions) {
      assert.equal((schemas[nameOf(payload)].required ?? []).includes("change-id"), !reads.includes(action), action);
      assert.equal((schemas[nameOf(result)].required ?? []).includes("undo-until"), !reads.includes(action), action);
    }
  });

  test("has the details that each kind of notification needs", () => {
    const [{ notifications }] = schemas.NotificationList.examples;
    const kinds = schemas.Notification.properties.kind.anyOf[0].enum;
    assert.deepEqual(notifications.map(({ kind }) => kind), kinds);
    for (const { id, kind, text, since } of notifications) assert.notDeepEqual(errors("Notification", { id, kind, text, since }), [], kind);
  });
});
