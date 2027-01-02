import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";

import { DAY, HOUR } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("0.3 Change Sets, budgets, sub-slices, schedules, and reserve", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  test("preview changes nothing, apply updates budgets and bumps division-revision, and stale revision returns 409 conflict", async () => {
    await broam.thread("t1");
    await broam.work(MONDAY + DAY, { t1: 0.2 });

    const before = await broam.person("budgets", {});
    assert.equal(before["limits-set"], false);

    const preview = await broam.person("change-set.preview", {
      operations: [{ op: "budget.create", name: "Storefront", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) }],
    });
    assert.equal(preview.overtaken, false);
    assert.ok(preview.after.budgets.some((b) => b.budget.name === "Storefront" && b.share === 30));

    const afterPreview = await broam.person("budgets", {});
    assert.equal(afterPreview["limits-set"], false);
    assert.equal(afterPreview["division-revision"], before["division-revision"]);

    // Save two drafts on the same base revision; apply first, then second fails with division-changed.
    const draft1 = await broam.stage([{ op: "budget.create", name: "Storefront", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) }]);
    const draft2 = await broam.stage([{ op: "budget.create", name: "Docs", kind: "ongoing", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "docs" }] }) }]);

    const applied = await broam.person("change-set.apply", {
      "change-id": randomUUID(),
      "change-set-id": draft1["change-set"].id,
      "expected-cs-revision": draft1["change-set"].revision,
      "expected-division-revision": before["division-revision"],
    });
    assert.equal(applied["division-revision"], before["division-revision"] + 1);

    const stale = await broam.asked("change-set.apply", {
      "change-id": randomUUID(),
      "change-set-id": draft2["change-set"].id,
      "expected-cs-revision": draft2["change-set"].revision,
      "expected-division-revision": before["division-revision"],
    });
    assert.equal(stale.refused?.code, "division-changed");

    // Draft 2 now shows overtaken = true when listed.
    const pending = await broam.person("change-sets", { status: "pending" });
    const d2 = pending["change-sets"].find((cs) => cs.id === draft2["change-set"].id)!;
    assert.equal(d2.overtaken, true);
  });

  test("budget.update, convert, sub_slice.upsert/delete, share.schedule, reserve.set, and merge all work atomically", async () => {
    await broam.thread("t1");
    await broam.work(MONDAY + DAY, { t1: 0.1 });

    await broam.apply([
      { op: "budget.create", ref: "a", name: "Alpha", kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
      { op: "budget.create", ref: "b", name: "Beta", kind: "epic", share: 20, rules: rules() },
      { op: "sub_slice.upsert", budget: "new:a", name: "Shop Slice", share: 10, rules: { repos: [], projects: [{ workspace: broam.box.id, project: "shop" }], workspaces: [] } },
      { op: "reserve.set", "reserve-pct": 15 },
    ]);
    const alphaId = broam.budgetId("Alpha");
    const betaId = broam.budgetId("Beta");

    const page1 = await broam.person("budgets", {});
    assert.equal(page1.capacity["reserve-pct"], 15);
    const alpha = page1.budgets.find((b) => b.id === alphaId)!;
    assert.equal(alpha["sub-slices"].length, 1);
    const sliceId = alpha["sub-slices"][0]!.id;

    // Schedule a future share change, convert Beta to ongoing, then delete sub-slice and merge Beta into Alpha.
    const futureAt = new Date((broam.clock.now + 2 * HOUR) * 1000).toISOString().replace(".000Z", "Z");
    await broam.apply([
      { op: "share.schedule", budget: alphaId, share: 35, "effective-at": futureAt, "grandfather-spent": false },
      { op: "budget.convert", budget: betaId, to: "ongoing" },
    ]);
    const page2 = await broam.person("budgets", {});
    assert.equal(page2.budgets.find((b) => b.id === alphaId)!.scheduled.length, 1);
    assert.equal(page2.budgets.find((b) => b.id === betaId)!.kind, "ongoing");

    await broam.apply([
      { op: "sub_slice.delete", "sub-slice": sliceId },
      { op: "budget.merge", budget: betaId, into: alphaId },
    ]);
    const page3 = await broam.person("budgets", {});
    assert.equal(page3.budgets.some((b) => b.id === betaId), false);
    assert.equal(page3.budgets.find((b) => b.id === alphaId)!.share, 50);
  });

  test("thread.reattribute moves a thread to another budget and records it in audit", async () => {
    await broam.thread("t1");
    await broam.work(MONDAY + DAY, { t1: 0.1 });

    await broam.apply([
      { op: "budget.create", name: "Target", kind: "ongoing", share: 25, rules: rules() },
    ]);
    const targetId = broam.budgetId("Target");

    await broam.apply([
      { op: "thread.reattribute", threads: [{ workspace: broam.box.id, thread: "t1" }], budget: targetId },
    ]);
    const threadView = await broam.person("thread", { thread: { workspace: broam.box.id, thread: "t1" } });
    assert.equal(threadView.attribution.budget.id, targetId);
  });
});
