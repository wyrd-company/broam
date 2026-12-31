import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { HeldReset } from "../store/store.ts";
import { dueResets } from "./held-resets.ts";
import { DAY, HOUR } from "./types.ts";

suite("a held reset is due", () => {
  /** Half of the week has passed. At the pace of `used`, Claude's week comes to twice that. */
  const due = (used: number, ...expire: readonly (number | null)[]) =>
    dueResets(expire.map((at): HeldReset => ({ provider: "claude", expiresAt: at === null ? null : MONDAY + at, count: 1 })), standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: used }, resetsIn: 3.5 * DAY }), poolOf(limit("codex", "7d"), { by: { a: 80 }, resetsIn: 3.5 * DAY })]).pools.values(), MONDAY).map(({ due: one }) => (one === null ? null : [one.because, Math.round((one.claimBy - MONDAY) / HOUR)]));

  test("when its own pool is forecast to be down to its reserve before that resets", () => {
    assert.deepEqual(due(30, null), [null]);
    // 60 percent in 84 hours, and 30 more to the reserve.
    assert.deepEqual(due(60, null), [["runs-out", 42]]);
    assert.deepEqual(due(90, null), [["runs-out", 0]], "the pool is down to it already");
  });

  test("in the last day before it expires, unless the pool runs out first", () => {
    assert.deepEqual([due(30, 25 * HOUR), due(30, 24 * HOUR), due(30, 0)], [[null], [["expires", 24]], []], "one that is gone is not there");
    assert.deepEqual([due(60, 43 * HOUR), due(80, 20 * HOUR)], [[["runs-out", 42]], [["runs-out", 11]]]);
    assert.deepEqual(due(60, 30 * HOUR), [null], "it is gone before the pool runs out, and due a day before that");
  });

  test("against what is left of the reserve, where ordinary work stops", () => {
    // An override paid 5 of the 60 percent out of the reserve, so 95 is where the pool is down to it, and the pace is that of the other 55.
    const after = (used: number, overrides = 5) => dueResets([{ provider: "claude", expiresAt: null, count: 1 }], standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: used }, paid: { a: overrides }, lent: { overrideUsed: new Map([["override-1", overrides]]) }, resetsIn: 3.5 * DAY })]).pools.values(), MONDAY)[0]!.due;
    assert.equal(Math.round((after(60)!.claimBy - MONDAY) / HOUR), 53);
    assert.ok(after(92)!.claimBy > MONDAY + HOUR, "it is past the whole reserve, and ordinary work goes on");
    assert.equal(after(95)!.claimBy, MONDAY);
  });

  test("when a pool is down to its reserve already, also while there is no forecast", () => {
    const early = (used: number) => dueResets([{ provider: "claude", expiresAt: null, count: 1 }], standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: used }, resetsIn: 6.5 * DAY })]).pools.values(), MONDAY)[0]!.due;
    assert.deepEqual([early(60), early(90)?.claimBy], [null, MONDAY]);
  });

  test("one at a time: the first that expires is claimed for a pool that runs out", () => {
    assert.deepEqual(due(60, null, 9 * DAY, 23 * HOUR + 42 * HOUR), [["runs-out", 42], null, null]);
    assert.deepEqual(due(30, 5 * HOUR, 20 * HOUR), [["expires", 5], ["expires", 20]]);
  });
});
