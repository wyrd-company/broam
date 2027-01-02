import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { MONDAY } from "../../tests/told.ts";
import { DAY, HOUR, WEEK } from "./types.ts";
import { earlyReset, expiringAt, refillOf } from "./windfalls.ts";

/** A week that resets so many hours after Monday, with what was used of it at some hours before that. */
const week = (resetsIn: number, used: Readonly<Record<number, number>>, reserve = 10) => ({ readings: Object.entries(used).map(([hoursAgo, percent]) => ({ at: MONDAY - Number(hoursAgo) * HOUR, used: percent })).sort((one, other) => one.at - other.at), planUntil: MONDAY + resetsIn * HOUR, length: WEEK, reserve });

suite("what would expire at a reset", () => {
  test("is what is left above the reserve beyond what time is left, by what is used now alone", () => {
    // The design's example: 24 hours are left, and 10 percent are used. 80 points less 14.3, at $30 a point, are $1,971.
    close(expiringAt(week(24, { 1: 10 }), MONDAY) * 30, 1971.4, 0.1);
    close(expiringAt(week(24, { 1: 50 }), MONDAY), 25.7, 0.02);
    close(expiringAt(week(24, { 1: 10 }, 0), MONDAY), 75.7, 0.02);
  });

  test("begins in the last two days, and only once there are fifteen points more than time", () => {
    assert.equal(expiringAt(week(49, { 1: 0 }), MONDAY), 0);
    assert.ok(expiringAt(week(48, { 1: 0 }), MONDAY) > 0);
    // At 48 hours 28.6 points of time are left, so 46.4 percent used are the most.
    assert.deepEqual([expiringAt(week(48, { 1: 46.5 }), MONDAY), expiringAt(week(48, { 1: 46.4 }), MONDAY) > 15], [0, true]);
  });

  test("goes on below fifteen points until nothing is left, and then not again for less than that", () => {
    const from = (now: number): number => expiringAt(week(24, { 20: 30, 1: now }), MONDAY);
    close(from(70), 5.7, 0.02);
    assert.equal(from(75.8), 0);
    assert.equal(expiringAt(week(24, { 40: 75 }), MONDAY), 0, "one that never had fifteen more has not begun");
    assert.equal(expiringAt(week(24, { 20: 30, 10: 70, 1: 71 }), MONDAY), 0, "it ended at seventy, so what time adds since is too little");
  });

  test("goes by a reset that a person expects, and is nothing without a reading", () => {
    const early = { ...week(100, { 1: 10 }), planUntil: MONDAY + 24 * HOUR };
    assert.ok(expiringAt(early, MONDAY) > 60);
    assert.equal(expiringAt(week(24, {}), MONDAY), 0);
  });
});

suite("what an early reset gives back", () => {
  test("comes from a week that ended more than an hour before its time", () => {
    const [early, full] = [{ end: MONDAY - DAY, resetsAt: MONDAY + 2 * DAY }, { end: MONDAY - DAY, resetsAt: MONDAY - DAY + 60 }];
    assert.deepEqual([earlyReset([early], MONDAY), earlyReset([full], MONDAY), earlyReset([], MONDAY), earlyReset([early], MONDAY - 2 * DAY)], [MONDAY - DAY, null, null, null]);
    assert.equal(earlyReset([{ end: MONDAY - 8 * DAY, resetsAt: MONDAY - 5 * DAY }, full], MONDAY), null, "another reset ends it");
  });

  test("is what budgets still have counted from before, up to what the week has above its reserve, without what it paid", () => {
    assert.deepEqual([refillOf({ before: 400, capacity: 1000, reserve: 10, paid: 0 }), refillOf({ before: 950, capacity: 1000, reserve: 10, paid: 100 }), refillOf({ before: 50, capacity: 1000, reserve: 10, paid: 100 })], [400, 800, 0]);
  });
});
