import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { PROMOTION, Store } from "../store/store.ts";
import { promotionNow, promotionsOf } from "./promotions.ts";
import { DAY, HOUR } from "./types.ts";

suite("what a person recorded of a promotion", () => {
  const until = MONDAY + 3 * DAY;
  /** Sets the promotion at some hours of the week. */
  const recorded = (...all: readonly [hour: number, value: { readonly factor: number; readonly until?: number; readonly account?: string } | null][]) => {
    const store = new Store(null);
    for (const [index, [hour, value]] of all.entries()) store.changeSettings(new Map([[PROMOTION("claude/7d"), value === null ? null : { until, account: "claude-1", ...value }]]), `change-${index}`, MONDAY + hour * HOUR);
    return store.promotions();
  };
  const factors = (all: ReturnType<typeof recorded>, hour: number): number[] => promotionsOf(all, CLAUDE, MONDAY + hour * HOUR).map(({ factor }) => factor);

  test("counts from when it was recorded until it is replaced or taken back", () => {
    const all = recorded([1, { factor: 2 }], [5, { factor: 1.5 }], [9, null]);
    assert.deepEqual([factors(all, 1), factors(all, 2), factors(all, 5), factors(all, 6), factors(all, 10)], [[], [2], [2], [1.5], []]);
    assert.equal(promotionNow(all, CLAUDE, MONDAY + 10 * HOUR), null);
  });

  test("that ended as recorded still says why the limit fell, also once another took its place", () => {
    const all = recorded([1, { factor: 2 }], [80, { factor: 3, until: MONDAY + 9 * DAY }]);
    assert.deepEqual(factors(all, 81), [2, 3]);
    assert.equal(promotionNow(all, CLAUDE, MONDAY + 81 * HOUR)!.factor, 3);
    assert.equal(promotionNow(recorded([1, { factor: 2 }]), CLAUDE, until), null, "one that is over is not shown");
  });

  test("is for the account that was measured then, and for no other pool", () => {
    const all = recorded([1, { factor: 2, account: "claude-2" }]);
    assert.deepEqual(factors(all, 2), []);
    assert.deepEqual(promotionsOf(all, { ...CLAUDE, account: "claude-2" }).map(({ factor }) => factor), [2]);
    assert.deepEqual(promotionsOf(all, { ...CLAUDE, account: "claude-2", window: "7d-fable" }), []);
  });

  test("that was taken back before its end and is put back after it was not there when it ended, whenever that is looked at", () => {
    const all = recorded([1, { factor: 2 }], [71, null], [73, { factor: 2 }]);
    for (const hour of [72.5, 73, 74, 100]) assert.deepEqual(factors(all, hour), []);
    assert.deepEqual(factors(recorded([1, { factor: 2 }], [70, null], [71, { factor: 2 }]), 100), [2], "and one that is back by then was");
  });

  test("goes with an undo, and what was before it comes back", () => {
    const store = new Store(null);
    const by = { issuer: "", subject: "", name: null };
    for (const [id, at, factor] of [["one", MONDAY, 2], ["two", MONDAY + 60, 3]] as const) store.addChange({ id, action: "promotion.save", at, by, setsLimit: false, answer: {}, replaced: store.changeSettings(new Map([[PROMOTION("claude/7d"), { factor, until, account: "claude-1" }]]), id, at) });
    assert.equal(store.putBack(store.change("two")!, "undo-two", MONDAY + 120), "ok");
    assert.deepEqual(promotionsOf(store.promotions(), CLAUDE, MONDAY + 121).map(({ factor }) => factor), [2]);
    assert.equal(store.putBack(store.change("one")!, "undo-one", MONDAY + 180), "ok");
    assert.deepEqual([promotionsOf(store.promotions(), CLAUDE, MONDAY + 180).length, promotionsOf(store.promotions(), CLAUDE, MONDAY + 181).length], [1, 0]);
  });
});
