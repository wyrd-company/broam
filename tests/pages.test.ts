import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import { DAY } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("0.3 People pages and pagination", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  test("budgets, budget, choices, threads, change-sets, audit, report, environments, and notifications all match the 0.3 schema", async () => {
    await broam.thread("t1");
    await broam.thread("t2", { project: "docs" });
    await broam.work(MONDAY + DAY, { t1: 0.2, t2: 0.1 });

    await broam.apply([
      { op: "budget.create", name: "Storefront", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
      { op: "budget.create", name: "Docs", kind: "ongoing", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "docs" }] }) },
    ]);
    const storefrontId = broam.budgetId("Storefront");

    const page = await broam.person("budgets", {});
    assert.equal(page["limits-set"], true);
    assert.ok(page.budgets.some((b) => b.id === storefrontId && b.share === 30));
    assert.ok(page.budgets.some((b) => b.id === "bdg_unassigned"));

    const open = await broam.person("budget", { budget: storefrontId });
    assert.equal(open.budget.id, storefrontId);
    assert.equal(open.next, null);

    const choices = await broam.person("choices", {});
    assert.ok(choices.budgets.some((b) => b.id === storefrontId));

    const threads = await broam.person("threads", {});
    assert.ok(threads.threads.some((t) => t.thread.thread === "t1"));
    assert.equal(threads.next, null);

    const envs = await broam.person("environments", {});
    assert.equal(envs.environments.length, 1);
    assert.equal(envs.next, null);

    const changeSets = await broam.person("change-sets", { status: "decided" });
    assert.equal(changeSets["change-sets"].length, 1);
    assert.equal(changeSets.next, null);

    const audit = await broam.person("audit", {});
    assert.ok(audit.events.length >= 1);
    assert.equal(audit.next, null);

    const report = await broam.person("report", {});
    assert.equal(report.next, null);

    const notifications = await broam.person("notifications", {});
    assert.ok(Array.isArray(notifications.notifications));
  });
});
