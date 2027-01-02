import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { DAY } from "../pools/types.ts";
import { COMPLETE, OVER, progressOf, type Course } from "./progress.ts";

/** Ten days old, with $100 of a week of $1,000. */
const EPIC: Course = { isActive: true, createdAt: MONDAY - 10 * DAY, firstUse: MONDAY - 10 * DAY, estimate: 400, spent: 100, spent7d: 100, tasksTotal: null, tasksDone: null, share: 10, capacity: 1000 };
const of = (rest: Partial<Course>) => progressOf({ ...EPIC, ...rest }, MONDAY);

suite("how far an epic is", () => {
  test("what is left is the larger of what the tasks and the bet ask for", () => {
    assert.equal(of({}).remaining, 300);
    assert.deepEqual([of({ tasksTotal: 10, tasksDone: 1 }).projected, of({ tasksTotal: 10, tasksDone: 1 }).remaining], [1000, 900]);
    assert.equal(of({ tasksTotal: 10, tasksDone: 9 }).remaining, 300);
    assert.equal(of({ tasksTotal: 10, tasksDone: 0 }).projected, null);
    assert.equal(of({ tasksTotal: 4, tasksDone: 2, spent: 500 }).remaining, 500, "the tasks say it also once the bet is spent");
    assert.equal(of({ estimate: null, tasksTotal: 4, tasksDone: 2 }).remaining, 100);
  });

  test("nothing is made up where nobody knows what is left", () => {
    for (const rest of [{ spent: 400 }, { spent: 500, tasksTotal: 4, tasksDone: 0 }]) assert.deepEqual([of(rest).remaining, of(rest).etaDays, of(rest).etaNote], [null, null, OVER]);
    assert.deepEqual([of({ estimate: null }).remaining, of({ estimate: null }).etaNote, of({ estimate: null }).betStatus], [null, null, null]);
    assert.equal(of({ estimate: null, spent: 0, tasksTotal: 4, tasksDone: 1 }).remaining, null, "tasks that took nothing say nothing of the others");
    assert.deepEqual([of({ capacity: null }).etaDays, of({ share: 0 }).etaDays, of({ isActive: false }).etaDays], [null, null, null]);
  });

  test("with all tasks done nothing is left, whatever the bet says", () => {
    const { remaining, etaDays, etaNote } = of({ tasksTotal: 4, tasksDone: 4 });
    assert.deepEqual([remaining, etaDays, etaNote], [0, 0, COMPLETE]);
  });

  test("its pace is that of the last seven days, between a quarter and one and a half of its share", () => {
    assert.equal(of({}).etaDays, 21);
    assert.equal(of({ spent7d: 120 }).etaDays, Math.ceil((300 / 120) * 7));
    assert.equal(of({ spent7d: 1 }).etaDays, 84);
    assert.equal(of({ spent7d: 900 }).etaDays, 14);
    assert.equal(of({ spent7d: 0 }).etaDays, 21, "the share is the pace while it has used nothing");
  });

  test("a young epic's pace is scaled to a week, and its first day goes by the share", () => {
    const aged = (days: number, rest: Partial<Course> = {}) => of({ createdAt: MONDAY - days * DAY, firstUse: null, spent7d: 30, ...rest }).etaDays;
    assert.equal(aged(2), Math.ceil((300 / 105) * 7));
    assert.equal(aged(0.9), 21);
    assert.equal(aged(0, { firstUse: MONDAY - 2 * DAY }), Math.ceil((300 / 105) * 7), "it began with what counts for it, also before it was made");
  });

  test("a bet is over, or close to it, by what is spent or by what the tasks come to", () => {
    const status = (rest: Partial<Course>) => of(rest).betStatus;
    assert.deepEqual([339, 340, 400, 400.01].map((spent) => status({ spent })), ["on-track", "approaching", "approaching", "over"]);
    assert.deepEqual([94, 95, 114.9, 115.1].map((spent) => status({ spent, tasksTotal: 4, tasksDone: 1 })), ["on-track", "approaching", "approaching", "over"]);
  });
});
