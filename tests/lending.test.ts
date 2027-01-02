import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import { DAY, HOUR } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("combined capacity lending in 0.3", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  test("a budget borrows from lending peers past its share, and closes when lending is turned off or never-borrows is set", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await broam.apply([
      { op: "budget.create", name: "Storefront", kind: "ongoing", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
      { op: "budget.create", name: "Docs", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "docs" }] }) },
    ]);
    const storefrontId = broam.budgetId("Storefront");
    const docsId = broam.budgetId("Docs");

    // Spend past Storefront's 20% share while Docs & Unassigned lend.
    await broam.work(MONDAY + 2 * DAY, { one: 0.6, two: 0.05 });
    const borrowing = (await broam.person("budgets", {})).budgets.find((b) => b.id === storefrontId)!;
    assert.equal(borrowing.gate.state, "open");
    assert.ok(borrowing["spent-7d-usd"] > (borrowing["allowance-usd"] ?? 0));

    // Setting never-borrows closes Storefront immediately.
    await broam.apply([{ op: "budget.update", budget: storefrontId, "never-borrows": true }]);
    const closed = (await broam.person("budgets", {})).budgets.find((b) => b.id === storefrontId)!;
    assert.equal(closed.gate.state, "closed");

    // Re-enabling borrowing but turning off lending on peers also keeps Storefront closed.
    await broam.apply([
      { op: "budget.update", budget: storefrontId, "never-borrows": false },
      { op: "budget.update", budget: docsId, lends: false },
      { op: "budget.update", budget: "bdg_unassigned", lends: false },
    ]);
    await broam.work(MONDAY + 2 * DAY + HOUR, { one: 0.1 });
    assert.equal((await broam.person("budgets", {})).budgets.find((b) => b.id === storefrontId)!.gate.state, "closed");
  });
});
