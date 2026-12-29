import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { INTERVAL, MINUTE, type Seconds } from "../pools/types.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Claims } from "./claims.ts";
import type { Run, ThreadSeen } from "./types.ts";

const POOL = "claude/7d";
const LOAN = { budget: "checkout", loans: { [POOL]: 0.5 } };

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
  const live = (): unknown => claims.live().map(({ thread, run: of, endedAt }) => [thread, of, endedAt]);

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
    claims.make({ workspace: "box", thread: "one", run: "1", after: null }, { budget: "checkout", loans: {} });
    assert.deepEqual(live(), []);
  });

  test("ends when another run has begun since, or the thread is gone, and never later than now", () => {
    for (const [thread, then] of [["next", { active: "2" }], ["gone", { latest: run("1"), isGone: true }], ["ahead", { latest: run("1", now + 60 * MINUTE) }]] as const) {
      claims.make({ workspace: "box", thread, run: "1", after: null }, LOAN);
      claims.follow(seen({ id: thread, ...then }));
    }
    claims.make({ workspace: "box", thread: "unlisted", run: "1", after: null }, LOAN);
    claims.make({ workspace: "laptop", thread: "unlisted", run: "1", after: null }, LOAN);
    claims.keepOnly("box", new Set(["next", "gone", "ahead"]));
    assert.deepEqual(live(), [["next", "1", now], ["gone", "1", now], ["ahead", "1", now], ["unlisted", "1", null], ["unlisted", "1", now]]);
    assert.equal(claims.live().find(({ endedAt }) => endedAt === null)!.workspace, "laptop");
  });

  test("a queued/empty or non-final shell update does not end an active loan claim", () => {
    claims.make({ workspace: "box", thread: "queued", run: "1", after: null }, LOAN);
    claims.follow(seen({ id: "queued", active: null, latest: null, isGone: false }));
    claims.follow(seen({ id: "queued", active: null, latest: { ...run("1"), isOver: false, endedAt: null }, isGone: false }));
    assert.deepEqual(live(), [["queued", "1", null]], "queued/idle and unknown non-final updates leave active loan claim open");

    claims.follow(seen({ id: "queued", active: null, latest: run("1", now), isGone: false }));
    assert.deepEqual(live(), [["queued", "1", now]], "final state for the claim's run ends it");
  });
});
