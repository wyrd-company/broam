import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Charge } from "../pools/measure.ts";
import { INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { StoredOverride } from "../store/store.ts";
import { belongsToPeriod, isOverrideActiveInInterval, overrideUsedOn, overridesIn, remainingOf } from "./overrides.ts";

const PERSON = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const override = (number: number, rest: Partial<StoredOverride> = {}): StoredOverride => ({
  number,
  id: `override-${number}`,
  changeId: `press-${number}`,
  workspace: "box",
  thread: "t1",
  provider: "claude",
  model: "claude-opus-5-6",
  amount: 3,
  at: MONDAY + 60,
  by: PERSON,
  withdrawnAt: null,
  withdrawnNumber: null,
  pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: MONDAY, until: MONDAY + WEEK, settledUsed: null }],
  ...rest,
});
const charge = (thread: string, percent: number, interval: Seconds = MONDAY): Charge => ({ interval, workspace: "box", client: "box", session: thread, model: "claude-opus-5-6", work: percent, percent });

suite("override rules", () => {
  test("belongsToPeriod keeps overrides inside their own period, across normal and early resets", () => {
    const o = override(1, { at: MONDAY + 100 });
    assert.equal(belongsToPeriod(o, CLAUDE, { prevEnd: 0, end: null, resetsAt: MONDAY + WEEK }), true);
    assert.equal(belongsToPeriod(o, CLAUDE, { prevEnd: 0, end: MONDAY + 200, resetsAt: MONDAY + WEEK }), true);
    assert.equal(belongsToPeriod(o, CLAUDE, { prevEnd: MONDAY + 200, end: null, resetsAt: MONDAY + WEEK }), false, "next period after early reset");
    assert.equal(belongsToPeriod(o, CLAUDE, { prevEnd: 0, end: MONDAY + 50, resetsAt: MONDAY + WEEK }), false, "earlier period ended before grant");
    assert.equal(belongsToPeriod(o, { ...CLAUDE, window: "7d-fable" }, { prevEnd: 0, end: null, resetsAt: MONDAY + WEEK }), false, "another pool");
  });

  test("isOverrideActiveInInterval covers intervals ending after grant and started before withdrawal", () => {
    const o = override(1, { at: MONDAY + INTERVAL + 60, withdrawnAt: MONDAY + 3 * INTERVAL + 60 });
    assert.equal(isOverrideActiveInInterval(o, MONDAY), false, "ended before grant");
    assert.equal(isOverrideActiveInInterval(o, MONDAY + INTERVAL), true, "ends after grant");
    assert.equal(isOverrideActiveInInterval(o, MONDAY + 2 * INTERVAL), true, "before withdrawal");
    assert.equal(isOverrideActiveInInterval(o, MONDAY + 3 * INTERVAL), true, "began before withdrawal");
    assert.equal(isOverrideActiveInInterval(o, MONDAY + 4 * INTERVAL), false, "began after withdrawal");
    assert.equal(isOverrideActiveInInterval(override(2, { at: MONDAY + 60, withdrawnAt: MONDAY + 60 }), MONDAY), false, "withdrawn in the same second as granted");
  });

  test("overrideUsedOn reads recorded payments across open, past-reset-unsettled, and settled weeks", () => {
    const open = override(1);
    const paid = [
      { kind: "override" as const, allowance: "override-1", percent: 0.5 },
      { kind: "override" as const, allowance: "override-1", percent: 0.3 },
      { kind: "override" as const, allowance: "override-2", percent: 2 },
      { kind: "returning" as const, allowance: null, percent: 1 },
    ];
    // Open or past-reset before settlement: settledUsed is null, so payments come from paid rows.
    assert.ok(Math.abs(overrideUsedOn(open, open.pools[0]!, () => paid) - 0.8) < 1e-9);
    // Settled: settledUsed is written and paid rows for the settled week are gone.
    const settledPool = { ...open.pools[0]!, settledUsed: 0.8 };
    assert.equal(overrideUsedOn(open, settledPool, () => []), 0.8);
  });

  test("remainingOf never goes below zero and is Infinity for no-limit", () => {
    assert.equal(remainingOf(3, 1.2), 1.8);
    assert.equal(remainingOf(3, 4), 0);
    assert.equal(remainingOf("no-limit", 99), Infinity);
  });

  test("overridesIn pays a thread's own override before its parent's, stacks older before newer, and handles no-limit", () => {
    const parent1 = override(1, { thread: "parent", amount: 2 });
    const parent2 = override(2, { thread: "parent", amount: 3 });
    const child = override(3, { thread: "child", amount: 1 });
    const paid = overridesIn(
      [charge("child", 3.5), charge("other", 2)],
      [parent1, parent2, child],
      new Map([["override-1", 0.5]]),
      ({ session }) => ({ workspace: "box", thread: session }),
      (_ws, thread) => (thread === "child" ? ["child", "parent"] : [thread]),
      () => "shop",
    );
    assert.deepEqual(paid.map(({ allowance, percent }) => [allowance, percent]), [
      ["override-3", 1],
      ["override-1", 1.5],
      ["override-2", 1],
    ]);

    const unlimited = override(4, { thread: "other", amount: "no-limit" });
    const paidUnlimited = overridesIn(
      [charge("other", 25)],
      [unlimited],
      new Map(),
      ({ session }) => ({ workspace: "box", thread: session }),
      (_ws, thread) => [thread],
      () => "shop",
    );
    assert.deepEqual(paidUnlimited.map(({ allowance, percent }) => [allowance, percent]), [["override-4", 25]]);
  });
});
