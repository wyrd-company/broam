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
    assert.deepEqual([due(30, 25 * HOUR), due(30, 24 * HOUR), due(30, 0)], [[null], [["expires", 24]], [null]]);
    assert.deepEqual([due(60, 43 * HOUR), due(80, 20 * HOUR)], [[["runs-out", 42]], [["runs-out", 11]]]);
    assert.deepEqual(due(60, 30 * HOUR), [null], "it is gone before the pool runs out, and due a day before that");
  });

  test("one at a time: the first that expires is claimed for a pool that runs out", () => {
    assert.deepEqual(due(60, null, 9 * DAY, 23 * HOUR + 42 * HOUR), [["runs-out", 42], null, null]);
    assert.deepEqual(due(30, 5 * HOUR, 20 * HOUR), [["expires", 5], ["expires", 20]]);
  });
});
