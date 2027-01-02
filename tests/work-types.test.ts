import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { Attribution, StartAnswer } from "../src/interface/http-api.generated.ts";
import { DAY } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("work types and legacy 0.1 old limits", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  test("work_type.upsert, work_type.merge, and work_type.delete manage the catalog and warn on unknown thread labels", async () => {
    await broam.thread("t1");
    await broam.work(MONDAY + DAY, { t1: 0.1 });

    // Unknown work type on thread label emits an unknown-work-type warning.
    const warned = await broam.automation<Attribution>("PUT", "/v1/threads/{thread}/label", { "work-type": "mystery-kind" }, { thread: "t1" });
    assert.ok(warned.warnings.some((w) => w.kind === "unknown-work-type"));

    // Create work types via Change Set.
    await broam.apply([
      { op: "work_type.upsert", name: "triage", description: "Issue triage" },
      { op: "work_type.upsert", name: "bug-triage", description: "Duplicate triage" },
    ]);
    const choices = await broam.person("choices", {});
    assert.ok(choices["work-types"].some((w) => w.name === "triage" && w.description === "Issue triage"));

    // Known work type produces no unknown-work-type warning.
    const clean = await broam.automation<Attribution>("PUT", "/v1/threads/{thread}/label", { "work-type": "triage" }, { thread: "t1" });
    assert.equal(clean.warnings.some((w) => w.kind === "unknown-work-type"), false);
    assert.equal(clean["work-type"].value, "triage");

    // Merge bug-triage into triage, then delete triage.
    await broam.apply([{ op: "work_type.merge", "work-type": "bug-triage", into: "triage" }]);
    assert.equal((await broam.person("choices", {}))["work-types"].some((w) => w.name === "bug-triage"), false);

    await broam.apply([{ op: "work_type.delete", "work-type": "triage" }]);
    assert.equal((await broam.person("choices", {}))["work-types"].some((w) => w.name === "triage"), false);
  });

  test("old 0.1 work-type limits surface in choices and notifications and can be ended via old_limit.end", async () => {
    await broam.thread("t1");
    await broam.work(MONDAY + DAY, { t1: 0.1 });
    await broam.oldLimit("building", 25);

    const choicesBefore = await broam.person("choices", {});
    assert.ok(choicesBefore["old-limits"].some((l) => l["work-type"] === "building" && l.share === 25));

    // A start with work-type "building" still works against an active budget.
    await broam.apply([{ op: "budget.create", name: "Core", kind: "ongoing", share: 40, rules: rules({ workspaces: [broam.box.id] }) }]);
    const start = await broam.automation<StartAnswer>("POST", "/v1/starts", {
      "request-id": "wt-1",
      owner: broam.budgetId("Core"),
      "work-type": "building",
      models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
    });
    assert.equal(start.status, "admitted");

    // End the old limit via Change Set.
    await broam.apply([{ op: "old_limit.end", "work-type": "building" }]);
    const choicesAfter = await broam.person("choices", {});
    assert.equal(choicesAfter["old-limits"].some((l) => l["work-type"] === "building"), false);
  });
});
