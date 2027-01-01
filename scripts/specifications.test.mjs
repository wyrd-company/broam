import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { Validator } from "@seriousme/openapi-schema-validator";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { isKnownEvent } from "../src/interface/gate-events.ts";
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
/** The example or the examples of a media type or a parameter, by name. */
const examplesOf = ({ example, examples = {} }) => [...(example === undefined ? [] : [["example", example]]), ...Object.entries(examples).map(([name, { value }]) => [name, value])];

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
    const reads = ["budgets", "budget", "choices", "environments", "notifications", "report", "thread", "threads", "turn.check", "shares.preview", "budget.preview", "label.preview"];
    for (const { action, payload, result } of actions) {
      assert.equal((resolve(payload).required ?? []).includes("change-id"), !reads.includes(action), action);
      assert.equal((resolve(result).required ?? []).includes("undo-until"), !reads.includes(action), action);
    }
  });

  test("serves the same operation at / as at /v1/people, and nothing else there", () => {
    const { operationId, summary, description, ...there } = api.paths["/"].post;
    const { operationId: _id, summary: _summary, description: _description, ...people } = api.paths["/v1/people"].post;
    assert.deepEqual(there, people);
    assert.deepEqual(Object.keys(api.paths["/"]), ["post"]);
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

  const mistakes = {
    "a misspelled setting": [service, (file) => { file.xolotl.urll = 1; }, /urll/u],
    "no key for Xolotl": [service, (file) => { delete file.xolotl.key; }, /'key'/u],
    "a secret from two sources": [service, (file) => { file.xolotl.key.value = "x"; }, /oneOf|exactly one/u],
    "an address without https://": [service, (file) => { file.kiroshi.url = "kiroshi.example.com"; }, /\/kiroshi\/url/u],
    "Kiroshi over plain HTTP": [service, (file) => { file.kiroshi.url = "http://kiroshi.example.com"; }, /\/kiroshi\/url/u],
    "a sign-in to OpenBao that is read from OpenBao": [service, (file) => { file.vault = { address: "https://openbao.example.com", auth: { mode: "token", token: { vault: { path: "a", key: "b" } } } }; }, /\/vault\/auth/u],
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

test("a delegated start names the thread that it is for", () => {
  const start = { "request-id": "review-1", owner: "storefront", "work-type": "review", models: [{ "provider-instance": "codex", model: "gpt-6.2-sol" }] };
  fits(httpSchema("StartRequest"), start);
  assert.match(errors(httpSchema("StartRequest"), { ...start, delegated: true }).join("\n"), /'for-thread'/u);
});

test("an answer has what its state needs, and nothing that contradicts it", () => {
  const example = (name, index = 0) => structuredClone(api.components.schemas[name].examples[index]);
  const answer = (part, name) => structuredClone(api.components.responses[part].content["application/json"].examples[name].value);
  const page = example("BudgetsPage");
  const [pool] = page.division.pools;
  const [holding, silent] = example("EnvironmentsPage").environments[0]["coding-agents"];
  const [waitingThread] = example("OpenBudget")["held-threads"];
  const leftThread = { ...waitingThread, state: "needs-person", reasons: [], reopens: null, need: null };
  const slice = { ...page.division.budgets[1].pools[0].own, state: "closed", reasons: waitingThread.reasons, reopens: waitingThread.reopens };
  const [running, next] = page.ready;
  const due = { ...page.providers[0].resets[0], pool: pool.id, "claim-by": page.at, because: "runs-out" };
  const gate = { budget: "storefront", pool: "claude/7d", state: "closed", reasons: slice.reasons, reopens: slice.reopens };
  const error = { code: "server-unreachable", message: "No", tried: [{ address: "http://a:3773", result: "No answer" }] };
  const without = (value, ...names) => Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)));
  const narrowed = { kind: "narrowed", text: "Another automated run holds Storefront's one place on Claude's week", pool: "claude/7d" };
  const cases = [
    ["StartAnswer", answer("Start", "admitted"), (it) => [without(it, "thread-id", "command-id", "message-id"), without(it, "thread-id", "message-id"), without(it, "message-id"), without(it, "dispatch")]],
    ["StartAnswer", answer("Start", "admitted-delegation"), (it) => [{ ...it, "command-id": "broam-1" }, { ...it, dispatch: "caller" }]],
    ["Refusal", answer("PeopleAnswer", "refused").refused, (it) => [without(it, "limit"), { ...it, code: "not-found" }]],
    ["ErrorAnswer", { error }, () => [{ error: without(error, "tried") }, { error: { ...error, code: "unknown-token" } }]],
    ["Gate", gate, (it) => [{ ...it, reopens: null }, { ...it, reasons: [] }, { ...it, state: "open" }, { ...it, state: "narrowed" }]],
    ["Slice", slice, (it) => [{ ...it, reopens: null }, { ...it, state: "open" }]],
    ["ThreadView", example("ThreadView"), (it) => [{ ...it, blocked: null }, { ...it, state: "free" }]],
    ["Need", example("ThreadView").blocked.need, (it) => [without(it, "high"), { ...it, low: null }]],
    ["CodingAgentState", silent, (it) => [{ ...it, since: null }, { ...it, state: "holding" }]],
    ["CodingAgentState", holding, (it) => [{ ...it, state: "not-asking" }]],
    ["HeldThread", waitingThread, (it) => [{ ...it, reopens: null }, { ...it, reasons: [] }, { ...it, state: "needs-person" }]],
    ["HeldThread", { ...waitingThread, reasons: [...waitingThread.reasons, narrowed], reopens: null }, (it) => [{ ...it, reopens: waitingThread.reopens }, { ...it, reasons: waitingThread.reasons }, { ...it, reasons: [] }]],
    ["StartAnswer", { ...answer("Start", "waiting"), reasons: [narrowed], reopens: null }, (it) => [{ ...it, reopens: waitingThread.reopens }]],
    ["HeldThread", leftThread, (it) => [{ ...it, reopens: waitingThread.reopens }, { ...it, reasons: waitingThread.reasons }, { ...it, state: "waiting" }]],
    ["ReadyItem", running, (it) => [{ ...it, release: null }, { ...it, state: "not-picked-up" }]],
    ["ReadyItem", next, (it) => [{ ...it, state: "released" }]],
    ["HeldReset", due, (it) => [{ ...it, pool: null }, { ...it, "claim-by": null }, { ...it, because: null }]],
    ["Pool", pool, (it) => [{ ...it, "began-at": null }, { ...it, "resets-at": null }]],
  ];
  for (const [name, right, wrong] of cases) {
    fits(httpSchema(name), right, name);
    for (const value of wrong(right)) assert.notDeepEqual(errors(asRead(name), value), [], `${name} takes ${JSON.stringify(value)}`);
  }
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
          assert.ok(["text", "message", "name"].some((words) => required.includes(words)), `${name} can grow, and nothing beside it says it in words`);
        }
      }
    }
    assert.ok(found > 5, `only ${found} values that can grow`);
  });

  test("is never in what Broam is sent", () => {
    for (const schema of sent.flatMap((body) => [...within(body)])) assert.ok(!isOpen(schema), JSON.stringify(schema));
    for (const schema of answered.flatMap((body) => [...within(body)])) assert.notEqual(schema.$ref, "#/components/schemas/KnownProvider");
  });

  test("fits the definition that a reader has today", () => {
    const later = (name, value, change) => fits(asRead(name), change(structuredClone(value)), name);
    const { errorAnswer, refused } = { errorAnswer: api.components.responses.UnknownToken.content["application/json"].example, refused: api.components.responses.PeopleAnswer.content["application/json"].examples["other-kiroshi"].value };
    const [page] = api.components.schemas.BudgetsPage.examples;
    later("ErrorAnswer", errorAnswer, (it) => { it.error.code = "too-early"; return it; });
    later("PeopleAnswer", refused, (it) => { it.refused.code = "not-today"; return it; });
    later("BudgetsPage", page, (it) => {
      it.division.pools[0].provider = "cursor";
      it.providers[0].resets[0].provider = { id: "cursor", name: "Cursor" };
      it.weather = "fine";
      return it;
    });
    later("OpenBudget", api.components.schemas.OpenBudget.examples[0], (it) => {
      it["held-threads"][0].reasons[0].kind = "weather";
      it["held-threads"][0].pool.provider = "cursor";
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
    const [ready] = structuredClone(api.components.schemas.ReadyAddPayload.examples);
    for (const [name, value, member] of [["EstimateRequest", estimate, /provider/u], ["ReadyAddPayload", { ...ready, providers: ["cursor"] }, /providers/u], ["TurnRequest", { "coding-agent": "cursor", conversation: "c", "waits-until": "2027-03-05T16:00:02.000Z" }, /coding-agent/u]]) assert.match(errors(asRead(name), value).join("\n"), member);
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
    else assert.match(where, /text\/plain/u);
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
