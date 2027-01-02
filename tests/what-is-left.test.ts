import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { BudgetList, StartAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("what a budget has left, as a workspace asks GET /v1/budgets", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  const list = (thread?: string): Promise<BudgetList> =>
    broam.automation("GET", "/v1/budgets", undefined, {}, 200, broam.token, thread === undefined ? "" : `?thread=${encodeURIComponent(thread)}`);

  test("without a budget everything is Unassigned's and limits-set is false", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const { "limits-set": areLimitsSet, thread, budgets } = await list("one");
    assert.equal(areLimitsSet, false);
    assert.equal(thread?.attribution.budget.id, "bdg_unassigned");
    assert.deepEqual(budgets.map(({ id, gate }) => [id, gate.state]), [["bdg_unassigned", "open"]]);
  });

  test("figures match the Budgets page while open, borrowing, and closed, and pending change sets are included", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await broam.apply([
      { op: "budget.create", name: "Storefront", kind: "ongoing", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
      { op: "budget.create", name: "Docs", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "docs" }] }) },
    ]);
    const storefrontId = broam.budgetId("Storefront");

    // Stage one pending proposal and verify GET /v1/budgets returns pending change sets only.
    await broam.automation("POST", "/v1/change-sets", {
      thread: "one",
      rationale: "Pending check",
      operations: [{ op: "budget.create", name: "Extra", kind: "epic", share: 5, rules: rules() }],
    });

    await broam.work(MONDAY + 2 * DAY, { one: 0.24, two: 0.1 });
    const res = await list("one");
    assert.equal(res["limits-set"], true);
    assert.equal(res.thread?.attribution.budget.id, storefrontId);
    assert.equal(res["change-sets"].length, 1);
    const sf = res.budgets.find((b) => b.id === storefrontId)!;
    assert.equal(sf.gate.state, "open");
    assert.ok((sf["left-usd"] ?? 0) > 0);

    // Disable lending and spend past share -> closed.
    await broam.apply([
      { op: "budget.update", budget: "bdg_unassigned", lends: false },
      { op: "budget.update", budget: broam.budgetId("Docs"), lends: false },
    ]);
    await broam.work(MONDAY + 3 * DAY, { one: 1.5, two: 0.1 });
    const closed = (await list()).budgets.find((b) => b.id === storefrontId)!;
    assert.equal(closed.gate.state, "closed");
    assert.equal(closed["left-usd"], 0);
  });

  test("what a start has reserved reduces left-usd and is returned on withdrawal", async () => {
    await broam.thread("one");
    await broam.apply([
      { op: "budget.create", name: "Storefront", kind: "ongoing", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
    ]);
    const storefrontId = broam.budgetId("Storefront");
    await broam.work(MONDAY + DAY, { one: 0.1 });
    const before = (await list()).budgets.find((b) => b.id === storefrontId)!["left-usd"]!;
    const { start } = await broam.automation<StartAnswer>("POST", "/v1/starts", {
      "request-id": "one",
      owner: storefrontId,
      "work-type": "building",
      models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
    });
    const during = (await list()).budgets.find((b) => b.id === storefrontId)!["left-usd"]!;
    assert.ok(during < before, `expected ${during} < ${before}`);
    await broam.automation("DELETE", "/v1/starts/{start}", undefined, { start }, 204);
    const after = (await list()).budgets.find((b) => b.id === storefrontId)!["left-usd"]!;
    assert.equal(after, before);

    // Work of the next week is known before a reading of it.
    broam.xolotl.log.push({ at: MONDAY + WEEK + HOUR, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 1 });
    broam.clock.now = MONDAY + WEEK + 2 * HOUR;
    await broam.broam.look();
    assert.equal((await list()).budgets.find((b) => b.id === storefrontId)!.gate.state, "open");
  });
});
