import assert from "node:assert/strict";
import { test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { DAY, HOUR, WEEK, type Seconds } from "../pools/types.ts";
import { Store, type ThreadWork } from "../store/store.ts";
import { expectedKey, expectedOf, medianWork, workedBefore } from "./waiting.ts";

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

test("what threads did in the settled weeks is found by what it was for then, of the last weeks and with a known price", () => {
  const store = new Store(null);
  store.join({ workspace: "box", name: "box", address: "", clients: ["key"], token: "t", session: "{}" }, 0);
  store.saveThreads([{ workspace: "box", id: "one", project: "p", title: "", parent: null, group: null, latestRun: null, latestRunAt: null }]);
  store.saveSessions("box", "one", "run", ["s1", "s2"]);
  const limit = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;
  const settle = (end: Seconds, workPerPercent: number | null, account = "claude-1"): void => {
    const charge = (session: string, work: number) => ({ interval: end - HOUR, workspace: "box", client: "key", session, model: OPUS, work, percent: work });
    store.settle({ ...limit, account }, { isConfirmed: true, next: null, learned: null, period: { start: end - WEEK, end, resetsAt: end, from: end - WEEK, to: end, divided: 5, before: 0, outside: 0, workPerPercent, charges: [charge("s1", 2), charge("s2", 3), charge("nobody", 50)] } }, () => ({ owner: null, "work-type": "review", operator: null }));
  };
  settle(MONDAY - 5 * WEEK, 1);
  settle(MONDAY - WEEK, 1);
  settle(MONDAY - 2 * WEEK, null);
  settle(MONDAY - 3 * WEEK, 1, "claude-2");
  assert.deepEqual(store.workOfThreads(limit, MONDAY - 4 * WEEK), [{ type: "review", model: OPUS, workspace: "box", thread: "one", work: 10, latest: MONDAY - WEEK - HOUR }]);
});

test("what the settled weeks say is read once for each week, and again when the one before is settled during it", () => {
  const limit = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;
  const asked: Seconds[] = [];
  let settled = MONDAY - WEEK;
  const before = workedBefore({
    settledUntil: () => ({ beginning: { at: settled, readFrom: settled, ended: { resetsAt: settled, used: 0 } }, learned: null }),
    workOfThreads: (_limit, since) => (asked.push(since), []),
  });
  before(limit, MONDAY);
  before(limit, MONDAY);
  settled = MONDAY;
  before(limit, MONDAY);
  before(limit, MONDAY + WEEK);
  // Three settled weeks and the present one.
  assert.deepEqual(asked, [MONDAY - 3 * WEEK, MONDAY - 3 * WEEK, MONDAY - 2 * WEEK]);
});
