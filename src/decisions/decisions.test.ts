import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asked, at, claim, CLAUDE, divided, limit, override, poolOf, standing, type Around, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import { DAY, HOUR, MINUTE, WEEK } from "../pools/types.ts";
import type { Reservation } from "../time-reservations/schedule.ts";
import type { BudgetNow } from "./combined.ts";
import { budgetGate, decide, gateOf, guardOf, leftForStart, needsLoan, NOTHING, partGate, reserveFor, roomOn, whenAllAreOver, type Asked, type Decision, type Stands } from "./decisions.ts";
import { asTimePasses, type Standing } from "./standing.ts";

const CODEX = limit("codex", "7d");
const SHORT = limit("claude", "5h", 5 * HOUR);
const FABLE = limit("claude", "7d-fable");
const kinds = (stand: Stands, who: Asked): string[] => decide(stand, who, []).reasons.map(({ kind }) => kind);
const texts = (stand: Stands, who: Asked): string[] => decide(stand, who, []).reasons.map(({ text }) => text);
/** A has 40 percent and B 30. Nobody lends, so that a budget closes at its share. */
const week = (used: Used = {}, around: Around = {}): Standing & Pick<Stands, "narrowedHolders"> => standing(divided({ a: 40, b: 30 }, {}, ["a", "b", UNASSIGNED]), [poolOf(CLAUDE, used)], around);

suite("what blocks a start or a turn", () => {
  test("nothing blocks anything until a person has set a limit, nor in a workspace that is only measured", () => {
    const full = { by: { a: 95 } };
    assert.deepEqual(decide(week(full, { limitedSince: null }), asked("a"), []), NOTHING);
    assert.deepEqual(decide(week(full), asked("a", { isHeld: false }), []), NOTHING);
  });

  test("a budget blocks its own work once it has used its rolling share, and nobody else's", () => {
    const stand = week({ by: { a: 40 } }, { budgets: { a: { opensAt: MONDAY + DAY } } });
    assert.deepEqual(decide(stand, asked("a"), []), { ...NOTHING, budget: "a", reasons: [{ kind: "budget", text: "A has used its 40% rolling share", pool: null, reservation: null }], reopens: { at: at(DAY), about: true } });
    assert.deepEqual([kinds(stand, asked("b")), kinds(week({ by: { a: 39.9 } }), asked("a"))], [[], []]);
  });

  test("one provider's week never blocks a budget that has room in all of them together", () => {
    const division = divided({ a: 40 }, {}, ["a", UNASSIGNED]);
    // It used 60 points of Claude's week, more than its share of one week, and less than that of both.
    const stand = standing(division, [poolOf(CLAUDE, { by: { a: 60 } }), poolOf(CODEX, {})]);
    assert.deepEqual([kinds(stand, asked("a")), kinds(stand, asked("a", { provider: "codex", model: "gpt-6.2-sol" }))], [[], []]);
    const used = standing(division, [poolOf(CLAUDE, { by: { a: 60 } }), poolOf(CODEX, { by: { a: 20 } })]);
    assert.deepEqual([kinds(used, asked("a")), kinds(used, asked("a", { provider: "codex", model: "gpt-6.2-sol" }))], [["budget"], ["budget"]], "and then every provider is closed to it");
  });

  test("while nobody knows what capacity there is, budgets stay open and the providers' guards still stand", () => {
    const unknown = { combined: { capacity: null, rates: new Map() } };
    assert.deepEqual([kinds(week({ by: { a: 89 } }, unknown), asked("a")), kinds(week({ by: { a: 90 } }, unknown), asked("a"))], [[], ["reserve"]]);
    assert.deepEqual(decide(week({ by: { a: 80 } }, unknown), asked("a", { isStart: true }), []).aside, null);
  });

  test("work without a budget meets Unassigned, and is never told that name", () => {
    assert.deepEqual(texts(week({ by: { none: 20 } }), asked(null)), ["Work without a budget has used its 20% rolling share"]);
    assert.deepEqual(texts(standing(divided({ a: 90 }), [poolOf(CLAUDE, {})]), asked(null)), ["Work without a budget has no rolling share"]);
    assert.deepEqual(kinds(week({ by: { none: 20 } }), { ...asked("a"), budget: "gone" }), ["budget"], "a budget that is gone is Unassigned's");
  });

  test("an old limit adds up every budget, and blocks only its own work type", () => {
    const stand = standing(divided({ a: 40, b: 40 }, { review: 10 }), [poolOf(CLAUDE, { by: { "a:review": 6, "b:review": 4 } })]);
    assert.deepEqual(texts(stand, asked("a", { "work-type": "review" })), ["Review has used its 10% of Claude's week"]);
    assert.deepEqual([kinds(stand, asked("a", { "work-type": "building" })), kinds(stand, asked("a"))], [[], []]);
  });

  test("the reserve is kept from everybody, and nothing passes the provider's own limit", () => {
    const reserve = { kind: "reserve", text: "Claude is down to its reserve, 10%", pool: "claude/7d", reservation: null };
    assert.deepEqual(decide(week({ used: 90 }), asked("b"), []).reasons, [reserve]);
    assert.deepEqual(kinds(week({ used: 89.9 }), asked("b")), []);
    assert.deepEqual(texts(week({ used: 100 }), asked("b")), ["Claude's own limit is reached"]);
  });

  test("a short pool blocks from 95% on, so that turns in progress can end", () => {
    const stand = (used: number): Standing => standing(divided({ a: 40 }), [poolOf(CLAUDE, {}), poolOf(SHORT, { used, resetsIn: HOUR })]);
    assert.deepEqual([kinds(stand(94.9), asked("a")), texts(stand(95), asked("a")), texts(stand(100), asked("a"))], [[], ["Claude's 5-hour limit is nearly full, at 95%"], ["Claude's own 5-hour limit is reached"]]);
    assert.deepEqual(decide(stand(95), asked("a"), []).reopens, { at: at(HOUR), about: false });
  });

  test("every reason is listed, and the last of them to clear says when", () => {
    const division = divided({ a: 40, b: 30 }, {}, ["a", "b", UNASSIGNED]);
    const stand = standing(division, [poolOf(CLAUDE, { by: { a: 40 }, used: 91 }), poolOf(SHORT, { used: 97, resetsIn: HOUR })], { budgets: { a: { opensAt: MONDAY + 2 * DAY } } });
    assert.deepEqual([kinds(stand, asked("a")), decide(stand, asked("a"), []).reopens], [["reserve", "short-pool", "budget"], { at: at(3 * DAY), about: false }]);
    const unknown = decide(standing(division, [poolOf(CLAUDE, { by: { a: 40 }, used: 91 })]), asked("a"), []);
    assert.deepEqual([unknown.reopens, unknown.atLatest], [null, at(3 * DAY)], "where one has no known time, nobody can say when all are over");
  });

  test("a pool that has not begun, that was never read, or that is neither a week nor short blocks nothing", () => {
    const division = divided({ a: 40 });
    const pools = [poolOf(CLAUDE, { used: 99, hasBegun: false }), poolOf(limit("claude", "30d", 30 * DAY), { used: 100 })];
    assert.deepEqual([kinds(standing(division, pools), asked("a")), kinds(standing(division, [poolOf(CLAUDE, { used: null })]), asked("a")), kinds(standing(division, []), asked("a"))], [[], [], []]);
  });

  test("a limit for one family of models holds those alone, and is named with them", () => {
    const stand = standing(divided({ a: 40 }), [poolOf(CLAUDE, {}), poolOf(FABLE, { used: 92 })]);
    assert.deepEqual([kinds(stand, asked("a")), texts(stand, asked("a", { model: "claude-fable-5-2" }))], [[], ["Claude Fable is down to its reserve, 10%"]]);
  });

  test("says a time for several reasons only when all of them are over by then", () => {
    const [early, late] = [{ at: at(HOUR), about: true }, { at: at(DAY), about: false }];
    assert.deepEqual([whenAllAreOver([early, late]), whenAllAreOver([late, null])], [late, null]);
  });
});

suite("a sub-slice", () => {
  const stand = (spent: number, used: number): Standing => week({ by: { a: used } }, { combined: { parts: new Map([["a-lib", { id: "a-lib", name: "Library", parent: "a", share: 25, spent, opensAt: MONDAY + DAY }]]) } });
  test("stops its work at its part of the budget, which has room for the others", () => {
    const inside = asked("a", { slice: "a-lib" });
    assert.deepEqual([texts(stand(10, 12), inside), kinds(stand(9.9, 12), inside), kinds(stand(10, 12), asked("a"))], [["Library has used its 25% of A"], [], []]);
    assert.deepEqual(kinds(stand(10, 40), inside), ["budget", "sub-slice"], "its work needs both");
    assert.deepEqual([partGate(stand(10, 12), "a-lib").state, budgetGate(stand(10, 12), "a").state, partGate(stand(9, 40), "a-lib").state], ["closed", "open", "open"]);
  });
  test("is passed by an override, a windfall and a ready release, and never by a loan", () => {
    const inside = asked("a", { slice: "a-lib", thread: { workspace: "box", thread: "t" } });
    const on = (around: Around): string[] => kinds({ ...stand(10, 12), ...standing(divided({ a: 40 }), [poolOf(CLAUDE, { by: { a: 12 } })], { combined: { parts: stand(10, 12).combined.parts, ...around.combined }, ...(around.overrides === undefined ? {} : { overrides: around.overrides }), borrower: "a" }) }, inside);
    assert.deepEqual([on({}), on({ overrides: [override("t")] }), on({ combined: { windfalls: new Map([["claude/7d", { expiring: 5, refill: 0 }]]) } })], [["sub-slice"], [], []]);
  });
});

suite("what gets past a closed budget", () => {
  const closed = (around: Around = {}, used: Used = {}): Standing => week({ by: { a: 40 }, ...used }, around);
  const mine = { thread: { workspace: "box", thread: "t1" } };

  test("an override passes everything but the provider's limit, covers what its thread started, and leaves the last percent alone", () => {
    const overrides = [override("t1")];
    assert.deepEqual([kinds(closed({ overrides }), asked("a", mine)), kinds(closed({ overrides }, { used: 98.9 }), asked("a", mine)), kinds(closed({ overrides }), asked("a"))], [[], [], ["budget"]]);
    const child = { thread: { workspace: "box", thread: "t2" }, ancestors: ["t2", "t1"] };
    assert.deepEqual(decide(closed({ overrides }), asked("a", child), []).overrides.map(({ id }) => id), ["override-1"]);
    assert.deepEqual(texts(closed({ overrides }, { used: 99 }), asked("a", mine)), ["Claude's own limit is nearly reached, at 99%"]);
    for (const gone of [override("t1", 0), override("t1", 5, { until: MONDAY }), override("t1", 5, { workspace: "lab" })]) assert.deepEqual(kinds(closed({ overrides: [gone] }), asked("a", mine)), ["budget"]);
    assert.equal(decide(closed({ overrides }), asked("a", mine), []).aside, null, "it pays, so nothing is set aside");
  });

  test("a windfall passes the budget on the week that it is of, and nothing that guards the provider", () => {
    const combined = { windfalls: new Map([["claude/7d", { expiring: 0, refill: 3 }]]) };
    assert.deepEqual([kinds(closed({ combined }), asked("a")), kinds(closed({ combined }, { used: 90 }), asked("a"))], [[], ["reserve"]]);
    const two = standing(divided({ a: 40 }, {}, ["a", UNASSIGNED]), [poolOf(CLAUDE, { by: { a: 80 } }), poolOf(CODEX, {})], { combined });
    assert.deepEqual([kinds(two, asked("a")), kinds(two, asked("a", { provider: "codex", model: "gpt-6.2-sol" }))], [[], ["budget"]]);
  });

  test("a lender that comes back passes the reserve by what it has coming, up to the last percent", () => {
    const lender = (used: number, lent: number, returned = 0): string[] => kinds(standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, { by: { b: 10 }, used })], { budgets: { b: { lent, returned } } }), asked("b"));
    assert.deepEqual([lender(92, 0), lender(92, 5), lender(92, 5, 5), lender(98.9, 5), lender(99, 5)], [["reserve"], [], ["reserve"], [], ["provider-limit"]]);
  });
});

suite("loans", () => {
  /** A has used its share, and B and Unassigned lend half of what they leave: 15 and 10 dollars. */
  const lent = (around: Around = {}): Standing => standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, { by: { a: 40 } })], { borrower: "a", ...around });

  test("a budget whose turn it is goes on, and sets aside what its run is expected to use", () => {
    assert.deepEqual(decide(lent(), asked("a"), []), { ...NOTHING, budget: "a", aside: { slice: null, usd: 0.5, release: null } });
    assert.equal(decide(lent({ expected: new Map([[JSON.stringify(["review", "claude-opus-5-6"]), 4]]) }), asked("a", { "work-type": "review" }), []).aside!.usd, 4);
    assert.equal(decide(lent(), asked("b"), []).aside, null, "its share pays for it");
    assert.deepEqual([kinds(lent({ borrower: "b" }), asked("a")), kinds(lent({ claims: [claim("a", 25)] }), asked("a"))], [["budget"], ["budget"]], "another has its turn, or nothing is left of what is lent");
  });

  test("a run never counts what it set aside itself", () => {
    const own = { thread: { workspace: "box", thread: "a-thread" }, run: "1" };
    assert.deepEqual(kinds(lent({ claims: [claim("a", 25)] }), asked("a", own)), []);
  });

  test("the turn goes to what only a loan would let on", () => {
    const needs = (stand: Standing, who: Asked): boolean => needsLoan(stand, who, []);
    assert.deepEqual([needs(lent({ borrower: "b" }), asked("a")), needs(lent(), asked("b"))], [true, false]);
    assert.equal(needs(standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, { by: { a: 40 }, used: 90 })]), asked("a")), false, "the reserve holds it whatever it can borrow");
    const never = divided({ a: 40, b: 30 });
    assert.equal(needs(standing({ ...never, neverBorrows: new Set(["a"]) }, [poolOf(CLAUDE, { by: { a: 40 } })]), asked("a")), false);
  });

  test("says what a start could use of a week: no more than the budget has or can borrow, nor than is above the reserve", () => {
    const left = (stand: Standing, budget: string) => leftForStart(stand.pools.get("claude/7d")!, stand, budget);
    assert.deepEqual([left(lent(), "a"), left(lent(), "b"), left(lent({ borrower: "b" }), "a")], [{ left: 25, borrows: true }, { left: 30, borrows: false }, { left: 0, borrows: true }]);
    assert.equal(left(week({ by: { a: 10 }, used: 85 }), "a").left, 5);
    assert.deepEqual([roomOn(lent(), asked("b"), [])!.left, roomOn(week({ by: { a: 40 } }), asked("a"), [])], [30, null]);
  });
});

suite("the run of an admitted start", () => {
  const start = (id: string, usd: number, rest: Parameters<typeof claim>[2] = {}) => claim("a", usd, { id, thread: id, run: `run-${id}`, isReservation: true, ...rest });
  const run = (id: string): Partial<Asked> => ({ startId: id, thread: { workspace: "box", thread: id }, run: `run-${id}`, isAutomation: true });

  test("is never held by what is set aside for it, while another start is", () => {
    const stand = week({ by: { a: 38 } }, { claims: [start("s1", 5)] });
    assert.deepEqual([kinds(stand, asked("a", run("s1"))), kinds(stand, asked("a", { isStart: true })), kinds(stand, asked("a"))], [[], ["budget"], ["budget"]]);
    assert.equal(decide(stand, asked("a", run("s1")), []).aside, null, "it is set aside already");
  });

  test("is not held by a start that was admitted after it, also in the same second", () => {
    // The first left room for the second, which takes more than there is. Both were admitted, so both begin.
    for (const later of [MONDAY + 1, MONDAY]) {
      const stand = week({ by: { a: 38 } }, { claims: [start("s1", 1), start("s2", 20, { at: later })] });
      assert.deepEqual([kinds(stand, asked("a", run("s1"))), kinds(stand, asked("a", run("s2")))], [[], []]);
    }
  });

  test("is held by what was used since, like any other turn", () => {
    assert.deepEqual(kinds(week({ by: { a: 40 } }, { claims: [start("s1", 5)] }), asked("a", run("s1"))), ["budget"]);
  });

  test("sets aside what it takes by its type and model, or half a percent of capacity", () => {
    const expected = new Map([[JSON.stringify(["review", "claude-opus-5-6"]), 3]]);
    const aside = (who: Partial<Asked>, around: Around = {}) => reserveFor(week({}, { expected, ...around }), asked("a", { isStart: true, ...who }), []);
    assert.deepEqual([aside({ "work-type": "review" }), aside({})], [{ slice: null, usd: 3, release: null }, { slice: null, usd: 0.5, release: null }]);
    const thread = { workspace: "box", thread: "parent" };
    assert.deepEqual([aside({ thread }, { overrides: [override("parent")] }), aside({ isHeld: false })], [null, null], "nothing under an override, or where budgets hold nothing");
    assert.equal(aside({}, { combined: { capacity: null } })!.usd, null);
  });
});

suite("time reservations", () => {
  const reservation = (rest: Partial<Reservation> = {}): Reservation => ({ id: "tr_1", budget: "b", name: "Lesson", providers: ["*"], reservedPct: 30, tz: "UTC", durationMin: 120, releaseIdleMin: null, enabled: true, kind: "once", startAt: MONDAY - MINUTE, ...rest }) as Reservation;
  const short = (used: number, around: Around = {}): Standing => standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, {}), poolOf(SHORT, { used, resetsIn: 3 * HOUR })], { reservations: [reservation()], ...around });
  const shortNow = (used: Readonly<Record<string, number>>, capacityUsd: number | null = 50) => new Map([["claude/5h", { capacityUsd, used: new Map(Object.entries(used)), worked: new Map() }]]);

  test("keep room for their budget, and say for whom and until when", () => {
    assert.deepEqual(texts(short(65), asked("a")), ["Claude's 5-hour limit reserves 30% remaining for B until 2027-03-01 10:59 UTC"]);
    assert.deepEqual([kinds(short(64.9), asked("a")), kinds(short(94), asked("b")), kinds(short(95), asked("b"))], [[], [], ["short-pool"]]);
    const { reopens, crosses } = decide(short(65), asked("a"), []);
    assert.deepEqual([reopens, crosses], [{ at: at(2 * HOUR - MINUTE), about: true }, { id: "tr_1", name: "Lesson", budget: "b", until: MONDAY + 2 * HOUR - MINUTE }]);
  });

  test("give back what their budget used already", () => {
    assert.deepEqual(kinds(short(80, { short: shortNow({ b: 15 }) }), asked("a")), ["time-reservation"]);
    assert.deepEqual(kinds(short(79.9, { short: shortNow({ b: 15 }) }), asked("a")), []);
  });

  test("hold before they begin, as far as what is used now would still count then", () => {
    const ahead = (startAt: number): string[] => kinds(short(70, { reservations: [reservation({ startAt } as Partial<Reservation>)] }), asked("a"));
    assert.deepEqual([ahead(MONDAY + 2 * HOUR), ahead(MONDAY + 3 * HOUR)], [["time-reservation"], []]);
  });

  test("are crossed by an override only when the person confirmed it", () => {
    const thread = { thread: { workspace: "box", thread: "t" } };
    const by = (confirmsReservations: boolean, used = 70): string[] => kinds(short(used, { overrides: [override("t", 5, { confirmsReservations })] }), asked("a", thread));
    assert.deepEqual([by(false), by(true), by(true, 99)], [["time-reservation"], [], ["provider-limit"]]);
  });

  test("for a sub-slice are for the work in it", () => {
    const around = { reservations: [reservation({ budget: "b-lib" })], combined: { parts: new Map([["b-lib", { id: "b-lib", name: "Library", parent: "b", share: 50, spent: 0, opensAt: null }]]) } };
    assert.deepEqual([kinds(short(70, around), asked("b", { slice: "b-lib" })), texts(short(70, around), asked("b"))], [[], ["Claude's 5-hour limit reserves 30% remaining for Library until 2027-03-01 10:59 UTC"]]);
  });

  test("hold a start that would begin the limit and run into them, and a turn only once the limit is as full as that", () => {
    const keeps = { reservations: [reservation({ reservedPct: 80, startAt: MONDAY + HOUR } as Partial<Reservation>)], short: shortNow({}, 100), expected: new Map([[JSON.stringify([null, "claude-opus-5-6"]), 25]]) };
    const idle = (around: Around = {}, used = 0): Standing => standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, {}), poolOf(SHORT, { used, hasBegun: false })], { ...keeps, ...around });
    const start = asked("a", { isStart: true });
    // It would take 25 percent of what begins with it, and 15 are left beside the reservation.
    const { reasons, reopens, crosses } = decide(idle(), start, []);
    assert.deepEqual(reasons, [{ kind: "time-reservation", text: "Claude's 5-hour limit reserves 80% remaining for B until 2027-03-01 12:00 UTC", pool: "claude/5h", reservation: "tr_1" }]);
    assert.deepEqual([reopens, crosses], [{ at: at(3 * HOUR), about: true }, { id: "tr_1", name: "Lesson", budget: "b", until: MONDAY + 3 * HOUR }]);
    assert.deepEqual([kinds(idle(), asked("b", { isStart: true })), kinds(idle(), asked("a"))], [[], []], "its own budget, and a turn on an unused limit");
    assert.deepEqual(kinds(idle({ reservations: [reservation({ reservedPct: 80, startAt: MONDAY + 5 * HOUR } as Partial<Reservation>)] }), start), [], "it begins after the limit would have reset");
    assert.deepEqual(kinds(idle({ overrides: [override("t", 5, { confirmsReservations: true })] }), asked("a", { isStart: true, thread: { workspace: "box", thread: "t" } })), []);
    assert.equal(guardOf(idle(), idle().pools.get("claude/5h")!).state, "open", "a guard says nothing of reservations");
  });

  test("keep all of their room once the limit has reset, also before the next pass, whatever their budget used before", () => {
    const begun = short(85, { reservations: [reservation({ reservedPct: 80, durationMin: 600 })], short: shortNow({ b: 80 }, 100), expected: new Map([[JSON.stringify([null, "claude-opus-5-6"]), 25]]) });
    const reset = asTimePasses(begun, MONDAY + 3 * HOUR);
    assert.equal(reset.pools.get("claude/5h")!.resetsAt, null);
    assert.deepEqual([kinds(begun, asked("a")), kinds(reset, asked("a")), kinds({ ...reset, now: MONDAY + 3 * HOUR }, asked("a", { isStart: true }))], [[], [], ["time-reservation"]]);
  });

  test("an unused limit alone holds nothing, also not a start that is larger than all of it", () => {
    const stand = (around: Around = {}): Standing => standing(divided({ a: 40, b: 30 }), [poolOf(CLAUDE, {}), poolOf(SHORT, { used: 0, hasBegun: false })], { short: shortNow({}, 20), expected: new Map([[JSON.stringify([null, "claude-opus-5-6"]), 25]]), ...around });
    assert.deepEqual(kinds(stand(), asked("a", { isStart: true })), []);
    const { reasons, reopens, atLatest } = decide(stand({ claims: [claim("b", 5, { id: "s1", provider: "claude", isReservation: true })] }), asked("a", { isStart: true }), []);
    assert.deepEqual([reasons.map(({ kind }) => kind), reopens, atLatest !== undefined], [["short-pool"], null, true], "beside another start it waits, and nobody knows for how long");
  });

  test("starts count what other starts have set aside of the limit, and a turn only what is measured", () => {
    const live = [claim("a", 10, { id: "s1", provider: "claude", isReservation: true })];
    const stand = (used: number, usd = 50): Standing => short(used, { reservations: [], claims: live, short: shortNow({}, usd) });
    // Ten dollars are 20 percent of the limit, and the start itself takes half a dollar, 1 percent.
    assert.deepEqual([kinds(stand(74), asked("a", { isStart: true })), texts(stand(75), asked("a", { isStart: true })), kinds(stand(75), asked("a"))], [[], ["What is set aside for other starts fills Claude's 5-hour limit, which is at 75%"], []]);
    const unknown = short(85.1, { reservations: [], claims: live, short: shortNow({}, 0) });
    assert.deepEqual([kinds(unknown, asked("a", { isStart: true })), kinds(unknown, asked("a", { startId: "s1", run: "1" }))], [["short-pool"], []], "where nobody knows what the limit holds each counts as five percent, and a run does not wait for its own");
  });
});

suite("narrowed gates", () => {
  /** All budgets together have used 82 dollars of 100, and A is at 37 of its 40. */
  const narrow = (around: Around = {}, used: Used = { by: { a: 37, b: 27, none: 18 } }) => week(used, around);
  const holder = (rest: Partial<NonNullable<Stands["narrowedHolders"]>[number]> = {}) => ({ startId: null, workspace: "box", thread: "other", run: "9", at: MONDAY, budget: "a", ...rest });
  const auto = (rest: Partial<Asked> = {}): Asked => asked("a", { isAutomation: true, thread: { workspace: "box", thread: "t" }, run: "1", ...rest });

  test("let one automated run at a time on, and every person", () => {
    assert.deepEqual([kinds(narrow(), auto()), kinds(narrow({ narrowedHolders: [holder()] }), auto()), kinds(narrow({ narrowedHolders: [holder()] }), asked("a"))], [[], ["narrowed"], []]);
    assert.deepEqual(kinds(narrow({ narrowedHolders: [holder()] }), asked("a", { isStart: true })), ["narrowed"]);
    const held = decide(narrow({ narrowedHolders: [holder()] }), auto(), []);
    assert.deepEqual([held.reasons[0]!.text, held.reopens, held.isNarrowed], ["Another automated run holds A's one place", null, true]);
  });

  test("are no matter to other budgets, nor while there is more room", () => {
    assert.deepEqual(kinds(narrow({ narrowedHolders: [holder({ budget: "b" })] }), auto()), []);
    assert.deepEqual(kinds(narrow({ narrowedHolders: [holder()] }, { by: { a: 37, b: 20 } }), auto()), []);
  });

  test("do not hold the run that has the place, the one that a message of Broam's is for, or that of its start", () => {
    for (const own of [holder({ thread: "t", run: "1" }), holder({ startId: "s1" }), holder({ thread: "t", run: null, messageId: "m1" }), holder({ workspace: "box", thread: "", run: null })]) assert.deepEqual(kinds(narrow({ narrowedHolders: [own] }), auto({ startId: "s1", messageId: "m1" })), []);
  });

  test("are passed by an override and a windfall", () => {
    const narrowedHolders = [holder()];
    assert.deepEqual(kinds(narrow({ narrowedHolders, overrides: [override("t")] }), auto()), []);
    assert.deepEqual(kinds(narrow({ narrowedHolders, combined: { windfalls: new Map([["claude/7d", { expiring: 1, refill: 0 }]]) } }), auto()), []);
  });
});

suite("gates", () => {
  test("a budget has one for all providers, and each limit its guard", () => {
    const stand = week({ by: { a: 40 }, used: 91 });
    assert.deepEqual([budgetGate(stand, "a").state, budgetGate(stand, "b").state, guardOf(stand, stand.pools.get("claude/7d")!).state], ["closed", "open", "closed"]);
    const guard = (used: number) => guardOf(week({ used }), week({ used }).pools.get("claude/7d")!);
    assert.deepEqual([guard(84.9).state, guard(85), guard(90).state], ["open", { state: "narrowed", reasons: [{ kind: "reserve", text: "Claude is within 5 points of its reserve, 10%", pool: "claude/7d", reservation: null }], reopens: null }, "closed"]);
  });

  test("0.2 is told both as one for each week, and always a time", () => {
    const stand = week({ by: { a: 40 } });
    assert.deepEqual(gateOf(stand, "a", "claude/7d"), { budget: "a", pool: "claude/7d", state: "closed", reasons: [{ kind: "budget", text: "A has used its 40% rolling share", pool: "claude/7d" }], reopens: { at: at(3 * DAY), about: true } });
    assert.deepEqual([gateOf(stand, "b", "claude/7d").state, gateOf(stand, UNASSIGNED, "claude/7d").state, gateOf(week({ used: 90 }), "b", "claude/7d").state, gateOf(week({ used: 86 }), "b", "claude/7d").state], ["open", "open", "closed", "open"]);
  });
});

suite("as time passes", () => {
  const after = (stand: Standing, seconds: number): Standing => asTimePasses(stand, MONDAY + seconds);

  test("once a reset has come nothing of that pool blocks, its windfall is gone, and the others do as before", () => {
    const pools = [poolOf(CLAUDE, { used: 95, resetsIn: HOUR }), poolOf(CODEX, { used: 95 })];
    const stand = standing(divided({ a: 40 }), pools, { combined: { windfalls: new Map([["claude/7d", { expiring: 9, refill: 0 }]]) } });
    const codex = asked("a", { provider: "codex", model: "gpt-6.2-sol" });
    assert.deepEqual([kinds(after(stand, HOUR - 1), asked("a")), kinds(after(stand, HOUR), asked("a")), kinds(after(stand, HOUR), codex)], [["reserve"], [], ["reserve"]]);
    assert.equal(after(stand, HOUR).combined.windfalls.size, 0);
  });

  test("a budget opens when enough has aged out, before anything has worked that out", () => {
    const stand = week({ by: { a: 41 } }, { budgets: { a: { opensAt: MONDAY + HOUR } as Partial<BudgetNow> } });
    assert.deepEqual([kinds(after(stand, HOUR - 1), asked("a")), kinds(after(stand, HOUR), asked("a"))], [["budget"], []]);
  });

  test("an override ends at its time", () => {
    const stand = week({ by: { a: 40 } }, { overrides: [override("t", 5, { until: MONDAY + WEEK })] });
    const by = (seconds: number): Decision => decide(after(stand, seconds), asked("a", { thread: { workspace: "box", thread: "t" } }), []);
    assert.deepEqual([by(WEEK - 1).reasons.length, by(WEEK).overrides.length], [0, 0]);
  });
});
