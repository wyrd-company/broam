import assert from "node:assert/strict";
import { test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { DAY, HOUR, WEEK, type Seconds } from "../pools/types.ts";
import type { MeasuredPeriod } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { expectedIn, expectedKey, expectedOf, medianWork, type PastWeek, type ThreadWork } from "./waiting.ts";

const OPUS = "claude-opus-5-6";
const worked = (thread: string, work: number, rest: Partial<ThreadWork> = {}): ThreadWork => ({ type: "review", model: OPUS, workspace: "box", thread, work, latest: MONDAY - 2 * DAY, ...rest });

test("a run is expected to use what the finished threads of its kind did in the middle, once there are five", () => {
  const four = [worked("a", 1), worked("b", 9), worked("c", 2), worked("d", 100)];
  const says = (...all: ThreadWork[]): number => expectedOf(medianWork(all, MONDAY), "review", OPUS);
  assert.equal(says(...four), 0.5);
  assert.equal(says(...four, worked("e", 3)), 3);
  assert.equal(says(...four, worked("e", 3), worked("f", 4)), 3.5);
  // One that worked today can go on, and what a thread did in several weeks is added up.
  assert.equal(says(...four, worked("e", 3, { latest: MONDAY - HOUR })), 0.5);
  assert.equal(says(...four, worked("e", 1), worked("e", 5)), 6);
  assert.equal(says(...four, worked("e", 3, { workspace: "laptop" }), worked("e", 5)), 4);
  for (const other of [{ type: null }, { type: "building" }, { model: "gpt-6.2-sol" }]) assert.equal(says(...four, worked("e", 3, other)), 0.5);
  assert.notEqual(expectedKey(null, null), expectedKey("null", null));
});

test("the weeks before count for three weeks, whoever settled them, by the threads that are known", () => {
  const work = (session: string, percent: number): PastWeek["works"][number] => ({ interval: MONDAY - 2 * DAY, workspace: "box", session, model: OPUS, work: percent, "work-type": "review" });
  const week: MeasuredPeriod = { start: MONDAY, end: null, resetsAt: MONDAY + WEEK, from: MONDAY, to: MONDAY + 2 * DAY, divided: 1, before: 0, outside: 0, workPerPercent: 2, charges: [{ interval: MONDAY, workspace: "box", client: null, session: "f", model: OPUS, work: 8, percent: 4 }] };
  const says = (end: Seconds, whoseOf: WhoseOf = ({ session }) => ({ workspace: "box", thread: session })): number => expectedOf(expectedIn(week, [{ end, works: ["a", "b", "c", "d"].map((session, index) => work(session, index + 1)) }], whoseOf, () => "review"), "review", OPUS);
  assert.equal(says(MONDAY), 1.5, "the one in the middle did 3 dollars, which are 1.5 percent now");
  assert.equal(says(MONDAY - 3 * WEEK + 1), 1.5);
  assert.equal(says(MONDAY - 3 * WEEK), 0.5);
  assert.equal(says(MONDAY + 3 * DAY), 0.5, "it is not over yet");
  assert.equal(says(MONDAY, ({ session }) => ({ workspace: "box", thread: session === "a" ? null : session })), 0.5, "nobody knows whose one of them was");
  assert.equal(says(MONDAY, () => ({ workspace: "box", thread: "one" })), 0.5, "all of them are one thread's");
});
