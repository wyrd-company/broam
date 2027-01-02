import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { INTERVAL, MINUTE, type Seconds } from "../pools/types.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Claims } from "./claims.ts";
import type { Run, RunRead, ThreadRead, ThreadSeen } from "./types.ts";

const LOAN = { budget: "checkout", aside: { slice: null, usd: 0.5, release: null } };

suite("what a run on a loan sets aside", () => {
  let store: TurnStore;
  let claims: Claims;
  let now: Seconds;
  let through: Seconds;
  beforeEach(() => {
    [store, now, through] = [new TurnStore(null), MONDAY + MINUTE, MONDAY];
    claims = new Claims({ store, now: () => now, through: () => through });
  });
  const run = (id: string, endedAt: Seconds | null = null): Run => ({ id, hasBegun: true, isOver: endedAt !== null, askedAt: now * 1000, began: now * 1000, endedAt: endedAt === null ? null : endedAt * 1000, limit: null, isFailed: false, isStopped: false });
  const seen = (rest: Partial<ThreadSeen>): Pick<ThreadSeen, "workspace" | "id" | "active" | "latest" | "isGone"> => ({ workspace: "box", id: "one", active: null, latest: null, isGone: false, ...rest });
  const runRead = (id: string, endedAt: Seconds | null = null): RunRead => ({
    ...run(id, endedAt),
    instance: "claude",
    model: "claude-opus-5-6",
    conversation: "c1",
    message: `m-${id}`,
    createdBy: "user",
    scheduledTaskId: null,
    isWake: false,
    isPrompt: true,
    continues: null,
    hasWorked: false,
    canResume: true,
  });
  const detail = (id: string, runs: readonly RunRead[], { isDeleted = false, isGone = isDeleted }: { isDeleted?: boolean; isGone?: boolean } = {}): ThreadRead => ({
    thread: { workspace: "box", id, project: "p", title: id, parent: null, group: null, latestRun: null, latestRunAt: null, model: { instance: "claude", model: "claude-opus-5-6" } },
    model: { instance: "claude", model: "claude-opus-5-6" },
    present: runs.find((one) => !one.isOver) ?? null,
    last: runs.findLast((one) => one.isOver) ?? null,
    run: (runId) => runs.find((one) => one.id === runId) ?? null,
    runs,
    limited: [],
    isQueueHeld: false,
    conversations: [],
    isGone,
    isDeleted,
  });

  const live = (): readonly [string, string | null, Seconds | null][] => claims.live().map(({ thread, run: of, endedAt }) => [thread, of, endedAt]);

  test("counts until the interval in which the run ended is measured, whatever that holds", () => {
    claims.make({ workspace: "box", thread: "one", run: "1", after: null }, LOAN);
    claims.follow(seen({ active: "1", latest: run("1") }));
    [now, through] = [MONDAY + 60 * MINUTE, MONDAY + 55 * MINUTE];
    assert.deepEqual(live(), [["one", "1", null]]);
    claims.follow(seen({ latest: run("1", now - MINUTE) }));
    through = MONDAY + 55 * MINUTE;
    assert.deepEqual(live(), [["one", "1", now - MINUTE]]);
    now += INTERVAL;
    through += INTERVAL;
    assert.deepEqual(live(), []);
    claims.forget();
    assert.deepEqual(store.claims(), []);
  });

  test("ends after ten minutes when no run has begun, and belongs to the first one that does", () => {
    claims.make({ workspace: "box", thread: "one", run: null, after: "1" }, LOAN);
    claims.follow(seen({ latest: run("1", now - 60 * MINUTE) }));
    assert.deepEqual(live(), [["one", null, null]], "the one before it is not the one that it is for");
    now += 10 * MINUTE - 1;
    assert.deepEqual(live(), [["one", null, null]]);
    now += 1;
    assert.deepEqual(live(), []);
    now -= 2 * MINUTE;
    claims.follow(seen({ active: "2" }));
    now += 60 * MINUTE;
    assert.deepEqual(live(), [["one", "2", null]]);
  });

  test("takes the place of one that was made for the same turn before T3 Code showed it, and stands beside that of the turn before", () => {
    claims.make({ workspace: "box", thread: "one", run: "1", after: null }, LOAN);
    claims.follow(seen({ latest: run("1", now) }));
    claims.make({ workspace: "box", thread: "one", run: null, after: "1" }, LOAN);
    claims.make({ workspace: "box", thread: "one", run: "2", after: "1" }, LOAN);
    claims.make({ workspace: "box", thread: "one", run: "2", after: "1" }, LOAN);
    assert.deepEqual(live(), [["one", "1", now], ["one", "2", null]]);
    claims.drop({ workspace: "box", thread: "one" });
    assert.equal(claims.live().length, 2, "only one whose run has not begun is given back");
  });

  test("a run that its share pays for sets nothing aside", () => {
    claims.make({ workspace: "box", thread: "one", run: "1", after: null }, { budget: "checkout", aside: null });
    assert.deepEqual(live(), []);
  });

  test("ends on direct end evidence for its run or confirmed deletion, requests detail inspection when another run is active or removal reason is unknown, and never records an end later than now", () => {
    for (const [thread, then] of [["next", { active: "2" }], ["gone", { latest: run("1"), isGone: true, isDeleted: true }], ["ahead", { latest: run("1", now + 60 * MINUTE) }]] as const) {
      claims.make({ workspace: "box", thread, run: "1", after: null }, LOAN);
      const needsInspect = claims.follow(seen({ id: thread, ...then }));
      assert.equal(needsInspect, thread === "next");
    }
    assert.deepEqual(live().filter(([thread]) => thread === "next"), [["next", "1", null]], "active: 2 alone does not end claim 1 without detail evidence");
    assert.equal(claims.followRead("box", "next", detail("next", [runRead("1", now), runRead("2")])), true);
    // An unknown removal (isGone without isDeleted: true, as on thread.removed) inspects rather than ending prematurely.
    claims.make({ workspace: "box", thread: "removed", run: "1", after: null }, LOAN);
    assert.equal(claims.follow(seen({ id: "removed", active: "1", latest: run("1"), isGone: true })), true);
    assert.deepEqual(live().filter(([thread]) => thread === "removed"), [["removed", "1", null]]);
    assert.equal(claims.followRead("box", "removed", null), true);
    assert.deepEqual(live(), [["gone", "1", now], ["ahead", "1", now], ["next", "1", now], ["removed", "1", now]]);
  });

  test("keeps a loan claim when a delayed shell update about an earlier final run arrives before the current run appears (issue #56)", () => {
    claims.make({ workspace: "box", thread: "one", run: "2", after: "1" }, LOAN);
    const needsInspect = claims.follow(seen({ active: null, latest: run("1", now - MINUTE), isGone: false }));
    assert.equal(needsInspect, true, "caller may inspect thread detail, while keeping claim 2 alive");
    assert.deepEqual(live(), [["one", "2", null]], "delayed shell update for run 1 does not end claim 2");
    assert.equal(claims.followRead("box", "one", detail("one", [runRead("1", now - MINUTE), runRead("2")])), false);
    assert.equal(claims.follow(seen({ active: "2", latest: run("2"), isGone: false })), false);
    now += INTERVAL;
    through = now;
    assert.deepEqual(live(), [["one", "2", null]], "advancing through the next measured interval keeps active claim 2 alive");
    claims.follow(seen({ active: null, latest: run("2", now), isGone: false }));
    assert.deepEqual(live(), [["one", "2", now]], "final state for run 2 ends claim 2");
  });

  test("an archived thread shell update inspects detail rather than ending an active loan claim", () => {
    claims.make({ workspace: "box", thread: "arch", run: "1", after: null }, LOAN);
    const needsInspect = claims.follow(seen({ id: "arch", active: "1", latest: run("1"), isGone: true, isDeleted: false }));
    assert.equal(needsInspect, true, "archived thread is inspected even while active");
    assert.deepEqual(live(), [["arch", "1", null]]);
    assert.equal(claims.follow(seen({ id: "arch", active: null, latest: null, isGone: true, isDeleted: false })), true);
    assert.deepEqual(live(), [["arch", "1", null]], "archived without final evidence keeps claim alive until detail confirms");
    assert.equal(claims.followRead("box", "arch", detail("arch", [runRead("1")], { isGone: true, isDeleted: false })), false);
    assert.deepEqual(live(), [["arch", "1", null]]);
    assert.equal(claims.followRead("box", "arch", detail("arch", [runRead("1", now)], { isGone: true, isDeleted: false })), true);
    assert.deepEqual(live(), [["arch", "1", now]]);
  });

  test("a queued/empty or non-final shell update does not end an active loan claim", () => {
    claims.make({ workspace: "box", thread: "queued", run: "1", after: null }, LOAN);
    claims.follow(seen({ id: "queued", active: null, latest: null, isGone: false }));
    claims.follow(seen({ id: "queued", active: null, latest: { ...run("1"), isOver: false, endedAt: null }, isGone: false }));
    assert.deepEqual(live(), [["queued", "1", null]], "queued/idle and unknown non-final updates leave active loan claim open");

    claims.follow(seen({ id: "queued", active: null, latest: run("1", now), isGone: false }));
    assert.deepEqual(live(), [["queued", "1", now]], "final state for the claim's run ends it");
  });

  test("followRead dates claim endings strictly at Broam's post-answer time, ignoring behind or ahead server clocks", () => {
    claims.make({ workspace: "box", thread: "skew", run: "1", after: null }, LOAN, now);
    const arrivalAt = now + 300;
    assert.equal(claims.followRead("box", "skew", detail("skew", [runRead("1", now - 120)]), arrivalAt), true);
    assert.deepEqual(live(), [["skew", "1", arrivalAt]], "behind server clock never backdates claim end");
  });
});
