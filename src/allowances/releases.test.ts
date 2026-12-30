import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asked, CLAUDE, divided, poolOf, standing, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import { decide, reserveFor, roomOn, type Asked } from "../decisions/decisions.ts";
import type { GoingClaim, Standing } from "../decisions/standing.ts";
import { MINUTE } from "../pools/types.ts";
import type { StoredRelease } from "../store/turn-store.ts";

const POOL = "claude/7d";
const release = (id: string, to: StoredRelease["to"], amount = 2, rest: Partial<StoredRelease> = {}): StoredRelease => ({ id, item: "ready-1", work: { kind: "owner", owner: "a" }, to, limit: CLAUDE, amount, at: MONDAY - MINUTE, endedAt: null, hasRun: false, idleSince: null, launch: "launch-1", launchNumber: 1, launches: true, hasBegun: false, isDone: false, ...rest });
/** What an admitted start has set aside of a release. */
const reserves = (id: string, of: string, percent: number): GoingClaim => ({ id, workspace: "box", thread: id, run: `run-${id}`, after: null, at: MONDAY, beganAt: MONDAY, endedAt: null, budget: "a", parts: { [POOL]: percent }, releases: { [POOL]: of }, isReservation: true, isRunning: true });

suite("what is released for ready work", () => {
  /** A has used all of its 40 percent, and nobody lends. */
  const week = (releases: readonly StoredRelease[], { claims = [], ...used }: Used & { readonly claims?: readonly GoingClaim[] } = {}): Standing => standing(divided({ a: 40, b: 10 }, { review: 20 }, ["a", "b", UNASSIGNED]), [poolOf(CLAUDE, { by: { a: 40 }, ...used })], { releases, claims });
  const reasons = (stand: Standing, who: Partial<Asked> = {}, owner = "a"): string[] => decide(stand, asked(owner, who), []).reasons.map(({ kind }) => kind);
  const thread = (id: string, ...ancestors: string[]): Partial<Asked> => ({ thread: { workspace: "box", thread: id }, ancestors: [id, ...ancestors] });

  test("lets its owner's work past its budget, and nobody else's, until it is spent or ended", () => {
    assert.deepEqual(reasons(week([])), ["budget"]);
    const open = week([release("one", { owner: "a" })]);
    assert.deepEqual([reasons(open), decide(open, asked("a"), []).loans, decide(open, asked("a"), []).releases], [[], { [POOL]: 0.5 }, { [POOL]: "one" }], "it sets aside what it is expected to use of the release");
    assert.deepEqual(reasons(week([release("one", { owner: "b" })])), ["budget"]);
    assert.deepEqual(reasons(week([release("one", { owner: "a" }, 2, { endedAt: MONDAY })])), ["budget"]);
    const paid = [{ interval: MONDAY, client: null, session: null, model: null, budget: "a", kind: "release" as const, allowance: "one", percent: 2 }];
    assert.deepEqual(reasons(week([release("one", { owner: "a" })], { lent: { paid } })), ["budget"]);
  });

  test("lets a workflow's thread and those that it started past it", () => {
    const stand = week([release("one", { roots: [{ workspace: "box", thread: "root", since: MONDAY }] })]);
    assert.deepEqual([reasons(stand, thread("root")), reasons(stand, thread("child", "root")), reasons(stand, thread("other"))], [[], [], ["budget"]]);
  });

  test("never lets work past the reserve, a type cap or the provider's own limit", () => {
    const releases = [release("one", { owner: "a" })];
    assert.deepEqual(reasons(week(releases, { used: 90 })), ["reserve"]);
    assert.deepEqual(reasons(week(releases, { used: 100 })), ["provider-limit", "reserve"]);
    assert.deepEqual(reasons(week(releases, { by: { a: 20, "a:review": 20 } }), { "work-type": "review" }), ["type-cap"]);
  });

  test("is reserved by each start that is admitted on it, so that several at once do not count the same", () => {
    const releases = [release("one", { owner: "a" }, 1)];
    const start: Asked = asked("a", { isStart: true });
    assert.deepEqual(reserveFor(week(releases), start, []), { reserved: { [POOL]: 0.5 }, releases: { [POOL]: "one" } });
    const [first, second] = [reserves("s1", "one", 0.5), reserves("s2", "one", 0.5)];
    assert.deepEqual([reasons(week(releases, { claims: [first] }), start), reasons(week(releases, { claims: [first, second] }), start)], [[], ["budget"]]);
    // Its own run goes on, and it takes nothing from the budget or a loan.
    const full = week(releases, { claims: [first, second] });
    assert.deepEqual(reasons(full, { ...thread("s1"), run: "run-s1" }), []);
    assert.deepEqual(reasons(week([], { by: { a: 39.7 }, claims: [first, second] }), start), []);
  });

  test("lets on as many held threads as it can pay for, and each goes on with its own turns", () => {
    const releases = [release("one", { owner: "a" }, 1)];
    const claim = (id: string): GoingClaim => ({ workspace: "box", thread: id, run: `run-${id}`, after: null, at: MONDAY, endedAt: null, budget: "a", parts: { [POOL]: 0.5 }, releases: { [POOL]: "one" }, isRunning: true });
    const stand = week(releases, { claims: [claim("t1"), claim("t2")] });
    assert.deepEqual([reasons(stand, thread("t3")), reasons(stand, thread("t1")), reasons(week(releases, { claims: [claim("t1")] }), thread("t3"))], [["budget"], [], []]);
    // The run of a start has set its part aside already.
    const started = decide(week(releases, { claims: [reserves("s1", "one", 0.5)] }), asked("a", { ...thread("s1"), run: "run-s1", startId: "s1" }), []);
    assert.deepEqual([started.reasons, started.loans], [[], {}]);
  });

  test("is room for a held thread that can go on with another provider", () => {
    assert.equal(roomOn(week([]), asked("a"), []), null);
    assert.equal(roomOn(week([release("one", { owner: "a" }, 1.5)]), asked("a"), [])!.left, 1.5);
  });
});
