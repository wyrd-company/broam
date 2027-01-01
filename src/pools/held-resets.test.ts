import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { HeldReset } from "../store/store.ts";
import { dueResets } from "./held-resets.ts";
import { resetNameOf } from "./limits.ts";
import { DAY, HOUR } from "./types.ts";

const FABLE = limit("claude", "7d-fable");
const SHORT = limit("claude", "5h", 5 * HOUR);
const ALL = ["5h", "7d", "7d-fable"];

suite("a held reset is due", () => {
  type Held = readonly [refills: readonly string[] | null, expiresIn: number | null];
  /** Half of Claude's week and of Fable's has passed, with so much used of each, and the short limit is used up. */
  const due = ([claude, fable]: readonly [number, number], ...held: readonly Held[]) =>
    dueResets(held.map(([refills, expiresIn]): HeldReset => ({ provider: "claude", expiresAt: expiresIn === null ? null : MONDAY + expiresIn, count: 1, refills, givesBack: false })), standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: claude }, resetsIn: 3.5 * DAY }), poolOf(FABLE, { by: { a: fable }, resetsIn: 3 * DAY }), poolOf(SHORT, { used: 100, resetsIn: HOUR }), poolOf(limit("codex", "7d"), { by: { a: 95 }, resetsIn: 3.5 * DAY })]).pools.values(), MONDAY)
      .map(({ due: one }) => (one === null ? null : one.because === "runs-out" ? [one.pool, one.claimBy - MONDAY] : [(one.claimBy - MONDAY) / HOUR]));

  test("when a limit that it refills is down to its reserve, and not when that is only forecast", () => {
    // At this pace Fable's week is down to its reserve in a day.
    assert.deepEqual(due([10, 80], [["7d-fable"], null]), [null]);
    assert.deepEqual(due([10, 90], [["7d-fable"], null]), [["claude/7d-fable", 0]]);
    assert.deepEqual(due([90, 10], [ALL, 5 * DAY]), [["claude/7d", 0]]);
  });

  test("never by a limit that it does not refill", () => {
    assert.deepEqual(due([95, 50], [["7d-fable"], 6 * DAY]), [null], "a Fable reset does not go by Claude's week");
    assert.deepEqual(due([95, 95], [["5h"], 6 * DAY]), [null], "nor one for the short limit by any week, or by that limit, which refills by itself");
    assert.deepEqual(due([10, 10], [ALL, null]), [null], "nor by another provider's week");
  });

  test("in the last day before it expires, whatever it refills", () => {
    for (const refills of [["7d-fable"], ["5h"], ALL, null]) assert.deepEqual([due([30, 30], [refills, 24 * HOUR + 1]), due([30, 30], [refills, 24 * HOUR]), due([30, 30], [refills, 0])], [[null], [[24]], []], "one that is gone is not there");
  });

  test("only before it expires when nobody knows what it refills", () => {
    assert.deepEqual(due([95, 95], [null, 6 * DAY], [null, null]), [null, null]);
  });

  test("one for each limit: the one that refills the fewest, and of those the first that expires", () => {
    assert.deepEqual(due([10, 95], [["7d-fable"], null], [["7d-fable"], 9 * DAY], [["7d-fable"], 8 * DAY]), [["claude/7d-fable", 0], null, null]);
    assert.deepEqual(due([10, 95], [ALL, 2 * DAY], [["7d-fable"], 9 * DAY]), [null, ["claude/7d-fable", 0]], "a reset of everything would throw away what the week still has");
    assert.deepEqual(due([95, 95], [["7d-fable"], 2 * DAY], [ALL, 9 * DAY]), [null, ["claude/7d", 0]], "that one refills both");
    assert.deepEqual(due([95, 95], [["7d-fable"], 2 * DAY]), [["claude/7d-fable", 0]]);
    assert.deepEqual(due([30, 30], [["7d-fable"], 5 * HOUR], [null, 20 * HOUR]), [[5], [20]]);
  });

  test("against what is left of the reserve, where ordinary work stops", () => {
    // An override paid 5 percent out of the reserve, so 95 is where the pool is down to it.
    const after = (used: number) => dueResets([{ provider: "claude", expiresAt: null, count: 1, refills: ["7d"], givesBack: false }], standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: used }, paid: { a: 5 }, lent: { overrideUsed: new Map([["override-1", 5]]) }, resetsIn: 3.5 * DAY })]).pools.values(), MONDAY)[0]!.due;
    assert.deepEqual([after(92), after(95)?.because], [null, "runs-out"]);
  });
});

test("a held reset is called by what it refills", () => {
  const limits = [CLAUDE, FABLE, SHORT, limit("codex", "secondary"), limit("codex", "primary", 5 * HOUR)];
  const name = (provider: "claude" | "codex", refills: readonly string[] | null): string => resetNameOf({ provider, refills }, limits);
  assert.deepEqual([["7d-fable"], ["7d-fable", "7d-sonnet"], ALL, ["7d"], ["5h"], null].map((refills) => name("claude", refills)), ["Fable reset", "Fable and Sonnet reset", "Claude reset", "Claude reset", "Claude 5-hour reset", "Claude reset"]);
  assert.equal(name("codex", ["primary", "secondary"]), "Codex reset");
});
