import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { StoredNeed } from "../store/store.ts";
import {
  amountsWithNeed,
  askNote,
  askOfferOf,
  idsOfNeed,
  medianPercentPerRequest,
  needIdsFromMessage,
  needsIn,
  needViewOf,
  parseNeedAnswer,
  parseStoredNeedAnswer,
  taskQuartilesOn,
} from "./need.ts";

const BY = { issuer: "https://id.example.com", subject: "1", name: "Ana" };

function makePool(charges: readonly Charge[], beforeWeeks: readonly { readonly end: Seconds; readonly works: readonly { readonly workspace: string | null; readonly client: string | null; readonly session: string | null; readonly interval: Seconds; readonly work: number; readonly "work-type": string | null }[] }[] = [], to = MONDAY + 3 * DAY, workPerPercent: number | null = 10): Pool {
  return {
    id: "claude/7d",
    limit: CLAUDE,
    latest: null,
    previous: null,
    endedAt: null,
    prevEnd: 0,
    firstReadAt: null,
    charges,
    noted: { parts: new Map(), back: new Map(), drawn: 0, paid: [], overrideUsed: new Map() },
    before: () => beforeWeeks.map((one) => ({ start: one.end - WEEK, end: one.end, resetsAt: one.end, divided: 0, before: 0, outside: 0, charges: [], works: one.works.map((w) => ({ ...w, model: "claude-opus-5-6", owner: null, operator: null })) })),
    state: {
      status: "begun",
      used: 40,
      estimated: false,
      readAt: to,
      notDivided: 0,
      present: { start: MONDAY, end: null, resetsAt: MONDAY + WEEK, from: MONDAY, to, divided: 40, before: 0, outside: 0, charges, workPerPercent },
    },
  };
}

suite("need question parsing, pricing, offers, and reserve accounting", () => {
  test("idsOfNeed and needIdsFromMessage round-trip and reject other messages", () => {
    const ids = idsOfNeed("press-1", "run:with:colons");
    assert.deepEqual(ids, { command: "broam:need:press-1:run:with:colons", message: "broam:need:press-1:run:with:colons:message" });
    assert.deepEqual(needIdsFromMessage(ids.message), { pressId: "press-1", heldRun: "run:with:colons" });
    assert.equal(needIdsFromMessage("broam:move:press-1:run-1:message"), null);
    assert.equal(needIdsFromMessage("user-draft-1"), null);
  });

  test("askNote distinguishes ordinary threads from orchestrators with started child threads", () => {
    assert.match(askNote(0), /requests/u);
    assert.match(askNote(2, ["building", "review"]), /building, review/u);
  });

  test("parseNeedAnswer parses ranges, strips control chars, bounds length, and rejects adversarial or out-of-range outputs", () => {
    assert.deepEqual(parseNeedAnswer("4-8 requests: update the handler and run tests", "requests"), {
      kind: "requests", low: 4, high: 8, what: "update the handler and run tests",
    });
    assert.deepEqual(parseNeedAnswer("  3 to 5 model turns — check edge cases\nsecond line ignored", "requests"), {
      kind: "requests", low: 3, high: 5, what: "check edge cases",
    });
    assert.deepEqual(parseNeedAnswer("6 steps: finish refactor", "requests"), {
      kind: "requests", low: 6, high: 6, what: "finish refactor",
    });
    // Strips control characters and bounds `what` to 200 chars.
    const noisy = `2-4 requests: \u0000\u0007${"x".repeat(250)}`;
    const parsed = parseNeedAnswer(noisy, "requests");
    assert.equal(parsed.kind, "requests");
    if (parsed.kind === "requests") {
      assert.equal(parsed.what.length, 200);
      assert.ok(parsed.what.endsWith("…"));
      assert.ok(!/[\u0000-\u001F\u007F]/u.test(parsed.what));
    }
    // Rejects inverted ranges, zero, huge numbers (no suffix-digit match!), negative numbers, decimals, and gibberish.
    for (const bad of [
      null,
      undefined,
      "",
      "   \n\t ",
      "8-4 requests: inverted",
      "0 requests: none",
      "-5 requests: negative",
      "1.5 requests: decimal",
      "10500 requests: huge number must not match 500",
      "1001 requests: over cap",
      "I am not sure how long this will take",
      "<script>alert(1)</script>",
    ]) {
      assert.deepEqual(parseNeedAnswer(bad, "requests"), { kind: "none" }, `expected none for ${JSON.stringify(bad)}`);
    }
    // Tasks mode for orchestrators, with fallback to requests if the agent answered in requests.
    assert.deepEqual(parseNeedAnswer("2-3 building, 1-2 review: finish remaining tasks", "tasks"), {
      kind: "tasks",
      tasks: [{ type: "building", low: 2, high: 3 }, { type: "review", low: 1, high: 2 }],
      what: "finish remaining tasks",
    });
    assert.deepEqual(parseNeedAnswer("5-7 requests: wrap up plan", "tasks"), {
      kind: "requests", low: 5, high: 7, what: "wrap up plan",
    });
    assert.deepEqual(parseNeedAnswer("2-3 requests: should not parse as task type 'requests'", "tasks"), {
      kind: "requests", low: 2, high: 3, what: "should not parse as task type 'requests'",
    });
    // Stored JSON validation falls back to none on corrupt or out-of-range payloads.
    assert.deepEqual(parseStoredNeedAnswer("not-json"), { kind: "none" });
    assert.deepEqual(parseStoredNeedAnswer(JSON.stringify({ kind: "requests", low: 10, high: 2, what: "" })), { kind: "none" });
    assert.deepEqual(parseStoredNeedAnswer(JSON.stringify({ kind: "requests", low: 2, high: 5, what: "ok" })), { kind: "requests", low: 2, high: 5, what: "ok" });
  });

  test("medianPercentPerRequest and askOfferOf compute weighted median cost and worth-it threshold", () => {
    const workOf = ({ session }: Pick<Charge, "session">) => ({ workspace: "env-1", thread: session, purpose: { "work-type": null } });
    // Charges: 3 requests at 0.2% each (work=6, reqs=3, wpp=10) and 1 request at 1.0% (work=10, reqs=1, wpp=10).
    // Weighted median of [0.2 (w=3), 1.0 (w=1)] is 0.2%.
    const charges: Charge[] = [
      { interval: MONDAY, workspace: "env-1", client: "c", session: "t1", model: "m", work: 6, percent: 0.6, requests: 3 },
      { interval: MONDAY + INTERVAL, workspace: "env-1", client: "c", session: "t1", model: "m", work: 10, percent: 1.0, requests: 1 },
    ];
    const pool = makePool(charges);
    close(medianPercentPerRequest(pool, workOf, "env-1", "t1")!, 0.2);
    assert.equal(medianPercentPerRequest(pool, workOf, "env-1", "t-empty"), null);
    // Extra historical samples are used when the current week has no charges for the thread yet.
    close(medianPercentPerRequest(pool, workOf, "env-1", "t-empty", [{ work: 5, requests: 2 }])!, 0.25);

    const offer = askOfferOf({ weekly: [pool], workOf, workspace: "env-1", thread: "t1", startedThreads: 0, hasNeed: false });
    assert.deepEqual(offer, { cost: 0.2, "worth-it": true, used: 1.6, "started-threads": 0 });
    assert.equal(askOfferOf({ weekly: [pool], workOf, workspace: "env-1", thread: "t1", startedThreads: 0, hasNeed: true }), null);

    // Below 1% used and 0 started threads -> worth-it is false; with startedThreads > 0 -> worth-it is true.
    const smallPool = makePool([{ interval: MONDAY, workspace: "env-1", client: "c", session: "t2", model: "m", work: 4, percent: 0.4, requests: 2 }]);
    assert.equal(askOfferOf({ weekly: [smallPool], workOf, workspace: "env-1", thread: "t2", startedThreads: 0, hasNeed: false })?.["worth-it"], false);
    assert.equal(askOfferOf({ weekly: [smallPool], workOf, workspace: "env-1", thread: "t2", startedThreads: 2, hasNeed: false })?.["worth-it"], true);
  });

  test("taskQuartilesOn and needViewOf turn request and task answers into ranges and put high first in amountsWithNeed", () => {
    const workOf = ({ session }: Pick<Charge, "session">) => ({ workspace: "env-1", thread: session, purpose: { "work-type": "building" } });
    // Five finished threads from the previous week with percent used: 2, 4, 6, 8, 10 -> Q1 = 4, Q3 = 8.
    const finished = [2, 4, 6, 8, 10].map((pct, i) => ({
      workspace: "env-1", client: "c", session: `done-${i}`, interval: MONDAY - 2 * DAY, work: pct * 10, "work-type": "building",
    }));
    const current: Charge[] = [
      { interval: MONDAY + 3 * DAY - INTERVAL, workspace: "env-1", client: "c", session: "t1", model: "m", work: 5, percent: 0.5, requests: 2 },
    ];
    const pool = makePool(current, [{ end: MONDAY, works: finished }]);
    const q = taskQuartilesOn(pool, workOf);
    assert.deepEqual(q.byType.get("building"), { q1: 4, q3: 8 });

    const baseNeed: StoredNeed = {
      number: 1, changeId: "p1", workspace: "env-1", thread: "t1", heldRun: "r1", messageId: "m1",
      provider: "claude", instance: "claudeAgent", model: "m", at: MONDAY + DAY, by: BY, askRun: null, askBeganAt: null, answeredAt: null, answer: null, endedAt: null,
    };
    assert.equal(needViewOf({ stored: baseNeed, removals: [], weekly: [pool], workOf })?.state, "asking");

    const reqGiven = needViewOf({
      stored: { ...baseNeed, answeredAt: MONDAY + DAY + 10, answer: { kind: "requests", low: 4, high: 8, what: "finish tests" } },
      removals: [], weekly: [pool], workOf,
    });
    assert.deepEqual(reqGiven, { state: "given", low: 1, high: 2, what: "finish tests", how: "4–8 requests at 0.3%" });
    assert.deepEqual(amountsWithNeed([1, 3, 5], reqGiven), [2, 1, 3, 5]);
    assert.deepEqual(amountsWithNeed([1, 3, 5], { ...reqGiven!, high: 3 } as typeof reqGiven), [3, 1, 5]);

    const taskGiven = needViewOf({
      stored: { ...baseNeed, answeredAt: MONDAY + DAY + 10, answer: { kind: "tasks", tasks: [{ type: "building", low: 1, high: 2 }], what: "two slices" } },
      removals: [], weekly: [pool], workOf,
    });
    assert.deepEqual(taskGiven, { state: "given", low: 4, high: 16, what: "two slices", how: "4–8% a task" });

    // Removed workspace hides its need.
    assert.equal(needViewOf({
      stored: baseNeed,
      removals: [{ workspace: "env-1", change: "rem-1", at: MONDAY + DAY + 5, number: 2, settledTo: null, undoneAt: null, undoneNumber: null, rejoinedAt: null, rejoinedNumber: null }],
      weekly: [pool], workOf,
    }), null);
  });

  test("needsIn pays solo interval in full and caps shared interval to one request's share", () => {
    const need: StoredNeed = {
      number: 7, changeId: "p7", workspace: "env-1", thread: "t1", heldRun: "r1", messageId: "m1",
      provider: "claude", instance: "claudeAgent", model: "m", at: MONDAY, by: BY, askRun: "ask-1", askBeganAt: MONDAY + 10, answeredAt: MONDAY + 20, answer: { kind: "none" }, endedAt: null,
    };
    const whoseOf = ({ session }: Pick<Charge, "session">) => ({ workspace: "env-1", thread: session });
    const budgetOf = () => "shop";

    const solo: Charge = { interval: MONDAY, workspace: "env-1", client: "c", session: "t1", model: "m", work: 2, percent: 0.4, requests: 1 };
    const paidSolo = needsIn([solo], [need], MONDAY, whoseOf, budgetOf);
    assert.equal(paidSolo.length, 1);
    close(paidSolo[0]!.percent, 0.4);
    assert.equal(paidSolo[0]!.kind, "need");
    assert.equal(paidSolo[0]!.allowance, "need-7");

    // Shared interval: 3 ordinary requests + 1 ask request = 4 requests totaling 2.0% -> ask pays 0.5%, leaving 1.5% ordinary.
    const shared: Charge = { interval: MONDAY, workspace: "env-1", client: "c", session: "t1", model: "m", work: 20, percent: 2.0, requests: 4 };
    const paidShared = needsIn([shared], [need], MONDAY, whoseOf, budgetOf);
    assert.equal(paidShared.length, 1);
    close(paidShared[0]!.percent, 0.5);
  });
});
