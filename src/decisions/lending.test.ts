import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { asked, at, CLAUDE, divided, done, limit, poolOf, standing, type Around, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Budgets } from "../budgets/budgets.ts";
import { UNASSIGNED, withShare } from "../budgets/division.ts";
import type { Held } from "../budgets/waiting.ts";
import { History, type Labels } from "../labels/labels.ts";
import { DAY, HOUR, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { Store } from "../store/store.ts";
import type { Claim } from "../turns/types.ts";
import type { Borrower } from "./borrowers.ts";
import { behindLine, decide, furthestBehind, gateOf, leftForStart, openNow } from "./decisions.ts";
import { asTimePasses, Standings, type GoingClaim, type SliceNow, type Standing } from "./standing.ts";

const POOL = "claude/7d";
/** The part of the week that has passed, as what is left of it. */
const left = (passed: number): Seconds => Math.round((1 - passed) * WEEK);
const turn = (budget: string, rest: Partial<Borrower> = {}): Borrower => ({ budget, since: MONDAY - HOUR, usedAt: null, passed: [], ...rest });
const claim = (budget: string, percent: number, rest: Partial<GoingClaim> = {}): GoingClaim => ({ workspace: "box", thread: `${budget}#runs`, run: "run", after: null, at: MONDAY - MINUTE, endedAt: null, budget, parts: { [POOL]: percent }, isRunning: true, ...rest });
const waits = (owner: string, rest: Partial<Held> = {}): Held => ({ workspace: "box", thread: `${owner}#waits`, provider: "claude", model: "claude-opus-5-6", goesOn: true, ...rest });

interface Given extends Around {
  readonly shares: Record<string, number>;
  readonly passed: number;
  readonly keeps?: readonly string[];
  readonly week: Used;
}
const stands = ({ shares, passed, keeps = [], week, ...around }: Given): Standing => standing(divided(shares, {}, keeps), [poolOf(CLAUDE, { resetsIn: left(passed), ...week })], around);
const iso = (at: Seconds): string => new Date(at * 1000).toISOString().replace(".000Z", "Z");
const slice = (stand: Standing, budget: string): SliceNow => stand.pools.get(POOL)!.slices.get(budget)!;
const lending = (stand: Standing) => stand.pools.get(POOL)!.lending!;
const state = (stand: Standing, budget: string): string => gateOf(stand, budget, POOL).state;
/** When a budget opens again, in hours of the week, or that this is at the reset. */
const opens = (stand: Standing, budget: string): number | "at the reset" => {
  const { reopens } = gateOf(stand, budget, POOL);
  const { beganAt } = stand.pools.get(POOL)!;
  return reopens!.about ? (Date.parse(reopens!.at) / 1000 - beganAt!) / HOUR : "at the reset";
};

suite("what budgets lend each other", () => {
  // A third of the week has passed.
  const friday = (rest: Partial<Given> = {}): Given => ({ shares: { checkout: 40, rest: 15, billing: 15 }, passed: 55 / 168, week: { by: { checkout: 41.4, rest: 3, billing: 3, none: 2.6 } }, ...rest });

  test("a budget past its share goes on with what the others are on course to leave", () => {
    const stand = stands(friday({ borrowers: { [POOL]: turn("checkout") } }));
    // Billing's pace takes it to 9.2, so it has 5.8 to spare, of which it lends the square of 55/168.
    close(openNow(stand.pools.get(POOL)!, stand, "checkout"), (2 * (15 - 9.164) + (20 - 7.942)) * (55 / 168) ** 2 - 1.4, 0.01);
    assert.equal(state(stand, "checkout"), "open");
    assert.deepEqual(decide(stand, asked("checkout"), []).loans, { [POOL]: 0.5 });
    assert.deepEqual(decide(stand, asked("billing"), []).loans, {});
  });

  test("one that keeps its share lends nothing, and neither does anybody in the first day or without a learned figure", () => {
    const can = (rest: Partial<Given>): number => lending(stands(friday(rest))).can;
    assert.ok(can({ keeps: ["billing"] }) > 0 && can({ keeps: ["billing"] }) < can({}));
    assert.equal(can({ keeps: ["billing", "rest", UNASSIGNED] }), 0);
    assert.equal(can({ passed: 0.99 / 7 }), 0);
    const { id, state: was, ...rest } = poolOf(CLAUDE, { by: { checkout: 41 } });
    assert.equal(lending(standing(divided({ checkout: 40 }), [{ ...rest, id, state: { ...was!, present: { ...was!.present!, workPerPercent: null } } }])).can, 0);
    // A pace of some hours says as little when Broam has only measured for so long.
    assert.equal(lending(standing(divided({ checkout: 40 }), [{ ...rest, id, state: { ...was!, present: { ...was!.present!, from: MONDAY - DAY + 1 } } }])).can, 0);
    assert.ok(lending(standing(divided({ checkout: 40 }), [{ ...rest, id, state: { ...was!, present: { ...was!.present!, from: MONDAY - DAY } } }])).can > 0);
  });

  test("one that never borrows closes at its share until the reset, asks for no turn, and can lend all the same", () => {
    const never = (budget: string, rest: Partial<Given> = {}): Standing => {
      const { shares, passed, keeps = [], week, ...around } = friday({ held: [waits("checkout")], ...rest });
      return standing({ ...divided(shares, {}, keeps), neverBorrows: new Set([budget]) }, [poolOf(CLAUDE, { resetsIn: left(passed), ...week })], around);
    };
    // It had the turn when a person set that, and runs in progress that had claimed a part of it.
    const stand = never("checkout", { borrowers: { [POOL]: turn("checkout") }, claims: [claim("checkout", 0.3)] });
    const pool = stand.pools.get(POOL)!;
    assert.deepEqual([state(stand, "checkout"), opens(stand, "checkout"), openNow(pool, stand, "checkout"), slice(stand, "checkout").byReset, lending(stand).borrower], ["closed", "at the reset", 0, 0, null]);
    close(slice(stand, "checkout").shown.borrowed, 1.4, 0.05);
    assert.ok(pool.forecast!.budgets.get("checkout")!.forecast <= 41.4 + 1e-9, "on course for no more than it has");
    assert.deepEqual(leftForStart(pool, stand, "checkout"), { left: 0, borrows: false });
    // Another gets the turn that it cannot use, and it lends what it is not on course to use.
    const other = never("billing", { borrowers: {} });
    assert.equal(lending(other).borrower, "checkout");
    close(lending(other).can, lending(stands(friday({ held: [waits("checkout")] }))).can, 1e-9);
    // An override lets one of its threads on.
    const override = standing({ ...divided({ checkout: 40, rest: 15, billing: 15 }), neverBorrows: new Set(["checkout"]) }, [poolOf(CLAUDE, { resetsIn: left(55 / 168), by: { checkout: 41.4 } })]);
    const pools = new Map([[POOL, { limit: CLAUDE, left: 2, until: MONDAY + DAY }]]);
    const granted = { ...override, overrides: [{ number: 1, id: "o", changeId: "o", workspace: "box", thread: "t", amount: 2, at: MONDAY, pools }] };
    assert.deepEqual(decide(granted, asked("checkout", { thread: { workspace: "box", thread: "t" } }), []).reasons, []);
    assert.equal(decide(granted, asked("checkout", { thread: { workspace: "box", thread: "other" } }), []).reasons.length, 1);
  });

  test("what waits is not lent, by what threads of its kind have used", () => {
    const can = (...held: readonly Held[]): number => lending(stands(friday({ held, expected: new Map([[JSON.stringify(["review", "claude-opus-5-6"]), 6]]) }))).can;
    const billing = (15 - 9.164) * (55 / 168) ** 2;
    close(can() - can(waits("billing:review")), billing, 0.01);
    close(can() - can(waits("billing:building")), 0.5 * (55 / 168) ** 2, 0.001);
    assert.equal(can(waits("billing:review", { provider: "codex" })), can());
  });

  test("little is lent early in the week and nearly all of it at the end", () => {
    const at = (passed: number): number => lending(stands({ shares: { a: 20 }, passed, keeps: [UNASSIGNED], week: { by: { a: 10 * passed } } })).can;
    close(at(0.2), 0.4);
    close(at(0.5), 2.5);
    close(at(0.99), 9.8, 0.01);
  });

  test("a budget opens when 1% can be borrowed, and stays open until nothing is left", () => {
    // B lends 2.5.
    const at = (loan: number, borrower?: string): string => state(stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 30 + loan, b: 5 } }, borrowers: borrower === undefined ? {} : { [POOL]: turn(borrower) } }), "a");
    assert.deepEqual([at(1.5), at(1.6), at(1.6, "a"), at(2.5, "a")], ["open", "closed", "open", "closed"]);
  });

  test("what admitted runs have claimed is gone for the others, and when nothing is left nobody else begins", () => {
    const given = (...claims: readonly GoingClaim[]): Standing => stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 30, b: 5 } }, borrowers: { [POOL]: turn("a") }, claims });
    const now = (stand: Standing): number => openNow(stand.pools.get(POOL)!, stand, "a");
    assert.deepEqual([now(given()), now(given(claim("a", 2)))], [2.5, 0.5]);
    assert.deepEqual([state(given(claim("a", 2)), "a"), state(given(claim("a", 2), claim("b", 0.5)), "a")], ["open", "closed"]);
    // A run whose reservation or claim it is goes on.
    const full = given(claim("a", 2.5));
    assert.deepEqual(decide(full, asked("a", { isReserved: true }), []).reasons, []);
    assert.deepEqual(decide({ ...full, borrowers: new Map() }, asked("a"), []).reasons.map(({ kind }) => kind), ["budget"]);
  });

  test("a claim counts against a run beside it before the background knows of it, and never against its own", () => {
    const stand = stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 30, b: 5 } }, borrowers: { [POOL]: turn("a") } });
    const claims: readonly Claim[] = [claim("a", 2.5, { thread: "a#1", run: null })];
    const blocks = (thread: string): boolean => decide({ ...stand, claims }, asked("a", { thread: { workspace: "box", thread } }), []).reasons.length > 0;
    assert.deepEqual([blocks("a#1"), blocks("a#2")], [false, true]);
    assert.equal(decide({ ...stand, claims: [{ ...claims[0]!, run: "1", endedAt: MONDAY }] }, asked("a", { thread: { workspace: "box", thread: "a#1" } }), []).reasons.length, 1, "what its last run used is not counted yet");
  });

  test("claims come off the smaller of what is lent and what the pool has above its reserve", () => {
    const now = (used: number): number => {
      const stand = stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 30, b: 5 }, used }, borrowers: { [POOL]: turn("a") }, claims: [claim("a", 1)] });
      return openNow(stand.pools.get(POOL)!, stand, "a");
    };
    assert.deepEqual([now(50), now(88), now(89)], [1.5, 1, 0]);
  });

  test("a lender that needs its share ends the loan, and the borrower waits for the reset", () => {
    const stand = stands({ shares: { checkout: 40, rest: 15, billing: 15 }, passed: 97 / 168, week: { by: { checkout: 42.2, rest: 8.4, billing: 10.5, none: 10.1 } }, borrowers: { [POOL]: turn("checkout") } });
    assert.deepEqual([state(stand, "checkout"), opens(stand, "checkout")], ["closed", "at the reset"]);
    assert.equal(state(stand, "billing"), "open");
  });

  test("the one that has borrowed least for the size of its share is first, and only that one gets a time", () => {
    const two = (none: number, held: readonly Held[] = []): Standing => stands({ shares: { a: 10, b: 20, c: 60 }, passed: 0.8, keeps: [UNASSIGNED], week: { by: { a: 13, b: 21, c: none } }, held });
    const open = two(10);
    assert.deepEqual([lending(open).borrower, state(open, "b"), state(open, "a")], ["b", "open", "closed"]);
    close(opens(open, "a") as number, 0.8 * 168 + 5 / 60, 0.001); // It could be lent now, so it is once the next interval is counted.
    // C has little to spare. It leaves 7, and the loans of 4 and one more are lent once the root of 5/7 has passed.
    const shut = two(42.4);
    assert.equal(lending(shut).borrower, null);
    close(opens(shut, "b") as number, Math.sqrt(5 / 7) * 168, 0.1);
    assert.equal(opens(shut, "a"), "at the reset");
    // While somebody uses the turn, nobody can say when it ends.
    const used = stands({ shares: { a: 10, b: 20, c: 60 }, passed: 0.8, keeps: [UNASSIGNED], week: { by: { a: 13, b: 21, c: 10 } }, borrowers: { [POOL]: turn("b") }, claims: [claim("b", 0.5)] });
    assert.equal(opens(used, "a"), "at the reset");
  });

  test("a time is an estimate only while it is the last that has to come", () => {
    const by = { a: 31.6, b: 5 };
    const stand = standing(divided({ a: 30, b: 20 }, { review: 1 }, [UNASSIGNED]), [poolOf(CLAUDE, { by: { ...by, "none:review": 2 }, resetsIn: left(0.5) })]);
    const { reopens } = decide(stand, asked("a"), []);
    assert.equal(reopens!.about, true);
    close((Date.parse(reopens!.at) / 1000 - MONDAY) / HOUR, (Math.sqrt(2.6 / 10) - 0.5) * 168, 0.1);
    assert.deepEqual(decide(stand, asked("a", { "work-type": "review" }), []).reopens, { at: at(left(0.5)), about: false });
  });

  test("no time is given when the pool is down to its reserve by then", () => {
    const at = (used: number): number | "at the reset" => opens(stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 31.6, b: 5 }, used } }), "a");
    assert.notEqual(at(50), "at the reset");
    // What comes from outside takes the pool from 88 to more than 89 by then.
    assert.equal(at(88), "at the reset");
  });

  test("a budget with a share of 0% borrows nothing", () => {
    const stand = stands({ shares: { a: 0, b: 60 }, passed: 0.8, week: { by: { a: 2, b: 10 } } });
    assert.deepEqual([state(stand, "a"), lending(stand).borrower, opens(stand, "a")], ["closed", null, "at the reset"]);
    assert.equal(decide(stand, asked("a"), []).reasons[0]!.text, "A has no share of Claude's week");
  });

  test("what an allowance paid is no ordinary use: 18 points of a share and 3 paid ones leave 2 of 20", () => {
    const stand = stands({ shares: { a: 20 }, passed: 0.9, week: { by: { a: 21 }, paid: { a: 3 } } });
    assert.deepEqual([slice(stand, "a").used, slice(stand, "a").ordinary, state(stand, "a"), slice(stand, "a").shown.borrowed], [21, 18, "open", 0]);
    // It goes on at the pace of the 18.
    const { heading, forecast } = stand.pools.get(POOL)!.forecast!.budgets.get("a")!;
    close(heading, 21 + 18 / 9);
    close(forecast, heading); // Its share is used up with the 20th ordinary point, which is the 23rd in all.
  });

  test("a changed share changes the loan, and what each lent follows from it", () => {
    const borrows = (share: number): unknown => {
      const { shown } = slice(stands({ shares: { a: share, b: 20, c: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 24 }, lent: { parts: new Map([["b", 1], ["c", 3]]) } } }), "a");
      return [shown.borrowed, shown.from.map(({ budget, lent }) => [budget, lent])];
    };
    assert.deepEqual(borrows(20), [4, [["b", 1], ["c", 3]]]);
    assert.deepEqual(borrows(24), [0, []]);
    assert.deepEqual(borrows(18), [6, [["b", 1.5], ["c", 4.5]]]);
  });

  test("a budget says how much it has borrowed when others lent it, and otherwise only that its share is used", () => {
    const says = (parts: ReadonlyMap<string, number>, by: Record<string, number>, budget: string): string => decide(stands({ shares: { storefront: 50, "storefront/checkout": 40, billing: 20 }, passed: 0.5, keeps: ["billing", "storefront", "storefront/checkout", UNASSIGNED], week: { by, lent: { parts } } }), asked(budget), []).reasons[0]!.text;
    const lent = new Map([["billing", 1]]);
    assert.equal(says(lent, { "storefront/checkout": 42.2 }, "storefront/checkout"), "Checkout has used its 40% of Claude's week and 2.2% borrowed");
    assert.equal(says(lent, { "storefront/search": 11 }, "storefront"), "Storefront has used its 10% of Claude's week beside its epics and 1% borrowed");
    assert.equal(says(new Map(), { "storefront/checkout": 42.2 }, "storefront/checkout"), "Checkout has used its 40% of Claude's week");
    assert.equal(says(lent, { "storefront/checkout": 40.01 }, "storefront/checkout"), "Checkout has used its 40% of Claude's week");
  });

  test("a budget that lent before and borrows now borrows from the others, and what is lent is what is borrowed", () => {
    const stand = stands({ shares: { a: 20, b: 20, c: 20 }, passed: 0.8, week: { by: { a: 25, b: 23, c: 2 }, lent: { parts: new Map([["b", 2], ["c", 3]]) } } });
    assert.deepEqual(slice(stand, "a").shown.from, [{ budget: "b", lent: 2 }, { budget: "c", lent: 3 }]);
    assert.deepEqual(slice(stand, "b").shown.from, [{ budget: "c", lent: 3 }]);
    assert.deepEqual([slice(stand, "b").shown.lent, slice(stand, "c").shown.lent], [2, 6]);
  });
});

suite("who gets the turn to borrow", () => {
  /** A and B have both used their share, and B has borrowed less. */
  const two = (rest: Partial<Given> = {}): string | null => lending(stands({ shares: { a: 10, b: 20, c: 50 }, passed: 0.8, week: { by: { a: 12, b: 21, c: 5, "c:review": 4 } }, ...rest })).borrower;

  test("something that would go on if its budget could borrow, and nothing that waits for anything else", () => {
    assert.equal(two(), "b");
    assert.equal(two({ held: [waits("a")] }), "a");
    assert.equal(two({ held: [waits("a", { goesOn: false })] }), "b", "it waits for a person, or its server is gone");
    assert.equal(two({ held: [waits("a", { provider: "codex" })] }), "b");
    const capped = (thread: string): string | null => {
      const division = { ...divided({ a: 10, b: 20, c: 50 }, { review: 4 }) };
      return lending(standing(division, [poolOf(CLAUDE, { resetsIn: left(0.8), by: { a: 12, b: 21, c: 5, "c:review": 4 } })], { held: [waits(thread)] })).borrower;
    };
    assert.deepEqual([capped("a:review"), capped("a:building")], ["b", "a"]);
    const short = (used: number): string | null => lending(standing(divided({ a: 10, b: 20, c: 50 }), [poolOf(limit("claude", "5h", 5 * HOUR), { used, resetsIn: HOUR }), poolOf(CLAUDE, { resetsIn: left(0.8), by: { a: 12, b: 21, c: 9 } })], { held: [waits("a")] })).borrower;
    assert.deepEqual([short(96), short(50)], ["b", "a"]);
  });

  test("a model that draws on two pools needs the turn on both", () => {
    const FABLE = limit("claude", "7d-fable");
    const stand = (used: number): (string | null)[] => {
      const { pools } = standing(divided({ a: 10, b: 20, c: 50 }), [poolOf(CLAUDE, { resetsIn: left(0.8), by: { a: 12, b: 21, c: 9 } }), poolOf(FABLE, { resetsIn: left(0.8), by: { a: 11, b: 20.1, c: 9 }, used })], { held: [waits("a", { model: "claude-fable-5-2" })] });
      return [...pools.values()].map((pool) => pool.lending!.borrower);
    };
    assert.deepEqual(stand(50), ["a", "a"]);
    // Too little is left above the reserve on the second, so a turn on the first would be of no use to A.
    assert.deepEqual(stand(89.5), ["b", null]);
  });

  test("one that has no share on one of its pools gets no turn on the other either, and waits for the reset", () => {
    const FABLE = limit("claude", "7d-fable");
    const none = done(withShare(divided({ a: 20, b: 20 }), { kind: "budget", budget: "a" }, "claude/7d-fable", 0));
    const pools = [poolOf(CLAUDE, { resetsIn: left(0.8), by: { a: 20, b: 21 } }), poolOf(FABLE, { resetsIn: left(0.7) })];
    const model = "claude-fable-5-2";
    for (const borrowers of [{}, { [POOL]: turn("a"), "claude/7d-fable": turn("a") }]) {
      const stand = standing(none, pools, { held: [waits("a", { model }), waits("b")], borrowers });
      assert.deepEqual([...stand.pools.values()].map((pool) => pool.lending!.borrower), ["b", null]);
      const { reasons, reopens, loans } = decide(stand, asked("a", { model }), []);
      assert.deepEqual([reasons.map(({ pool }) => pool), loans, reopens], [[POOL, "claude/7d-fable"], {}, { at: at(left(0.7)), about: false }]);
    }
    // Its own turn on the first one is still of use to work that draws on that alone.
    assert.equal(lending(standing(none, pools, { held: [waits("a")] })).borrower, "a");
    // Whatever says that it has the turn where it has no share, nothing is lent to it there.
    const stand = standing(none, pools);
    const wrong = { ...stand, pools: new Map([...stand.pools].map(([id, pool]) => [id, { ...pool, lending: { ...pool.lending!, borrower: "a", can: 5 } }])) };
    assert.deepEqual(decide(wrong, asked("a", { model }), []).reasons.map(({ pool }) => pool), ["claude/7d-fable"]);
  });

  test("a run that ended and was measured since the last look still used the turn until it ended", () => {
    const given = { shares: { a: 10, b: 20, c: 50 }, passed: 0.8, week: { by: { a: 12, b: 21, c: 9 } }, held: [waits("a")], borrowers: { [POOL]: turn("b", { usedAt: MONDAY - 6 * MINUTE }) } };
    const stand = stands({ ...given, claims: [claim("b", 1, { endedAt: MONDAY - 1, isRunning: false })] });
    assert.deepEqual([lending(stand).borrower, stand.borrowers.get(POOL)!.usedAt, stand.claims], ["b", MONDAY - 1, []]);
    assert.equal(lending(stands(given)).borrower, "a");
  });

  test("a claim shrinks only by what its own run can have been charged: from the first interval on that begins after it", () => {
    const pool = poolOf(CLAUDE, { resetsIn: left(0.5), by: { a: 30, b: 5 } });
    const charge = (interval: Seconds, percent: number, session = "a#runs"): (typeof pool.charges)[number] => ({ interval, workspace: "box", client: "box", session, model: null, work: percent, percent });
    const now = (charges: typeof pool.charges, ...claims: readonly GoingClaim[]): number => {
      const stand = standing(divided({ a: 30, b: 20 }, {}, [UNASSIGNED]), [{ ...pool, charges }], { borrowers: { [POOL]: turn("a") }, claims });
      return 2.5 - openNow(stand.pools.get(POOL)!, stand, "a");
    };
    const charges = [charge(MONDAY - 15 * MINUTE, 0.3), charge(MONDAY - 10 * MINUTE, 0.2), charge(MONDAY - 5 * MINUTE, 0.1), charge(MONDAY - 5 * MINUTE, 3, "b")];
    close(now(charges, claim("a", 1, { at: MONDAY - 1 })), 1);
    close(now(charges, claim("a", 1, { at: MONDAY - 5 * MINUTE })), 1);
    close(now(charges, claim("a", 1, { at: MONDAY - 5 * MINUTE - 1 })), 0.9);
    close(now(charges, claim("a", 1, { at: MONDAY - 11 * MINUTE })), 0.7);
    close(now(charges, claim("a", 1, { at: MONDAY - HOUR })), 0.4);
    // The run before did 0.75 in the interval in which the next one of the thread began, and its own claim is not over yet.
    close(now([charge(MONDAY - 5 * MINUTE, 0.75)], claim("a", 0.75, { run: "0", at: MONDAY - 6 * MINUTE, endedAt: MONDAY - 2 * MINUTE }), claim("a", 0.75, { at: MONDAY - 2 * MINUTE })), 0.75);
  });

  test("the last point of a loan is for two runs that need 0.75, and a third waits", () => {
    // The pool is at 89, so 1 is left above its reserve.
    const stand = (...claims: readonly GoingClaim[]): Standing => stands({ shares: { a: 30, b: 20 }, passed: 0.8, keeps: [UNASSIGNED], week: { by: { a: 30, b: 5 }, used: 89 }, borrowers: { [POOL]: turn("a") }, expected: new Map([[JSON.stringify([null, "claude-opus-5-6"]), 0.75]]), claims });
    const claims = ["a#1", "a#2"].map((thread) => claim("a", 0.75, { thread }));
    const next = (...before: readonly GoingClaim[]): unknown => {
      const { reasons, loans } = decide(stand(...before), asked("a"), []);
      return [reasons.map(({ kind }) => kind), loans];
    };
    assert.deepEqual([next(), next(claims[0]!), next(...claims)], [[[], { [POOL]: 0.75 }], [[], { [POOL]: 0.75 }], [["budget"], {}]]);
  });

  test("is remembered over a restart, and a preview changes nothing about it", () => {
    const store = new Store(null);
    // B lends 2.5, and A has borrowed some of it already.
    let loan = 1.5;
    const make = (): Standings => new Standings({
      pools: { get latest() { return { at: MONDAY, through: MONDAY, pools: [poolOf(CLAUDE, { resetsIn: left(0.5), by: { a: 30 + loan, b: 5 } })], models: [], accountsLeftOut: [], unread: [] }; } },
      budgets: { now: () => ({ division: divided({ a: 30, b: 20 }, {}, [UNASSIGNED]), covers: new Map() }), limitedSince: () => 0 } as unknown as Budgets,
      labels: { history: () => new History(["a", "b"].map((owner) => ({ kind: "said", workspace: "box", thread: owner, part: "owner", value: owner, at: 0 }))) } as unknown as Labels,
      store, whoseOf: () => ({ session }) => ({ workspace: "box", thread: session }), going: () => ({ held: [], claims: [] }), corrections: [], clock: () => MONDAY,
    });
    const open = (standings: Standings): string => gateOf(standings.now, "a", POOL).state;
    const first = make();
    first.work();
    assert.equal(store.borrowers().size, 0);
    first.refresh();
    loan = 1.8;
    first.refresh();
    assert.deepEqual([open(first), store.borrowers().get(POOL)!.budget], ["open", "a"]);
    assert.equal(open(make()), "open");
    loan = 2.6;
    first.refresh();
    loan = 1.8;
    first.refresh();
    assert.deepEqual([open(first), open(make()), store.borrowers().size], ["closed", "closed", 0]);
  });

  test("a time that was foreseen and has come is about the next interval, and none is after the reset", () => {
    const stand = stands({ shares: { a: 30, b: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by: { a: 31.6, b: 5 } } });
    const at = Date.parse(gateOf(stand, "a", POOL).reopens!.at) / 1000;
    const later = (now: Seconds): unknown => gateOf(asTimePasses(stand, now), "a", POOL).reopens;
    assert.equal(asTimePasses(stand, at - 1), stand);
    assert.deepEqual(later(at), { at: iso(at + 5 * MINUTE), about: true });
    assert.deepEqual(later(at + 7 * MINUTE), { at: iso(at + 10 * MINUTE), about: true });
    const { resetsAt } = stand.pools.get(POOL)!;
    assert.deepEqual(later(resetsAt! - MINUTE), { at: iso(resetsAt!), about: false });
    assert.equal(later(resetsAt!), null);
    assert.equal(asTimePasses(stand, resetsAt!).pools.get(POOL)!.lending, null);
  });
});

suite("a lender that comes back", () => {
  const down = (rest: Partial<Used> = {}, more: Partial<Given> = {}): Standing => stands({ shares: { a: 30, b: 20, c: 20 }, passed: 0.9, week: { by: { a: 34, b: 10, c: 15 }, used: 90, lent: { parts: new Map([["b", 4]]) }, ...rest }, ...more });

  test("goes on below the reserve with what it lent, and one that lent nothing waits", () => {
    const stand = down();
    assert.deepEqual([state(stand, "b"), state(stand, "c"), state(stand, "a")], ["open", "closed", "closed"]);
    assert.deepEqual(decide(stand, asked("b"), []).loans, {}, "it takes back its own and borrows nothing");
    assert.deepEqual(gateOf(stand, "c", POOL).reasons.map(({ text }) => text), ["Claude is down to its reserve, 10%"]);
    assert.equal(slice(stand, "b").back, 4);
  });

  test("gets no more than it has not had back, than its share has left, and than is left of the reserve", () => {
    const back = (rest: Partial<Used>): number => slice(down(rest), "b").back;
    close(back({ used: 93, by: { a: 34, b: 13, c: 15 }, paid: { b: 3 }, lent: { parts: new Map([["b", 4]]), back: new Map([["b", 3]]) } }), 1);
    close(back({ by: { a: 34, b: 19, c: 15 } }), 1);
    close(back({ by: { a: 34, b: 21, c: 15 } }), 0);
    close(back({ used: 98.5 }), 1.5);
    assert.equal(state(down({ used: 94, by: { a: 34, b: 14, c: 15 }, paid: { b: 4 }, lent: { parts: new Map([["b", 4]]), back: new Map([["b", 4]]) } }), "b"), "closed");
  });

  test("raises the point at which others stop by what it took, so that nobody's share is used up for it", () => {
    const stand = down({ used: 91.9, by: { a: 34, b: 12, c: 15 }, paid: { b: 2 }, lent: { parts: new Map([["b", 4]]), back: new Map([["b", 2]]) } });
    assert.deepEqual([stand.pools.get(POOL)!.reserveLeft, gateOf(stand, "c", POOL).reasons.some(({ kind }) => kind === "reserve"), decide(stand, asked("c"), []).reasons], [8, false, []]);
    assert.equal(state(stand, "c"), "narrowed", "outside use pushes forecast without loans past the remaining reserve by more than 2 points, narrowing rather than closing c");
    const closed = down({ used: 92, by: { a: 34, b: 12, c: 15 }, paid: { b: 2 }, lent: { parts: new Map([["b", 4]]), back: new Map([["b", 2]]) } });
    assert.equal(state(closed, "c"), "closed");
  });

  test("is forecast to use that and no more, and everybody else nothing", () => {
    const budgets = down({}, { passed: 0.5 }).pools.get(POOL)!.forecast!.budgets;
    assert.deepEqual([budgets.get("a")!.forecast, budgets.get("b")!.forecast, budgets.get("c")!.forecast], [34, 14, 15]);
  });
});

suite("the forecast with loans", () => {
  test("a budget grows past its share by what the others are on course to lend it, and the pool never past its reserve", () => {
    const given = (by: Record<string, number>, used?: number): Standing => stands({ shares: { a: 30, b: 20, c: 20 }, passed: 0.5, keeps: [UNASSIGNED], week: { by, ...(used === undefined ? {} : { used }) } });
    const lands = (stand: Standing, budget: string): number => stand.pools.get(POOL)!.forecast!.budgets.get(budget)!.forecast;
    // A heads for 56. B and C leave 10 each.
    const one = given({ a: 28, b: 5, c: 5 });
    close(lands(one, "a"), 50);
    assert.equal(gateOf(one, "a", POOL).state, "open");
    // B heads past its share as well, and both take what C leaves until they have borrowed as much for the size of their share.
    const two = given({ a: 28, b: 14, c: 5 });
    close(lands(two, "a") - 30, 6);
    close(lands(two, "b") - 20, 4);
    // With 60 from outside only 90 - 60 - 10 - 10 - ... is left for anybody.
    const three = given({ a: 28, b: 5, c: 5 }, 68);
    close(three.pools.get(POOL)!.forecast!.pool.forecast, 30 + 10 + 10 + 60);
    assert.equal(lands(three, "a"), 30);
    const four = given({ a: 28, b: 5, c: 5 }, 51.5);
    close(four.pools.get(POOL)!.forecast!.pool.forecast, 90);
    close(lands(four, "a"), 90 - 20 - 27);
  });
});

suite("how far a budget is behind its line", () => {
  const FABLE = limit("claude", "7d-fable");
  const CODEX = limit("codex", "7d");
  const division = divided({ a: 40 });
  const half = left(0.5);
  const stand = (claude: number, fable: number, codex: number, claims: readonly GoingClaim[] = []): Standing => standing(division, [poolOf(CLAUDE, { by: { a: claude }, resetsIn: half }), poolOf(FABLE, { by: { a: fable }, resetsIn: half }), poolOf(CODEX, { by: { a: codex }, resetsIn: half }), poolOf(limit("claude", "5h", 5 * HOUR), { used: 90, resetsIn: HOUR })], { claims });

  test("is what it could have used by now at an even pace, without what it used and set aside", () => {
    assert.equal(behindLine(stand(5, 0, 0), "a", "claude", "claude-opus-5-6", []), 15);
    assert.equal(behindLine(stand(25, 0, 0), "a", "claude", "claude-opus-5-6", []), -5);
    assert.equal(behindLine(stand(5, 0, 0, [claim("a", 2)]), "a", "claude", "claude-opus-5-6", []), 13);
    assert.equal(behindLine(stand(5, 0, 0, [claim(UNASSIGNED, 2)]), "a", "claude", "claude-opus-5-6", []), 15);
  });

  test("is measured on the weekly pool where it is least when a model draws on several", () => {
    assert.deepEqual([behindLine(stand(5, 12, 0), "a", "claude", "claude-fable-5-2", []), behindLine(stand(5, 12, 0), "a", "claude", "claude-opus-5-6", [])], [8, 15]);
  });

  test("chooses the provider, and there the model that is named first", () => {
    const [opus, fable, sol] = [{ provider: "claude", model: "claude-opus-5-6" }, { provider: "claude", model: "claude-fable-5-2" }, { provider: "codex", model: "gpt-6.2-sol" }] as const;
    assert.equal(furthestBehind(stand(10, 0, 5), "a", [opus, sol], []), sol);
    assert.equal(furthestBehind(stand(5, 0, 10), "a", [sol, fable, opus], []), fable);
    assert.equal(furthestBehind(stand(5, 0, 5), "a", [opus, sol], []), opus, "it is the same on both");
    assert.equal(furthestBehind(stand(5, 0, 5), "a", [], []), null);
  });
});
