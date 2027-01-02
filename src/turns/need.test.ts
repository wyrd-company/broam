import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { StoredNeed } from "../store/store.ts";
import type { StoredRunSpan } from "./types.ts";
import {
  amountsWithNeed,
  askNote,
  askOfferOf,
  idsOfNeed,
  medianPercentPerRequest,
  needIdsFromMessage,
  needsIn,
  parseNeedAnswer,
  parseStoredNeedAnswer,
  runSpansAsOf,
  taskQuartilesOn,
} from "./need.ts";
import { questionViewOf } from "./question.ts";
import type { Question } from "./types.ts";

const BY = { issuer: "https://id.example.com", subject: "1", name: "Ana" };

function makePool(charges: readonly Charge[], beforeWeeks: readonly { readonly end: Seconds; readonly works: readonly { readonly workspace: string | null; readonly client: string | null; readonly session: string | null; readonly interval: Seconds; readonly work: number; readonly "work-type": string | null }[] }[] = [], to = MONDAY + 3 * DAY, workPerPercent: number | null = 10): Pool {
  return {
    id: "claude/7d",
    limit: CLAUDE,
    latest: null,
    previous: null,
    learned: null,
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
      provider: "claude", instance: "claudeAgent", model: "m", at: MONDAY + DAY, by: BY, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    const owedRow: Question = {
      workspace: "env-1", thread: "t1", number: 1, heldRun: "r1", message: "m1", run: "ask-1", began: (MONDAY + DAY) * 1000, agent: "claude-code", session: "s1", model: "m", boundFrom: (MONDAY + DAY) * 1000, state: "owed",
    };
    assert.deepEqual(questionViewOf({ press: baseNeed, row: null, removals: [], weekly: [pool], workOf }).phase, "asking");
    assert.equal(questionViewOf({ press: baseNeed, row: null, removals: [], weekly: [pool], workOf }).need?.state, "asking");

    const reqGiven = questionViewOf({
      press: { ...baseNeed, answeredAt: MONDAY + DAY + 10, answer: { kind: "requests", low: 4, high: 8, what: "finish tests" } },
      row: owedRow,
      removals: [], weekly: [pool], workOf,
    }).need;
    assert.deepEqual(reqGiven, { state: "given", low: 1, high: 2, what: "finish tests", how: "4–8 requests at 0.3%" });
    assert.deepEqual(amountsWithNeed([1, 3, 5], reqGiven), [2, 1, 3, 5]);
    assert.deepEqual(amountsWithNeed([1, 3, 5], { ...(reqGiven as Extract<typeof reqGiven, { state: "given" }>), high: 3 }), [3, 1, 5]);

    const taskGiven = questionViewOf({
      press: { ...baseNeed, answeredAt: MONDAY + DAY + 10, answer: { kind: "tasks", tasks: [{ type: "building", low: 1, high: 2 }], what: "two slices" } },
      row: owedRow,
      removals: [], weekly: [pool], workOf,
    }).need;
    assert.deepEqual(taskGiven, { state: "given", low: 4, high: 16, what: "two slices", how: "4–8% a task" });

    // Removed workspace hides a pending press.
    assert.equal(questionViewOf({
      press: baseNeed,
      row: null,
      removals: [{ workspace: "env-1", change: "rem-1", at: MONDAY + DAY + 5, number: 2, settledTo: null, undoneAt: null, undoneNumber: null, rejoinedAt: null, rejoinedNumber: null }],
      weekly: [pool], workOf,
    }).need, null);
  });

  test("needsIn pays solo interval in full (also with multiple requests), splits mixed interval by run time, and ignores un-admitted question spans", () => {
    const whoseOf = ({ session }: Pick<Charge, "session">) => ({ workspace: "env-1", thread: session });
    const budgetOf = () => "shop";

    // Solo interval: hook-admitted question run was the thread's only run, even with 4 model requests -> reserve pays all 2.0%.
    const askRun: StoredRunSpan = { workspace: "env-1", thread: "t1", run: "ask-1", provider: "claude", kind: "asked", needNumber: 7, needAdmittedAt: MONDAY + 10, beganAt: MONDAY + 10, endedAt: MONDAY + 30, beganMs: (MONDAY + 10) * 1000, endedMs: (MONDAY + 30) * 1000 };
    const solo: Charge = { interval: MONDAY, workspace: "env-1", client: "c", session: "t1", model: "m", work: 20, percent: 2.0, requests: 4 };
    const paidSolo = needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [askRun]);
    assert.equal(paidSolo.length, 1);
    close(paidSolo[0]!.percent, 2.0);
    assert.equal(paidSolo[0]!.kind, "need");
    assert.equal(paidSolo[0]!.allowance, "need-7");

    // Un-admitted question span (refused or never asked hook -> needAdmittedAt: null) receives zero reserve payment!
    const unAdmittedAsk: StoredRunSpan = { ...askRun, needAdmittedAt: null };
    assert.deepEqual(needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [unAdmittedAsk]), [], "refused or unasked question span must pay 0 from reserve");

    // Mixed interval: another ordinary run (or un-admitted question run!) ran 60s while admitted ask ran 20s -> reserve pays 20 / (20 + 60) = 25% of 2.0% = 0.5%.
    const otherRun: StoredRunSpan = { workspace: "env-1", thread: "t1", run: "ord-1", provider: "claude", kind: "ordinary", needNumber: null, needAdmittedAt: null, beganAt: MONDAY + 40, endedAt: MONDAY + 100, beganMs: (MONDAY + 40) * 1000, endedMs: (MONDAY + 100) * 1000 };
    const paidMixed = needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [askRun, otherRun]);
    assert.equal(paidMixed.length, 1);
    close(paidMixed[0]!.percent, 0.5);
    const unAdmittedDraftOther: StoredRunSpan = { ...otherRun, kind: "asked", needNumber: 9, needAdmittedAt: null };
    const paidMixedWithOpenDraft = needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [askRun, unAdmittedDraftOther]);
    assert.equal(paidMixedWithOpenDraft.length, 1);
    close(paidMixedWithOpenDraft[0]!.percent, 0.5);

    // Round 3 r5092040667: when the real span ended 1 ms before the next interval boundary, reserve pays 0 in the new interval even if endedAt was recorded 2 s after the boundary.
    const nextInterval = MONDAY + INTERVAL;
    const boundaryAskRun: StoredRunSpan = { workspace: "env-1", thread: "t1", run: "ask-boundary", provider: "claude", kind: "asked", needNumber: 8, needAdmittedAt: nextInterval - 10, beganAt: nextInterval - 10, endedAt: nextInterval + 2, beganMs: (nextInterval - 10) * 1000, endedMs: nextInterval * 1000 - 1 };
    const nextOrdinaryRun: StoredRunSpan = { workspace: "env-1", thread: "t1", run: "ord-next", provider: "claude", kind: "ordinary", needNumber: null, needAdmittedAt: null, beganAt: nextInterval, endedAt: nextInterval + 5, beganMs: nextInterval * 1000 + 500, endedMs: nextInterval * 1000 + 4500 };
    const nextCharge: Charge = { interval: nextInterval, workspace: "env-1", client: "c", session: "t1", model: "m", work: 20, percent: 2.0, requests: 2 };
    assert.deepEqual(needsIn([nextCharge], "claude", nextInterval, whoseOf, budgetOf, [], [boundaryAskRun, nextOrdinaryRun]), []);

    // Interval invariance: what is written for [MONDAY, nextInterval) depends ONLY on what was recorded before nextInterval,
    // even when an end, another run's begin, or hook admission (`needAdmittedAt`) becomes known later.
    const openAsk: StoredRunSpan = { ...askRun, endedAt: null, endedMs: null };
    const openOrd: StoredRunSpan = { ...otherRun, endedAt: null, endedMs: null };
    const lateEndedAsk: StoredRunSpan = { ...askRun, endedAt: nextInterval + 15, endedMs: (MONDAY + 30) * 1000 };
    const lateEndedOrd: StoredRunSpan = { ...otherRun, endedAt: nextInterval + 20, endedMs: (MONDAY + 100) * 1000 };
    const lateDiscoveredOrd: StoredRunSpan = { workspace: "env-1", thread: "t1", run: "ord-late", provider: "claude", kind: "ordinary", needNumber: null, needAdmittedAt: null, beganAt: nextInterval + 5, endedAt: nextInterval + 6, beganMs: (MONDAY + 50) * 1000, endedMs: (MONDAY + 90) * 1000 };
    assert.deepEqual(
      runSpansAsOf([lateEndedAsk, lateEndedOrd, lateDiscoveredOrd], nextInterval),
      runSpansAsOf([openAsk, openOrd], nextInterval),
      "runSpansAsOf projects late ends as open and drops late-recorded begins",
    );
    assert.deepEqual(
      needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [lateEndedAsk, lateEndedOrd, lateDiscoveredOrd]),
      needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [openAsk, openOrd]),
      "needsIn produces identical reserve payments before and after late end/begin writes",
    );
    // Late hook admission recorded at or after nextInterval must not retroactively pay [MONDAY, nextInterval).
    const lateAdmittedAsk: StoredRunSpan = { ...askRun, needAdmittedAt: nextInterval + 1 };
    assert.deepEqual(
      needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [lateAdmittedAsk]),
      [],
      "needAdmittedAt >= to must not back-pay the earlier interval",
    );
    // Refused span recorded inside [MONDAY, nextInterval) does not dilute otherMs; one refused after nextInterval keeps interval invariance.
    const refusedInInterval: StoredRunSpan = { ...otherRun, refusedAt: MONDAY + 41 };
    const paidWithRefused = needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [askRun, refusedInInterval]);
    assert.equal(paidWithRefused.length, 1);
    close(paidWithRefused[0]!.percent, 2.0);
    const refusedAfterInterval: StoredRunSpan = { ...otherRun, refusedAt: nextInterval + 5 };
    const paidWithLateRefused = needsIn([solo], "claude", MONDAY, whoseOf, budgetOf, [], [askRun, refusedAfterInterval]);
    assert.equal(paidWithLateRefused.length, 1);
    close(paidWithLateRefused[0]!.percent, 0.5);
  });
});
