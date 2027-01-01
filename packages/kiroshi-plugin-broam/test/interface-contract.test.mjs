// Verifies that the Kiroshi plugin's declared actions, manifest, frontend call sites,
// refusal codes, answer state enums, and test fixtures match docs/specifications/http-api.openapi.yml.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ACTIONS, invoke, resume } from "../src/backend.mjs";
import { makeOverview, makeThreadView } from "./fixtures.mjs";
import { serviceContract } from "./kiroshi-contracts.mjs";
import { getSpecEnums, getSpecPluginDeclaration, SPEC_ACTIONS, SPEC_API, validatePeopleAnswer, validatePeoplePayload } from "./openapi.mjs";

const PKG_DIR = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const frontendDir = new URL("../src/frontend/", import.meta.url);
const frontendFiles = readdirSync(frontendDir)
  .filter((name) => name.endsWith(".mjs"))
  .sort()
  .map((name) => ({ name, source: readFileSync(new URL(name, frontendDir), "utf8") }));

test("backend ACTIONS and package.json manifest match docs/specifications/http-api.openapi.yml", () => {
  const declared = getSpecPluginDeclaration();
  const { connection, caller } = SPEC_API.components.schemas.SignedCall.properties;

  assert.deepEqual([...ACTIONS], [...SPEC_ACTIONS], "src/backend.mjs ACTIONS drifted from http-api.openapi.yml PeopleCall");
  assert.equal(pkg.kiroshi.pluginId, declared.pluginId);
  assert.equal(pkg.kiroshi.pluginId, caller.properties.pluginId.const);
  assert.deepEqual(serviceContract.validatePluginManifest(pkg).issues ?? [], []);
  assert.deepEqual(declared.uses, [`connection.call:${connection.const}`]);
  assert.deepEqual(pkg.kiroshi.uses, [...declared.uses, "message.check"], "Broam has agent tools of its own, so the plugin has none");

  const [conn] = pkg.kiroshi.connections;
  const [specConn] = declared.connections;
  assert.equal(`${pkg.kiroshi.pluginId}.${conn.name}`, connection.const);
  assert.equal(conn.name, specConn.name);
  assert.deepEqual(conn.actions, [...SPEC_ACTIONS]);
  assert.equal(conn.credential, specConn.credential);
  assert.equal(conn.signed, specConn.signed);
  assert.equal(conn.personOnly, specConn.personOnly);
  assert.equal(conn.controllerOnly, specConn.controllerOnly);

  assert.equal(pkg.kiroshi.backend.backendContract, declared.backend.backendContract);
  assert.deepEqual(pkg.kiroshi.backend.operations[0].input.properties.action.enum, [...SPEC_ACTIONS]);
});

test("every action called by src/frontend/*.mjs is defined in http-api.openapi.yml", () => {
  const specSet = new Set(SPEC_ACTIONS);
  const called = new Set();
  for (const { name, source } of frontendFiles) {
    for (const match of source.matchAll(/\bcallBroam\s*\([^,]+,\s*"([^"]+)"/gu)) {
      called.add(match[1]);
      assert.ok(specSet.has(match[1]), `${name}: callBroam uses unknown action ${JSON.stringify(match[1])}`);
    }
    for (const match of source.matchAll(/\baction:\s*"([^"]+)"/gu)) {
      // What a message check answers Kiroshi.
      if (match[1] === "send" || match[1] === "ask") continue;
      called.add(match[1]);
      assert.ok(specSet.has(match[1]), `${name}: press/action uses unknown action ${JSON.stringify(match[1])}`);
    }
  }
  assert.ok(called.size >= 15, `Expected at least 15 frontend action call sites, found ${called.size}`);
});

test("every refusal code checked by src/frontend/*.mjs is defined in Refusal in http-api.openapi.yml", () => {
  const { refusalCodes } = getSpecEnums();
  const checked = new Set();
  for (const { name, source } of frontendFiles) {
    for (const match of source.matchAll(/\brefused(?:\?)?\.code\s*[!=]==\s*"([^"]+)"/gu)) {
      checked.add(match[1]);
      assert.ok(refusalCodes.has(match[1]), `${name}: refusal code ${JSON.stringify(match[1])} is not in http-api.openapi.yml Refusal`);
    }
  }
  assert.ok(checked.size >= 3, `Expected at least 3 refusal code checks in frontend, found ${checked.size}: ${[...checked].join(", ")}`);
});

test("answer state and discriminator values checked by the plugin match http-api.openapi.yml", () => {
  const enums = getSpecEnums();
  const allFrontend = frontendFiles.map((f) => f.source).join("\n");

  const checkIn = (label, set, values) => {
    for (const value of values) {
      assert.ok(set.has(value), `${label}: ${JSON.stringify(value)} is not in http-api.openapi.yml`);
    }
  };

  // Answer envelope keys checked in src/backend.mjs and src/frontend/api.mjs
  const backendSrc = readFileSync(new URL("src/backend.mjs", PKG_DIR), "utf8");
  for (const key of ["result", "refused"]) {
    assert.ok(enums.answerEnvelopeKeys.has(key));
    assert.ok(backendSrc.includes(`"${key}"`));
  }

  // Extract concrete answer-state literals used by the plugin across its modules
  const extractMatches = (regex) => [...new Set([...allFrontend.matchAll(regex)].map((m) => m[1]))];
  checkIn("GateState (slice/cap)", enums.gateStates, extractMatches(/\b(?:slice|cp)\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("CodingAgentState", enums.codingAgentStates, extractMatches(/\bagent\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("HeldThread.state", enums.heldThreadStates, extractMatches(/\bheld\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("ThreadView.state", enums.threadViewStates, extractMatches(/\b(?:drawn|view|threadView|answer\.result)\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("Override.state", enums.overrideStates, extractMatches(/\b(?:o|ov|overrides\?\.\[0\])\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("Need.state", enums.needStates, extractMatches(/\bneed\?\.state\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("Blocker.kind", enums.blockerKinds, extractMatches(/\br\.kind\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("ShareTarget.kind", enums.shareTargetKinds, extractMatches(/\btarget\.kind\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("Source.kind", enums.sourceKinds, extractMatches(/\bc\.kind\s*[!=]==\s*"([^"]+)"/gu));
  checkIn("ReadyItem.state", enums.readyItemStates, ["waiting", "next", "released", "running", "not-picked-up"]);
  checkIn("LabelSource", enums.labelSources, ["thread", "parent-thread", "thread-group", "project", "workspace", null]);
});

test("every OpenAPI PeopleCall and PeopleAnswer example passes backend invoke/resume and validator", () => {
  const resolve = (part) => (part?.$ref === undefined ? part : part.$ref.split("/").slice(1).reduce((at, key) => at[key], SPEC_API));
  for (const call of SPEC_API.components.schemas.PeopleCall.oneOf) {
    const action = call.properties.action.const;
    const payloadExamples = resolve(call.properties.payload).examples ?? [];
    const resultExamples = resolve(call["x-result"]).examples ?? [];
    assert.ok(payloadExamples.length > 0, `${action} payload has no OpenAPI example`);
    assert.ok(resultExamples.length > 0, `${action} result has no OpenAPI example`);
    for (const payload of payloadExamples) {
      validatePeoplePayload(action, payload);
      const step = invoke({ operation: "wyrd.broam/v1/call", input: { action, payload } });
      assert.equal(step[0], 1, `backend invoke rejected OpenAPI example for ${action}`);
    }
    for (const result of resultExamples) {
      const answer = { result };
      validatePeopleAnswer(action, answer);
      assert.deepEqual(resume({ result: answer }), [0, answer]);
    }
  }
  const refusedExample = SPEC_API.components.responses.PeopleAnswer.content["application/json"].examples.refused.value;
  validatePeopleAnswer("shares.save", refusedExample);
  assert.deepEqual(resume({ result: refusedExample }), [0, refusedExample]);
});

test("base test fixtures makeOverview and makeThreadView satisfy http-api.openapi.yml", () => {
  validatePeopleAnswer("overview", { result: makeOverview() });
  validatePeopleAnswer("thread", { result: makeThreadView() });
});

test("validator fails when an action, payload, result, or refusal diverges from http-api.openapi.yml", () => {
  assert.throws(() => validatePeoplePayload("not.an.action", {}), /no \/v1\/people action/u);
  assert.throws(() => validatePeoplePayload("shares.save", { revision: 1, changes: [] }), /change-id/u);
  assert.throws(() => validatePeopleAnswer("overview", { result: { ...makeOverview(), bogusField: 1 } }), /additionalProperties|additional/u);
  const brokenOverview = makeOverview();
  delete brokenOverview.division.revision;
  assert.throws(() => validatePeopleAnswer("overview", { result: brokenOverview }), /revision/u);
  assert.throws(() => validatePeopleAnswer("shares.save", { refused: { code: "not-a-real-code", message: "No." } }), /Refusal/u);
  assert.throws(() => validatePeopleAnswer("shares.save", { refused: { code: "share-too-large", message: "Too big." } }), /limit/u);
});
