import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { Validator } from "@seriousme/openapi-schema-validator";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { apiValidator, payloadValidators } from "../src/interface/definitions.ts";
import { isKnownEvent } from "../src/interface/gate-events.ts";
import { assertDefined, assertGateEvent, assertRequest, assertResult } from "../tests/definition.ts";
import { agentTools, gateEvents, hookConfiguration, httpApi, isOpen, peopleActions, read, readYaml, ROOT, serviceConfiguration } from "./specifications.mjs";

const api = httpApi();
const events = gateEvents();
const service = serviceConfiguration();
const hook = hookConfiguration();

/**
 * The schema with every object closed, and every list of values that can grow. A definition lets a
 * reader take a member or a value that came later, so a misspelled one in an example would pass there.
 */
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
/** A schema of the API, with its references leading into the schemas that are kept under a name below. */
const rebased = (schema, base) => JSON.parse(JSON.stringify(schema).replaceAll("#/components/schemas/", `${base}#/$defs/`));
ajv.addSchema({ $id: "http-api", $defs: rebased(closed(api.components.schemas), "") });
ajv.addSchema({ $id: "http-api-as-read", $defs: rebased(api.components.schemas, "") });

/** What is wrong with a value, by a schema. */
function errors(schema, value) {
  const validate = ajv.compile(schema);
  return validate(value) ? [] : validate.errors.map(({ instancePath, message, params }) => `${instancePath || "/"} ${message} ${JSON.stringify(params)}`);
}
const fits = (schema, value, what) => assert.deepEqual(errors(schema, value), [], what);
const httpSchema = (name) => ({ $ref: `http-api#/$defs/${name}` });
/** The schema as a reader has it, who takes what came later. */
const asRead = (name) => ({ $ref: `http-api-as-read#/$defs/${name}` });
const { $id: _eventsId, ...eventSchema } = closed(events);

const resolve = (part) => (part?.$ref === undefined ? part : part.$ref.split("/").slice(1).reduce((at, key) => at[key], api));
/** The example or the examples of a media type or a parameter, by name. A media type without its own has those of its schema. */
function examplesOf({ example, examples = {}, schema }) {
  const own = [...(example === undefined ? [] : [["example", example]]), ...Object.entries(examples).map(([name, { value }]) => [name, value])];
  return own.length > 0 ? own : (resolve(schema).examples ?? []).map((value, index) => [`example ${index} of its schema`, value]);
}

/** Every body that the API describes: where it is, and its media type. */
function bodies() {
  const found = [];
  const add = (where, part) => {
    for (const [type, media] of Object.entries(resolve(part).content ?? {})) found.push({ where: `${where} ${type}`, media });
  };
  for (const [path, item] of Object.entries(api.paths)) {
    for (const [method, operation] of Object.entries(item).filter(([key]) => key !== "parameters")) {
      if (operation.requestBody) add(`${method} ${path} request`, operation.requestBody);
      for (const [status, response] of Object.entries(operation.responses)) add(`${method} ${path} ${status}`, response);
    }
  }
  return found;
}

const schemas = Object.entries(api.components.schemas);
const actions = peopleActions(api);
const eventKinds = [...events.$defs.KnownEvent.oneOf, events.oneOf[1]].map(({ $ref }) => [$ref.split("/").at(-1), events.$defs[$ref.split("/").at(-1)]]);
const settings = {
  "docs/user/examples/config.yml": service,
  "docs/user/examples/config-minimal.yml": service,
  "docs/user/examples/hook.yml": hook,
};

suite("the HTTP API", () => {
  test("is an OpenAPI 3.1 document", async () => {
    const { valid, errors: problems } = await new Validator().validate(httpApi());
    assert.ok(valid, JSON.stringify(problems, null, 2));
  });

  test("shows an example of every request and every answer, and each fits its schema", () => {
    for (const { where, media } of bodies()) {
      const examples = examplesOf(media);
      assert.notEqual(examples.length, 0, `${where} has no example`);
      for (const [name, value] of examples) fits(rebased(closed(media.schema), "http-api"), value, `${where}, ${name}`);
    }
  });

  test("shows an example of every parameter, and it fits", () => {
    const parameters = Object.entries(api.paths).flatMap(([path, item]) => [...(item.parameters ?? []), ...Object.values(item).flatMap((operation) => operation.parameters ?? [])].map((parameter) => [`${path} ${parameter.name}`, parameter]));
    assert.notEqual(parameters.length, 0);
    for (const [where, { schema, example }] of parameters) {
      assert.notEqual(example, undefined, `${where} has no example`);
      for (const value of [example, schema.default].filter((value) => value !== undefined)) fits(rebased(closed(schema), "http-api"), value, where);
    }
  });

  test("shows answers to a person that are what their action gives", () => {
    const answers = examplesOf(api.components.responses.PeopleAnswer.content["application/json"]).filter(([, { result }]) => result !== undefined);
    assert.notEqual(answers.length, 0);
    for (const [name, { result }] of answers) {
      const action = actions.find((one) => one.action === name);
      assert.ok(action, `${name} is no action, so nothing says what its result is`);
      fits(rebased(closed(action.result), "http-api"), result, name);
    }
  });

  test("shows an example of what every action takes and gives", () => {
    for (const { action, payload, result } of actions) {
      for (const part of [payload, result]) assert.notEqual(resolve(part).examples?.length ?? 0, 0, `${action}: ${part.$ref} has no example`);
    }
  });

  test("has examples in its schemas that fit them", () => {
    for (const [name, { examples = [] }] of schemas) for (const value of examples) fits(httpSchema(name), value, `an example of ${name}`);
  });

  test("defines nothing that nothing uses", () => {
    const text = JSON.stringify(api);
    for (const [name] of schemas) assert.ok(text.includes(`"#/components/schemas/${name}"`), `nothing uses ${name}`);
  });

  test("names every action of a person in its description, and no other", () => {
    const rows = api.paths["/v1/people"].post.description.split("| Action |")[1].split("\n").filter((line) => line.startsWith("| `"));
    const named = rows.flatMap((row) => [...row.split("|")[1].matchAll(/`([^`]+)`/gu)].map((match) => match[1]));
    assert.deepEqual(named.sort(), actions.map(({ action }) => action).sort());
  });

  test("gives the plugin a declaration with every action", () => {
    const [, block] = /```json\n([\s\S]*?)```/u.exec(api.paths["/v1/people"].post.description);
    const { pluginId, uses, connections, backend } = JSON.parse(block);
    const { connection, caller } = api.components.schemas.SignedCall.properties;
    const [{ name, actions: declared, ...rest }] = connections;
    assert.deepEqual(declared, actions.map(({ action }) => action));
    assert.deepEqual([`${pluginId}.${name}`, pluginId, uses], [connection.const, caller.properties.pluginId.const, [`connection.call:${connection.const}`]]);
    assert.deepEqual([rest.credential, rest.signed, rest.personOnly, rest.controllerOnly, backend.backendContract], [false, true, true, true, "1.6"]);
  });

  test("takes a change ID with every change, and none with a read", () => {
    const reads = ["budgets", "budget", "choices", "threads", "thread", "turn.check", "change-sets", "change-set.preview", "notifications", "report", "audit", "environments"];
    for (const { action, payload, result } of actions) {
      assert.equal((resolve(payload).required ?? []).includes("change-id"), !reads.includes(action), action);
      assert.equal((resolve(result).required ?? []).includes("undo-until"), !reads.includes(action), action);
    }
  });

  test("takes the same calls of Kiroshi at / as at /v1/people, beside the page of the web interface", () => {
    const { operationId, summary, description, ...there } = api.paths["/"].post;
    const { operationId: _id, summary: _summary, description: _description, ...people } = api.paths["/v1/people"].post;
    assert.deepEqual(there, people);
    assert.deepEqual(Object.keys(api.paths["/"]), ["get", "post"]);
  });
});

suite("the tools of coding agents", () => {
  const { $defs: tools, description } = agentTools();
  const parts = ({ title, description: about, "x-annotations": hints, "x-examples": examples, ...input }) => ({ title, about, hints, examples, input });
  // Claude Code shows this much of what a server says of itself and of a tool.
  const SHOWN = 2048;

  test("say what an agent has to know, within what it is shown", () => {
    assert.ok(description.length > 0 && description.length <= SHOWN, `${description.length}`);
    for (const [name, tool] of Object.entries(tools)) {
      const { title, about, hints } = parts(tool);
      assert.match(name, /^[a-z]+(?:_[a-z]+)*$/u);
      assert.ok(title.length > 0 && about.length > 0 && about.length <= SHOWN, name);
      assert.equal(typeof hints.readOnlyHint, "boolean", name);
      assert.ok(hints.readOnlyHint || typeof hints.destructiveHint === "boolean", `${name} says whether it takes something away`);
    }
  });

  test("take an object without references, which every coding agent can pass on", () => {
    for (const [name, tool] of Object.entries(tools)) {
      const { input } = parts(tool);
      assert.equal(input.type, "object", name);
      assert.ok(!/"\$ref"|"\$defs"|"(?:one|any|all)Of"/u.test(JSON.stringify(input)), name);
      assert.ok(Object.keys(input).every((key) => !key.startsWith("x-")), name);
      for (const [member, { description: said, enum: values }] of Object.entries(input.properties)) assert.ok(said !== undefined || values !== undefined, `${name}.${member} says what it is`);
      ajv.compile(input);
    }
  });

  test("have examples whose arguments fit, each with an answer in words", () => {
    for (const [name, tool] of Object.entries(tools)) {
      const { examples, input } = parts(tool);
      assert.ok(examples.length > 0, name);
      assert.equal(new Set(examples.map(({ when }) => when)).size, examples.length, `${name} has each case once`);
      for (const { when, arguments: given, text } of examples) {
        fits(input, given, `${name}: ${when}`);
        assert.ok(text.length > 0, `${name}: ${when}`);
      }
    }
  });
});

suite("the gate events", () => {
  test("have examples that fit them", () => {
    for (const [name, { examples = [] }] of eventKinds) {
      assert.notEqual(examples.length, 0, `${name} has no example`);
      for (const value of examples) fits(eventSchema, value, `an example of ${name}`);
    }
  });

  test("keep those that a reader knows apart from later ones", () => {
    for (const [name, { examples }] of eventKinds) for (const event of examples) assert.equal(isKnownEvent(event), name !== "OtherEvent", event.type);
  });

  test("hold each event to its type", () => {
    const [closing] = events.$defs.GateEvent.examples;
    const [due] = events.$defs.ResetEvent.examples;
    for (const wrong of [{ ...closing, gate: undefined }, { ...closing, type: "broam.reset.due" }, { ...due, pool: null }]) assert.notDeepEqual(errors(events, JSON.parse(JSON.stringify(wrong))), [], JSON.stringify(wrong));
  });
});

suite("the configuration", () => {
  test("has examples that fit it", () => {
    for (const [file, schema] of Object.entries(settings)) fits(schema, readYaml(file), file);
  });

  test("shows every setting in an example", () => {
    const shown = (schema, value, path) => {
      for (const [name, property] of Object.entries(schema.properties)) {
        assert.notEqual(value[name], undefined, `${path}${name} is in no example`);
        if (property.properties !== undefined) shown(property, value[name], `${path}${name}.`);
      }
    };
    shown(service, readYaml("docs/user/examples/config.yml"), "");
    shown(hook, readYaml("docs/user/examples/hook.yml"), "");
  });

  const { oidc: OIDC, kynes: KYNES } = readYaml("docs/user/examples/config.yml");
  const mistakes = {
    "a misspelled setting": [service, (file) => { file.xolotl.urll = 1; }, /urll/u],
    "no key for Xolotl": [service, (file) => { delete file.xolotl.key; }, /'key'/u],
    "a secret from two sources": [service, (file) => { file.xolotl.key.value = "x"; }, /oneOf|exactly one/u],
    "an address without https://": [service, (file) => { file.kiroshi.url = "kiroshi.example.com"; }, /\/kiroshi\/url/u],
    "Kiroshi over plain HTTP": [service, (file) => { file.kiroshi.url = "http://kiroshi.example.com"; }, /\/kiroshi\/url/u],
    "a sign-in to OpenBao that is read from OpenBao": [service, (file) => { file.vault = { address: "https://openbao.example.com", auth: { mode: "token", token: { vault: { path: "a", key: "b" } } } }; }, /\/vault\/auth/u],
    "a sign-in that anybody passes": [service, (file) => { const { access: _, ...oidc } = OIDC; file.oidc = oidc; }, /'access'/u],
    "two rules for who may sign in": [service, (file) => { file.oidc = { ...OIDC, access: { ...OIDC.access, "provider-restricted": true } }; }, /oneOf|exactly one/u],
    "a web interface over plain HTTP": [service, (file) => { file.oidc = { ...OIDC, "public-url": "http://broam.example.com" }; }, /\/oidc\/public-url/u],
    "Kynes without the key of an operator": [service, (file) => { file.kynes = { ...KYNES, "pinned-keys": {} }; }, /\/kynes\/pinned-keys/u],
    "Kynes without its address": [service, (file) => { const { "service-url": _, ...kynes } = KYNES; file.kynes = kynes; }, /'service-url'/u],
    "a check of a token that may take too long": [service, (file) => { file.kynes = { ...KYNES, timeout: "11s" }; }, /\/kynes\/timeout/u],
    "a misspelled setting of the hook": [hook, (file) => { file.broam = "x"; }, /"broam"/u],
    "a hook without a token": [hook, (file) => { delete file.token; }, /'token'/u],
  };
  for (const [name, [schema, breaks, expected]] of Object.entries(mistakes)) {
    test(`refuses ${name}`, () => {
      const file = readYaml(schema === hook ? "docs/user/examples/hook.yml" : "docs/user/examples/config-minimal.yml");
      fits(schema, file);
      breaks(file);
      assert.match(errors(schema, file).join("\n"), expected);
    });
  }

  test("needs no address of Kynes when nobody asks for revoked tokens, and takes a claim or the provider's own rule for a sign-in", () => {
    const file = readYaml("docs/user/examples/config-minimal.yml");
    const { "service-url": _, ...kynes } = KYNES;
    fits(service, { ...file, kynes: { ...kynes, revocation: "skip" } });
    for (const access of [{ "required-claim": { name: "groups", value: "broam" } }, { "provider-restricted": true }]) fits(service, { ...file, oidc: { ...OIDC, access } });
    for (const address of ["http://localhost:8420", "http://127.0.0.1:8420", "http://[::1]:8420"]) fits(service, { ...file, oidc: { ...OIDC, "public-url": address } });
  });

  test("gives every setting an environment variable and a flag of its own", () => {
    for (const [schema, prefix] of [[service, "BROAM"], [hook, "BROAM_HOOK"]]) {
      const target = (part) => (part.$ref === undefined ? part : schema.$defs[part.$ref.split("/").at(-1)]);
      const paths = new Set();
      const walk = (part, path) => {
        const full = target(part);
        const choices = full.oneOf?.map(target) ?? [full];
        for (const choice of choices) {
          if (choice.properties === undefined) paths.add(path.join("."));
          else for (const [name, property] of Object.entries(choice.properties)) walk(property, [...path, name]);
        }
      };
      walk(schema, []);
      const variables = [...paths].map((path) => `${prefix}_${path.replaceAll(/[.-]/gu, "_").toUpperCase()}`);
      const flags = [...paths].map((path) => `--${path.replaceAll(".", "-")}`);
      assert.equal(new Set(variables).size, paths.size, variables.join(" "));
      assert.equal(new Set(flags).size, paths.size, flags.join(" "));
      for (const reserved of [`${prefix}_CONFIG`, "--config", "--help", "--version"]) assert.ok(![...variables, ...flags].includes(reserved), reserved);
    }
  });
});

test("a start that Broam has to find a thread by names it", () => {
  const start = { "request-id": "review-1", owner: "storefront", "work-type": "accessibility", models: [{ "provider-instance": "codex", model: "gpt-6.2-sol" }] };
  fits(httpSchema("StartRequest"), start);
  for (const why of ["delegated", "wake"]) {
    assert.match(errors(httpSchema("StartRequest"), { ...start, [why]: true }).join("\n"), /'for-thread'/u);
    fits(httpSchema("StartRequest"), { ...start, [why]: true, "for-thread": "thread-3f2a" });
  }
});

const without = (value, ...names) => Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)));
const example = (name, index = 0) => structuredClone(api.components.schemas[name].examples[index]);

test("an answer has what its state needs, and nothing that contradicts it", () => {
  const answer = (part, name) => structuredClone(api.components.responses[part].content["application/json"].examples[name].value);
  const page = example("BudgetsPage");
  const [pool] = page.pacing;
  const [holding, silent] = example("EnvironmentsPage").environments[0]["coding-agents"];
  const [waitingThread] = example("OpenBudget")["held-threads"];
  const leftThread = { ...waitingThread, state: "needs-person", reasons: [], reopens: null, need: null };
  const [running, next] = page.ready;
  const due = { ...page.providers[1].resets[0], pool: pool.pool, "claim-by": page.at, because: "runs-out" };
  const { budgets: [gate], providers: [guard] } = structuredClone(api.paths["/v1/gates"].get.responses["200"].content["application/json"].example);
  const error = { code: "server-unreachable", message: "No", tried: [{ address: "http://a:3773", result: "No answer" }] };
  const unfit = { code: "cannot-apply", message: "No", problems: [{ operation: 0, text: "It does not fit" }] };
  const proposal = structuredClone(page) && example("BudgetList")["change-sets"][0];
  const decided = example("ChangeSetApplied")["change-set"];
  const [recurring] = page.reservations;
  const epic = page.budgets[0];
  const ongoing = page.budgets[1];
  const cases = [
    ["StartAnswer", answer("Start", "admitted"), (it) => [without(it, "thread-id", "command-id", "message-id"), without(it, "message-id"), without(it, "dispatch"), without(it, "warnings")]],
    ["StartAnswer", answer("Start", "admitted-delegation"), (it) => [{ ...it, "command-id": "broam-1" }, { ...it, dispatch: "caller" }]],
    ["StartAnswer", answer("Start", "queued"), (it) => [without(it, "queued-at"), { ...it, reasons: [] }, { ...it, status: "begun" }]],
    ["StartAnswer", answer("Start", "waiting"), (it) => [{ ...it, reasons: [] }, without(it, "reopens")]],
    ["StartAnswer", answer("Start", "expired"), (it) => [without(it, "text")]],
    ["Refusal", answer("PeopleAnswer", "cannot-apply").refused, (it) => [without(it, "problems"), { ...it, code: "not-found" }]],
    ["ErrorAnswer", { error }, () => [{ error: without(error, "tried") }, { error: { ...error, code: "unknown-token" } }]],
    ["ErrorAnswer", { error: unfit }, () => [{ error: without(unfit, "problems") }, { error: { ...unfit, code: "unknown-token" } }]],
    ["BudgetGate", gate, (it) => [{ ...it, reasons: [] }, { ...it, state: "open" }, { ...it, state: "narrowed" }, { ...it, kind: "provider" }]],
    ["BudgetGate", { ...gate, reopens: null }, (it) => [without(it, "reopens")]],
    ["ProviderGuard", guard, (it) => [{ ...it, reasons: [] }, { ...it, state: "open" }, { ...it, pool: null }]],
    ["Budget", epic, (it) => [{ ...it, epic: null }, { ...it, kind: "ongoing" }, { ...it, id: "storefront/checkout-epic" }]],
    ["Budget", ongoing, (it) => [{ ...it, epic: epic.epic }, { ...it, kind: "epic" }, { ...it, kind: "system" }]],
    ["ThreadView", example("ThreadView"), (it) => [{ ...it, blocked: null }, { ...it, state: "free" }]],
    ["Need", example("ThreadView").blocked.need, (it) => [without(it, "high-usd"), { ...it, "low-usd": null }]],
    ["CodingAgentState", silent, (it) => [{ ...it, since: null }, { ...it, state: "holding" }]],
    ["CodingAgentState", holding, (it) => [{ ...it, state: "not-asking" }]],
    ["HeldThread", waitingThread, (it) => [{ ...it, reasons: [] }, { ...it, state: "needs-person" }]],
    ["HeldThread", leftThread, (it) => [{ ...it, reopens: waitingThread.reopens }, { ...it, reasons: waitingThread.reasons }, { ...it, state: "waiting" }]],
    ["ReadyItem", running, (it) => [{ ...it, release: null }, { ...it, state: "not-picked-up" }]],
    ["ReadyItem", next, (it) => [{ ...it, state: "released" }]],
    ["HeldReset", due, (it) => [{ ...it, pool: null }, { ...it, "claim-by": null }, { ...it, because: null }]],
    ["ProviderPacing", pool, (it) => [{ ...it, "began-at": null }, { ...it, "resets-at": null }]],
    ["TimeReservation", recurring, (it) => [{ ...it, days: null }, { ...it, kind: "once" }]],
    ["ChangeSet", decided, (it) => [{ ...it, status: "pending" }, { ...it, "decided-at": null }, { ...it, status: "applied-with-edits" }]],
    ["PendingChangeSet", proposal, (it) => [{ ...it, status: "dismissed", "decided-at": page.at, "decided-by": { kind: "person", name: "Ana Lee" } }, { ...it, origin: "operator" }, { ...it, "decision-note": "Not now" }]],
    ["SessionStatus", { configured: true, person: { name: "Ana Lee" }, "expires-at": page.at }, (it) => [{ ...it, configured: false }, { ...it, person: null }, { ...it, "expires-at": null }]],
  ];
  for (const [name, right, wrong] of cases) {
    fits(httpSchema(name), right, name);
    for (const value of wrong(right)) assert.notDeepEqual(errors(asRead(name), value), [], `${name} takes ${JSON.stringify(value)}`);
  }
});

suite("the closure of an epic", () => {
  const examples = Object.fromEntries(Object.entries(api.paths["/v1/budgets/{budget}/close"].post.responses["200"].content["application/json"].examples).map(([name, { value }]) => [name, value]));
  const { KynesReason, KynesRefusal } = api.components.schemas;
  const refusals = [...KynesReason.enum, ...KynesRefusal.oneOf[1].enum];

  test("has each reason that Kynes gives, and those that Broam adds", () => {
    assert.deepEqual(KynesReason.enum, ["malformed", "unknown-operator", "bad-signature", "unsupported-version", "expired", "revoked", "broken-chain", "not-holder"]);
    const design = readYaml("docs/technical-designs/unified-budgets-and-attribution.yml")["design-challenges"]["delegated-epic-closure-authority"];
    const rows = design.split("| `result` | Meaning |")[1].split("\n\n")[0].split("\n").filter((line) => line.startsWith("| `"));
    const named = rows.flatMap((row) => [...row.split("|")[1].matchAll(/`([^`]+)`/gu)].map(([, name]) => name));
    assert.deepEqual(named.toSorted(), ["accepted", ...refusals, "unavailable"].toSorted());
  });

  test("closes only with an authority, and changes nothing while a token cannot be checked", () => {
    for (const result of [...refusals, "unavailable"]) assert.notDeepEqual(errors(asRead("CloseAnswer"), { ...examples["closed-by-token"], kynes: { result, message: "No" } }), [], result);
    for (const result of refusals) fits(httpSchema("CloseAnswer"), { ...examples.proposed, kynes: { result, message: "No" } });
    for (const result of ["accepted", "unavailable"]) assert.notDeepEqual(errors(asRead("CloseAnswer"), { ...examples.proposed, kynes: { result, message: "No" } }), [], result);
    for (const kynes of [null, { result: "expired", message: "No" }]) assert.notDeepEqual(errors(asRead("CloseAnswer"), { ...examples["not-checked"], kynes }), []);
    assert.notDeepEqual(errors(asRead("CloseAnswer"), { ...examples["closed-before"], kynes: examples["closed-by-token"].kynes }), []);
  });

  test("takes a token in its body alone, and gives none back", () => {
    const inBody = new Set(["CloseRequest"]);
    for (const [name, schema] of schemas) assert.equal(JSON.stringify(schema.properties ?? {}).includes('"kynes-token"'), inBody.has(name), name);
    const { parameters = [] } = api.paths["/v1/budgets/{budget}/close"].post;
    assert.deepEqual(parameters, []);
    const request = { thread: "thread-1", rationale: "Done", "kynes-token": "x".repeat(65536) };
    fits(httpSchema("CloseRequest"), request);
    assert.match(errors(httpSchema("CloseRequest"), { ...request, "kynes-token": "x".repeat(65537) }).join("\n"), /kynes-token/u);
    const { properties } = agentTools().$defs.close_epic;
    assert.deepEqual(Object.keys(properties), ["budget_id", "rationale", "kynes_token_file"]);
    assert.match(errors({ type: "object", properties }, { kynes_token_file: "kynes.alice.EXAMPLE" }).join("\n"), /kynes_token_file/u);
  });
});

suite("a change set", () => {
  const { Operation, AgentOperation } = api.components.schemas;
  const opOf = (part) => resolve(part.allOf?.[0] ?? part).properties.op.const;
  const all = Operation.oneOf.map(opOf);
  const ofAgents = AgentOperation.oneOf.map(opOf);
  const proposal = (operation) => ({ thread: "thread-1", rationale: "Why", operations: [operation] });
  const samples = new Map([...schemas.flatMap(([, { examples = [] }]) => examples), ...bodies().flatMap(({ media }) => examplesOf(media).map(([, value]) => value))]
    .flatMap((value) => value?.operations ?? []).concat(Operation.oneOf.flatMap((part) => resolve(part).examples ?? [])).map((operation) => [operation.op, operation]));

  test("has the operations of the design, and an agent proposes those that it allows", () => {
    const design = readYaml("docs/technical-designs/unified-budgets-and-attribution.yml")["design-challenges"]["unified-staged-change-sets"];
    const [lists, rest] = design.split("    - Direct operational actions".trimStart());
    const named = [...lists.matchAll(/`([a-z_]+\.[a-z_]+)`/gu)].map(([, name]) => name);
    assert.deepEqual([...new Set(named)].toSorted(), all.toSorted());
    const allowed = /accepts only (.*?)\. Any other operation/u.exec(rest)[1];
    assert.deepEqual([...allowed.matchAll(/`([a-z_]+\.[a-z_]+)`/gu)].map(([, name]) => name).toSorted(), ofAgents.toSorted());
    assert.deepEqual(agentTools().$defs.propose_change_set.properties.operations.items.properties.op.enum, ofAgents);
  });

  test("shows an example of every operation, and refuses an agent what only an operator does", () => {
    assert.deepEqual([...samples.keys()].toSorted(), all.toSorted());
    for (const [op, operation] of samples) {
      fits(httpSchema("Operation"), operation, op);
      if (!ofAgents.includes(op)) assert.notDeepEqual(errors(asRead("ProposalRequest"), proposal(operation)), [], op);
    }
  });

  test("refuses an agent what only an operator sets", () => {
    const grant = { kind: "thread", workspace: "w", thread: "t" };
    const update = { op: "budget.update", budget: "bdg_01KE3V8Q4N7X2M5R9T0C6B1DFG" };
    fits(asRead("ProposalRequest"), proposal({ ...update, share: 10 }));
    for (const more of [{ "auto-close-grant": grant }, { "auto-close-grant": null }, { lends: false }, { "never-borrows": true }, { "tasks-done": 3 }]) {
      fits(asRead("Operation"), { ...update, ...more });
      assert.notDeepEqual(errors(asRead("ProposalRequest"), proposal({ ...update, share: 10, ...more })), [], JSON.stringify(more));
    }
    const create = { op: "budget.create", kind: "epic", name: "Search", share: 5 };
    fits(asRead("ProposalRequest"), proposal(create));
    assert.notDeepEqual(errors(asRead("ProposalRequest"), proposal({ ...create, "auto-close-grant": grant })), []);
    const move = { op: "thread.reattribute", budget: "bdg_unassigned" };
    fits(asRead("Operation"), { ...move, filter: { held: true } });
    for (const wrong of [move, { ...move, filter: { held: true } }, { ...move, threads: [] }]) assert.notDeepEqual(errors(asRead("ProposalRequest"), proposal(wrong)), []);
  });

  test("holds an operation to what goes together", () => {
    const create = { op: "budget.create", kind: "ongoing", name: "Docs", share: 5 };
    const repeat = structuredClone(samples.get("reservation.upsert"));
    for (const [right, ...wrong] of [
      [create, { ...create, "estimate-usd": 3 }, { ...create, outcomes: "Done" }, { ...create, kind: "system" }],
      [{ ...create, kind: "epic", "github-url": "https://github.com/a/b/issues/1" }, { ...create, kind: "epic", "github-url": "http://github.com/a/b/issues/1" }, { ...create, kind: "epic", "github-url": "javascript:alert(1)" }],
      [{ op: "share.schedule", budget: "bdg_unassigned", share: null, "effective-at": "2027-03-15T00:00:00Z" }, { op: "share.schedule", budget: "bdg_unassigned", share: null, "effective-at": null }],
      [example("ReservationUpsert"), { ...example("ReservationUpsert"), "start-at": "2027-03-15T00:00:00Z" }, without(example("ReservationUpsert"), "days"), { ...example("ReservationUpsert"), "reserved-pct": 81 }, { ...example("ReservationUpsert"), days: [7] }],
      [repeat, { ...repeat, providers: ["cursor"] }],
      [{ op: "budget.update", budget: "bdg_unassigned", lends: false }, { op: "budget.update", budget: "bdg_unassigned" }],
    ]) {
      fits(asRead("Operation"), right);
      for (const value of wrong) assert.notDeepEqual(errors(asRead("Operation"), value), [], JSON.stringify(value));
    }
  });

  test("has in an agent's tool what the API has, with underscores for hyphens", () => {
    const { properties } = agentTools().$defs.propose_change_set.properties.operations.items;
    const taken = new Set(AgentOperation.oneOf.flatMap((part) => {
      const schema = resolve(part.allOf?.[0] ?? part);
      const never = Object.entries(part.allOf?.[1].properties ?? {}).filter(([, value]) => value === false).map(([name]) => name);
      return Object.keys(schema.properties).filter((name) => !never.includes(name));
    }));
    assert.deepEqual(Object.keys(properties).map((name) => name.replaceAll("_", "-")).toSorted(), [...taken].toSorted());
    assert.deepEqual(Object.keys(properties.rules.properties).map((name) => name.replaceAll("_", "-")), Object.keys(api.components.schemas.Rules.properties));
  });
});

test("the two ways to an action take the same ones", () => {
  const { parameters: [{ schema }] } = api.paths["/v1/people/{action}"].post;
  assert.deepEqual(schema.enum, actions.map(({ action }) => action));
  const { examples } = api.paths["/v1/people/{action}"].post.requestBody.content["application/json"];
  fits(httpSchema("ChangeSetApplyPayload"), examples["change-set.apply"].value);
});

test("the service's own validators take every request and refuse what an agent may not propose", () => {
  for (const { where, media } of bodies().filter(({ where }) => where.includes(" request "))) {
    const name = media.schema.$ref.split("/").at(-1);
    if (name.startsWith("People")) continue; // Broam checks the payload of an action, as below.
    for (const [which, value] of examplesOf(media)) assert.deepEqual(apiValidator(name).safeParse(value).error?.issues, undefined, `${where}, ${which}`);
  }
  const payloads = payloadValidators();
  for (const { action, payload } of actions) for (const value of resolve(payload).examples) assert.deepEqual(payloads.get(action).safeParse(value).error?.issues, undefined, action);
  for (const operation of [{ op: "reserve.set", "reserve-pct": 0 }, { op: "budget.update", budget: "bdg_unassigned", "auto-close-grant": null }]) assert.equal(apiValidator("ProposalRequest").safeParse({ thread: "t", rationale: "Why", operations: [operation] }).success, false);
});

test("the checks of the service's tests take the examples of this definition", () => {
  for (const { action, result } of actions) for (const value of resolve(result).examples) assertResult(action, value);
  for (const value of events.$defs.GateEvent.examples) assertGateEvent(value);
  assertDefined("GET", "/v1/budgets", 200, example("BudgetList"));
  assertRequest("POST", "/v1/change-sets", api.paths["/v1/change-sets"].post.requestBody.content["application/json"].examples["new-epic"].value);
  assert.throws(() => assertDefined("GET", "/v1/budgets", 200, { ...example("BudgetList"), weather: "fine" }), /weather/u);
});

test("a start in a thread that exists goes on in that thread", () => {
  const values = ({ content }) => Object.values(content["application/json"].examples).map(({ value }) => value);
  const requests = values(api.paths["/v1/starts"].post.requestBody).filter(({ thread }) => thread !== undefined);
  assert.notEqual(requests.length, 0);
  for (const request of requests) {
    const answer = values(api.components.responses.Start).find((value) => value["request-id"] === request["request-id"]);
    assert.equal(answer?.["thread-id"], request.thread);
  }
});

suite("what can come later", () => {
  /** Every schema within a schema, itself included, with the references of the API followed once each. */
  function* within(schema, seen = new Set()) {
    if (typeof schema !== "object" || schema === null) return;
    if (!Array.isArray(schema)) yield schema;
    if (typeof schema.$ref === "string") {
      if (seen.has(schema.$ref)) return;
      seen.add(schema.$ref);
      const name = schema.$ref.split("/").at(-1);
      yield* within(api.components.schemas[name] ?? events.$defs[name], seen);
    }
    for (const [key, value] of Object.entries(schema)) if (!["examples", "x-result"].includes(key)) yield* within(value, seen);
  }
  const target = (schema) => (schema.$ref === undefined ? schema : (api.components.schemas[schema.$ref.split("/").at(-1)] ?? events.$defs[schema.$ref.split("/").at(-1)]));
  const sent = bodies().filter(({ where }) => where.includes(" request ")).map(({ media }) => media.schema);
  const answered = [...bodies().filter(({ where }) => !where.includes(" request ")).map(({ media }) => media.schema), ...actions.map(({ result }) => result), events];

  test("has words beside every value that can grow", () => {
    let found = 0;
    for (const { properties, required } of answered.flatMap((schema) => [...within(schema)])) {
      for (const [name, property] of Object.entries(properties ?? {})) {
        for (const value of [property, property.items ?? {}]) {
          if (!isOpen(target(value))) continue;
          found += 1;
          assert.ok(["text", "message", "name", "label"].some((words) => required.includes(words)), `${name} can grow, and nothing beside it says it in words`);
        }
      }
    }
    assert.ok(found > 5, `only ${found} values that can grow`);
  });

  test("is never in what Broam is sent", () => {
    for (const schema of sent.flatMap((body) => [...within(body)])) assert.ok(!isOpen(schema), JSON.stringify(schema));
    // A change set is given back with the operations as they were sent.
    const operations = () => new Set(["#/components/schemas/Operation"]);
    for (const schema of answered.flatMap((body) => [...within(body, operations())])) assert.notEqual(schema.$ref, "#/components/schemas/KnownProvider");
  });

  test("fits the definition that a reader has today", () => {
    const later = (name, value, change) => fits(asRead(name), change(structuredClone(value)), name);
    const { errorAnswer, refused } = { errorAnswer: api.components.responses.UnknownToken.content["application/json"].example, refused: api.components.responses.PeopleAnswer.content["application/json"].examples["other-kiroshi"].value };
    const [page] = api.components.schemas.BudgetsPage.examples;
    later("ErrorAnswer", errorAnswer, (it) => { it.error.code = "too-early"; return it; });
    later("PeopleAnswer", refused, (it) => { it.refused.code = "not-today"; return it; });
    later("BudgetsPage", page, (it) => {
      it.pacing[0].provider = "cursor";
      it.providers[1].resets[0].provider = { id: "cursor", name: "Cursor" };
      it.weather = "fine";
      return it;
    });
    later("OpenBudget", api.components.schemas.OpenBudget.examples[0], (it) => {
      it["held-threads"][0].reasons[0].kind = "weather";
      it.weather = "fine";
      return it;
    });
    const [closing] = structuredClone(events.$defs.GateEvent.examples);
    closing.gate.reasons[0].kind = "weather";
    closing.gate.weather = "fine";
    fits(events, closing);
    fits(events, { id: "event-1", type: "broam.gate.moved", at: "2027-03-07T09:12:40Z", gate: null });
  });

  test("is refused in what Broam is sent", () => {
    const estimate = { work: [{ provider: "cursor", "work-type": "building", usd: 1 }] };
    const ready = { op: "ready.upsert", work: { kind: "budget", budget: "bdg_unassigned" }, providers: ["cursor"] };
    for (const [name, value, member] of [["PathEstimateRequest", estimate, /provider/u], ["ReadyUpsert", ready, /providers/u], ["TurnRequest", { "coding-agent": "cursor", conversation: "c", "waits-until": "2027-03-05T16:00:02.000Z" }, /coding-agent/u]]) assert.match(errors(asRead(name), value).join("\n"), member);
  });
});

test("the technical design's example of a start fits the API", () => {
  const text = readYaml("docs/technical-designs/architecture.yml")["proposed-design"]["starting-work"];
  const [, line, , body] = /```http\n(.*)\n([\s\S]*?)\n\n([\s\S]*?)```/u.exec(text);
  assert.equal(line, "POST /v1/starts");
  fits(httpSchema("StartRequest"), JSON.parse(body));
});

test("every example fits its generated type", () => {
  const values = [];
  const example = (type, value) => values.push([type, value]);
  for (const { where, media } of bodies()) {
    const name = media.schema.$ref?.split("/").at(-1);
    if (name !== undefined) for (const [, value] of examplesOf(media)) example(`http.${name}`, value);
    else assert.match(where, / (?:text\/(?:plain|html|javascript|css)|image\/svg\+xml)$/u);
  }
  for (const [name, { examples = [] }] of schemas) for (const value of examples) example(`http.${name}`, value);
  for (const { action, payload, result } of actions) for (const [part, side] of [[payload, "payload"], [result, "result"]]) for (const value of resolve(part).examples) example(`http.PeopleActions[${JSON.stringify(action)}]["${side}"]`, value);
  for (const [name, { examples }] of eventKinds) for (const value of examples) for (const type of [name, "BroamEvent"]) example(`events.${type}`, value);
  for (const [file, schema] of Object.entries(settings)) example(`configuration.${schema === hook ? "Hook" : "Service"}Configuration`, readYaml(file));
  assert.ok(values.length > 100, `only ${values.length} examples`);

  const folder = mkdtempSync(join(tmpdir(), "broam-types-"));
  try {
    symlinkSync(join(ROOT, "src"), join(folder, "src"));
    symlinkSync(join(ROOT, "node_modules"), join(folder, "node_modules"));
    writeFileSync(join(folder, "package.json"), '{"type": "module"}');
    writeFileSync(join(folder, "examples.ts"), [
      'import type * as http from "./src/interface/http-api.generated.ts";',
      'import type * as events from "./src/interface/gate-events.generated.ts";',
      'import type * as configuration from "./src/interface/configuration.generated.ts";',
      'import { isKnownEvent } from "./src/interface/gate-events.ts";',
      ...values.map(([type, value], index) => `export const example${index}: ${type} = ${JSON.stringify(value)};`),
      "// A handler that takes one kind of event, and ignores the others and any that came later.",
      'export const launch = (event: events.BroamEvent): string | null => (isKnownEvent(event) && event.type === "broam.ready.released" ? event["launch-id"] : null);',
      "// The type that a wrong value has to fail against, so that a check that sees nothing fails.",
      "// @ts-expect-error",
      'export const wrong: http.StartRequest = { "request-id": "a", owner: "b", "work-type": "c", models: [{ model: "d" }] };',
      "// @ts-expect-error",
      'export const byAgent: http.AgentOperation = { op: "budget.update", budget: "bdg_unassigned", "auto-close-grant": null };',
    ].join("\n"));
    const { extends: _, include: __, ...config } = JSON.parse(read("tsconfig.json"));
    writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ ...config, files: ["examples.ts"] }));
    execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", folder], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    if (error.stdout === undefined) throw error;
    assert.fail(error.stdout);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
