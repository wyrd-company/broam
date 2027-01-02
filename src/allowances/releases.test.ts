import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asked, CLAUDE, claim, divided, limit, poolOf, standing, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import { decide, reserveFor, type Asked } from "../decisions/decisions.ts";
import type { GoingClaim, Standing } from "../decisions/standing.ts";
import { MINUTE } from "../pools/types.ts";
import { releasesIn } from "./releases.ts";
import type { StoredRelease } from "../store/turn-store.ts";

const release = (id: string, to: StoredRelease["to"], amount = 2, rest: Partial<StoredRelease> = {}): StoredRelease => ({ id, item: "ready-1", work: { kind: "owner", owner: "a" }, to, limit: null, amount, at: MONDAY - MINUTE, endedAt: null, hasRun: false, idleSince: null, launch: "launch-1", launchNumber: 1, launches: true, hasBegun: false, isDone: false, ...rest });
/** What an admitted start has set aside of a release. */
const reserves = (id: string, of: string, usd: number): GoingClaim => claim("a", usd, { id, thread: id, run: `run-${id}`, beganAt: MONDAY, release: of, isReservation: true });

suite("what is released for ready work", () => {
  /** A has used all of its 40 percent, and nobody lends. */
  const week = (releases: readonly StoredRelease[], { claims = [], ...used }: Used & { readonly claims?: readonly GoingClaim[] } = {}): Standing => standing(divided({ a: 40, b: 10 }, { review: 20 }, ["a", "b", UNASSIGNED]), [poolOf(CLAUDE, { by: { a: 40 }, ...used })], { releases, claims });
  const reasons = (stand: Standing, who: Partial<Asked> = {}, owner = "a"): string[] => decide(stand, asked(owner, who), []).reasons.map(({ kind }) => kind);
  const thread = (id: string, ...above: string[]): Partial<Asked> => ({ thread: { workspace: "box", thread: id }, ancestors: [id, ...above] });

  test("lets its budget's work past that, and nobody else's, until it is ended", () => {
    assert.deepEqual(reasons(week([])), ["budget"]);
    const open = week([release("one", { owner: "a" })]);
    assert.deepEqual([reasons(open), decide(open, asked("a"), []).aside], [[], { slice: null, usd: 0.5, release: "one" }], "it sets aside what it is expected to use of the release");
    assert.deepEqual(reasons(week([release("one", { owner: "b" })])), ["budget"]);
    assert.deepEqual(reasons(week([release("one", { owner: "a" }, 2, { endedAt: MONDAY })])), ["budget"]);
  });

  test("of a week's windfall lets on only what draws on that week", () => {
    const codex = limit("codex", "7d");
    const stand = standing(divided({ a: 20 }, {}, ["a", UNASSIGNED]), [poolOf(CLAUDE, { by: { a: 40 } }), poolOf(codex, {})], { releases: [release("one", { owner: "a" }, 2, { limit: codex })] });
    assert.deepEqual([reasons(stand), reasons(stand, { provider: "codex", model: "gpt-6.2-sol" })], [["budget"], []]);
  });

  test("pays for no work with a provider that a person did not name for it", () => {
    const codex = limit("codex", "7d");
    const stand = standing(divided({ a: 20 }, {}, ["a", UNASSIGNED]), [poolOf(CLAUDE, { by: { a: 40 } }), poolOf(codex, {})], { releases: [release("one", { owner: "a" }, 2, { providers: ["claude"] })] });
    assert.deepEqual([reasons(stand), reasons(stand, { provider: "codex", model: "gpt-6.2-sol" })], [[], ["budget"]]);
    const charge = (provider: "claude" | "codex") => releasesIn([{ interval: MONDAY, workspace: "box", client: "box", session: "a", model: null, work: 1, percent: 1 }], MONDAY, [release("one", { owner: "a" }, 2, { providers: ["claude"] })], new Map([["one", 2]]), { provider, whoseOf: () => ({ workspace: "box", thread: "a" }), ancestorsOf: () => ["a"], budgetOf: () => "a", drawsOn: () => true }).length;
    assert.deepEqual([charge("claude"), charge("codex")], [1, 0]);
  });

  test("lets a workflow's thread and those that it started past it", () => {
    const stand = week([release("one", { roots: [{ workspace: "box", thread: "root", since: MONDAY }] })]);
    assert.deepEqual([reasons(stand, thread("root")), reasons(stand, thread("child", "root")), reasons(stand, thread("other"))], [[], [], ["budget"]]);
  });

  test("never lets work past the reserve, an old limit or the provider's own limit", () => {
    const releases = [release("one", { owner: "a" })];
    assert.deepEqual(reasons(week(releases, { used: 90 })), ["reserve"]);
    assert.deepEqual(reasons(week(releases, { used: 100 })), ["provider-limit"]);
    assert.deepEqual(reasons(week(releases, { by: { a: 20, "a:review": 20 } }), { "work-type": "review" }), ["old-limit"]);
  });

  test("is reserved by each start that is admitted on it, so that several at once do not count the same", () => {
    const releases = [release("one", { owner: "a" }, 1)];
    const start: Asked = asked("a", { isStart: true });
    assert.deepEqual(reserveFor(week(releases), start, []), { slice: null, usd: 0.5, release: "one" });
    const [first, second] = [reserves("s1", "one", 0.5), reserves("s2", "one", 0.5)];
    assert.deepEqual([reasons(week(releases, { claims: [first] }), start), reasons(week(releases, { claims: [first, second] }), start)], [[], ["budget"]]);
    // Its own run goes on, and it takes nothing from the budget or a loan.
    const full = week(releases, { claims: [first, second] });
    assert.deepEqual(reasons(full, { ...thread("s1"), run: "run-s1" }), []);
    assert.deepEqual(reasons(week([], { by: { a: 39.7 }, claims: [first, second] }), start), []);
  });

  test("lets on as many held threads as it can pay for, and each goes on with its own turns", () => {
    const releases = [release("one", { owner: "a" }, 1)];
    const on = (id: string): GoingClaim => claim("a", 0.5, { thread: id, run: `run-${id}`, release: "one" });
    const stand = week(releases, { claims: [on("t1"), on("t2")] });
    assert.deepEqual([reasons(stand, thread("t3")), reasons(stand, thread("t1")), reasons(week(releases, { claims: [on("t1")] }), thread("t3"))], [["budget"], [], []]);
    // The run of a start has set its part aside already.
    const started = decide(week(releases, { claims: [reserves("s1", "one", 0.5)] }), asked("a", { ...thread("s1"), run: "run-s1", startId: "s1" }), []);
    assert.deepEqual([started.reasons, started.aside], [[], null]);
  });
});
