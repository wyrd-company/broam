import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { MONDAY } from "../../tests/told.ts";
import { attribute } from "../labels/declaring.ts";
import { DAY } from "../pools/types.ts";
import { betOf, sendEstimate, sendEstimateByPath, type Bet } from "./bets.ts";
import { NO_RULES } from "../store/books.ts";

suite("estimates of epics", () => {
  const story = () => {
    const all = new Budgeting();
    const [checkout, docs] = [all.epic("Checkout", 10, { threadGroup: "g", estimateUsd: 100 }), all.ongoing("Docs", 10)];
    all.run("INSERT INTO budget_alias VALUES ('shop/checkout', ?, 1), ('docs/site', ?, 0), ('docs', ?, 1)", checkout, docs, docs);
    all.thread("lead", { group: "g", latestRunAt: MONDAY });
    all.thread("other", { latestRunAt: MONDAY });
    const sent = (bet: Bet, workspace = "box", now = MONDAY) => ({ store: all.store, attributions: all.counts, workspace, bet, now });
    const bet = (): unknown[] => {
      const { estimateUsd, tasksTotal, tasksDone } = all.store.books.budget(checkout)!;
      return [estimateUsd, tasksTotal, tasksDone];
    };
    return { all, checkout, docs, sent, bet };
  };
  /** Nothing was made, and nobody was told of a plan. */
  const nothingIsNew = (all: Budgeting, count: number): void => assert.deepEqual([all.store.books.budgets().length, all.sql("SELECT 1 FROM audit_event").length], [count, 0]);

  test("one comes from a thread that counts for the epic, and is written down with what was there", () => {
    const { all, checkout, sent, bet } = story();
    sendEstimate(sent({ usd: 120, tasksTotal: 9 }), checkout, "lead");
    sendEstimate(sent({ usd: 120, tasksDone: 2 }), checkout, "lead");
    sendEstimate(sent({ usd: 120 }), checkout, "lead");
    assert.deepEqual(bet(), [120, 9, 2]);
    const events = all.sql("SELECT origin, actor_json, diff_json FROM audit_event");
    assert.equal(events.length, 2, "what changes nothing is no change");
    assert.deepEqual(JSON.parse(events[0]!["actor_json"] as string), { kind: "agent", workspace: "box", thread: "lead", authority: null });
    const target = { kind: "budget", id: checkout, name: "Checkout" };
    assert.deepEqual(JSON.parse(events[0]!["diff_json"] as string), [{ target, field: "estimate-usd", before: 100, after: 120 }, { target, field: "tasks-total", before: null, after: 9 }]);
  });

  test("any other thread is refused, and so is anything that is no active epic", () => {
    const { all, checkout, docs, sent, bet } = story();
    const refused = (budget: string, thread: string, code: string): void => void assert.throws(() => sendEstimate(sent({ usd: 1 }), budget, thread), { code });
    refused(checkout, "other", "epic-not-this-thread");
    refused(docs, "lead", "not-an-epic");
    refused("bdg_unassigned", "other", "not-an-epic");
    refused("bdg_01KE3V8Q4N7X2M5R9T0C6B1DFG", "lead", "unknown-budget");
    all.change((edit) => edit.close(checkout));
    refused(checkout, "lead", "epic-closed");
    assert.deepEqual(bet(), [100, null, null]);
    nothingIsNew(all, 3);
  });

  test("a path changes only the epic that had it, and never the budget that an epic without one counts in", () => {
    const { all, checkout, docs, sent, bet } = story();
    for (const path of ["docs/site", "docs", "unassigned", "gizmo", "gizmo/plan", docs]) assert.throws(() => sendEstimateByPath(sent({ usd: 1 }), path), { code: "no-epic-budget" }, path);
    assert.equal(all.store.books.budget(docs)!.estimateUsd, null);
    nothingIsNew(all, 3);
    assert.throws(() => sendEstimateByPath(sent({ usd: 1 }, "lab"), "shop/checkout"), { code: "epic-not-this-workspace" });
    assert.throws(() => sendEstimateByPath(sent({ usd: 1 }, "box", MONDAY + 8 * DAY), "shop/checkout"), { code: "epic-not-this-workspace" });
    sendEstimateByPath(sent({ usd: 1 }), "shop/checkout");
    assert.deepEqual(bet(), [1, null, null]);
    assert.equal(JSON.parse(all.sql("SELECT actor_json FROM audit_event")[0]!["actor_json"] as string).thread, null);
    assert.notEqual(checkout, docs);
  });

  test("an epic that a place leads to takes it too", () => {
    const { all, sent } = story();
    const placed = all.epic("Placed", 10, { rules: { ...NO_RULES, workspaces: ["lab"] } });
    all.thread("there", { workspace: "lab" });
    sendEstimate(sent({ usd: 5 }, "lab"), placed, "there");
    attribute(all.store, [{ workspace: "lab", thread: "there" }], "bdg_unassigned", "cs_1", MONDAY);
    assert.throws(() => sendEstimate(sent({ usd: 6 }, "lab"), placed, "there"), { code: "epic-not-this-thread" });
  });

  test("what 0.2 sent is the most that one provider would take for all of it", () => {
    const line = (provider: "claude" | "codex", usd: number) => ({ provider, "work-type": "building", usd });
    assert.deepEqual(betOf({ work: [line("claude", 300), line("claude", 80), line("codex", 360)], tasks: 12, "finished-tasks": 3 }), { usd: 380, tasksTotal: 12, tasksDone: 3 });
    assert.deepEqual(betOf({ work: [] }), {});
    assert.deepEqual(betOf({ "estimate-usd": 50, "tasks-done": 0 }), { usd: 50, tasksDone: 0 });
  });
});
