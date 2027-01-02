import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import type { CloseAnswer, EpicFinished, ErrorAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("epic closure, reopen, and legacy finish compatibility", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  test("an epic closes via Change Set, moves to closed-budgets, and reopens with a fresh share", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.1 });
    await broam.apply([
      { op: "budget.create", name: "Checkout", kind: "epic", share: 20, rules: rules({ projects: [{ workspace: broam.box.id, project: "shop" }] }) },
    ]);
    const epicId = broam.budgetId("Checkout");

    await broam.apply([{ op: "budget.close", budget: epicId }]);
    const choices = await broam.person("choices", {});
    assert.ok(choices["closed-budgets"].some((b) => b.id === epicId));
    assert.equal((await broam.person("budgets", {})).budgets.some((b) => b.id === epicId), false);

    await broam.apply([{ op: "budget.reopen", budget: epicId, share: 15 }]);
    const reopened = (await broam.person("budgets", {})).budgets.find((b) => b.id === epicId);
    assert.equal(reopened?.share, 15);
  });

  test("POST /v1/budgets/{budget}/close closes directly with thread-bound auto-close-grant and stages a proposal otherwise", async () => {
    await broam.thread("lead");
    await broam.thread("worker");
    await broam.work(MONDAY + DAY, { lead: 0.1 });

    await broam.apply([
      {
        op: "budget.create",
        name: "AutoEpic",
        kind: "epic",
        share: 15,
        rules: rules(),
        "auto-close-grant": { kind: "thread", workspace: broam.box.id, thread: "lead" },
      },
    ]);
    const epicId = broam.budgetId("AutoEpic");

    // Different thread without grant -> stages a closure proposal.
    const staged = await broam.automation<CloseAnswer>("POST", "/v1/budgets/{budget}/close", { thread: "worker", rationale: "Worker done" }, { budget: epicId });
    assert.equal(staged.outcome, "proposed");
    assert.ok(typeof staged["change-set-id"] === "string");

    // Granted thread -> closes immediately.
    const closed = await broam.automation<CloseAnswer>("POST", "/v1/budgets/{budget}/close", { thread: "lead", rationale: "Lead done" }, { budget: epicId });
    assert.equal(closed.outcome, "closed");
    assert.equal((await broam.person("budgets", {})).budgets.some((b) => b.id === epicId), false);

    // Closing an already closed epic is idempotent with already: true.
    const again = await broam.automation<CloseAnswer>("POST", "/v1/budgets/{budget}/close", { thread: "lead", rationale: "Again" }, { budget: epicId });
    assert.equal(again.outcome, "closed");
    assert.equal(again.already, true);
  });

  test("legacy POST /v1/owners/{owner}/finish enforces direct alias, active epic kind, and auto-close-grant", async () => {
    await broam.thread("lead");
    await broam.work(MONDAY + HOUR, { lead: 0.1 });

    await broam.apply([
      {
        op: "budget.create",
        name: "LegacyEpic",
        kind: "epic",
        share: 10,
        rules: rules(),
        "auto-close-grant": { kind: "thread", workspace: broam.box.id, thread: "lead" },
      },
      {
        op: "budget.create",
        name: "LegacyOngoing",
        kind: "ongoing",
        share: 10,
        rules: rules(),
      },
    ]);
    const epicId = broam.budgetId("LegacyEpic");
    const ongoingId = broam.budgetId("LegacyOngoing");

    const db = new DatabaseSync(join(broam.dataDir(), "broam.db"));
    try {
      db.prepare("INSERT INTO budget_alias (legacy_owner, budget_id, is_direct) VALUES (?, ?, 1)").run("shop/legacy-epic", epicId);
      db.prepare("INSERT INTO budget_alias (legacy_owner, budget_id, is_direct) VALUES (?, ?, 0)").run("shop/indirect-epic", epicId);
      db.prepare("INSERT INTO budget_alias (legacy_owner, budget_id, is_direct) VALUES (?, ?, 1)").run("shop/ongoing", ongoingId);
    } finally {
      db.close();
    }
    await broam.broam.look();

    // Non-direct alias -> 404 no-epic-budget.
    const indirect = await broam.automation<ErrorAnswer>("POST", "/v1/owners/{product}/{epic}/finish", { thread: "lead", "report-id": "r-indirect" }, { product: "shop", epic: "indirect-epic" }, 404);
    assert.equal(indirect.error.code, "no-epic-budget");

    // Ongoing budget -> 404 no-epic-budget.
    const ongoing = await broam.automation<ErrorAnswer>("POST", "/v1/owners/{product}/{epic}/finish", { thread: "lead", "report-id": "r-ongoing" }, { product: "shop", epic: "ongoing" }, 404);
    assert.equal(ongoing.error.code, "no-epic-budget");

    // Direct active epic with grant -> closes.
    const finished = await broam.automation<EpicFinished>("POST", "/v1/owners/{product}/{epic}/finish", { thread: "lead", "report-id": "r-done", rationale: "Done" }, { product: "shop", epic: "legacy-epic" });
    assert.equal(finished.returned?.share, 10);
    assert.equal((await broam.person("budgets", {})).budgets.some((b) => b.id === epicId), false);
  });
});
