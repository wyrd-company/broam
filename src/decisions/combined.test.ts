import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { claim } from "../../tests/standing.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { expectedUsd, NOT_COMBINED, Stand, type BudgetNow, type Combined, type PartNow } from "./combined.ts";

const budget = (id: string, share: number, real = 0, rest: Partial<BudgetNow> = {}): BudgetNow => ({ id, name: id, kind: "ongoing", share, lends: true, borrows: true, spent: real, real, waiting: 0, heldBack: 0, lent: 0, returned: 0, opensAt: null, ...rest });
/** Combined capacity as the design's worked week has it: $10,000, of which the reserve keeps a tenth. What is left over is Unassigned's. */
function combinedOf(budgets: readonly BudgetNow[], rest: Partial<Combined> = {}): Combined {
  const left = 100 - 10 - budgets.reduce((sum, { share }) => sum + share, 0);
  const all = budgets.some(({ id }) => id === UNASSIGNED_BUDGET) ? budgets : [...budgets, budget(UNASSIGNED_BUDGET, left)];
  return { ...NOT_COMBINED, capacity: 10_000, budgets: new Map(all.map((one) => [one.id, one])), used: all.reduce((sum, { real }) => sum + real, 0), ...rest };
}
const turnOf = (of: string): Pick<Combined, "borrower"> => ({ borrower: { budget: of, since: 0, usedAt: null, passed: [] } });
const round = (usd: number | null): number | null => (usd === null ? null : Math.round(usd));

suite("what budgets have of combined capacity", () => {
  test("nothing closes while nobody knows what capacity there is, whatever was used", () => {
    const stand = new Stand(combinedOf([budget("alpha", 0, 9000, { borrows: false })], { capacity: null }), []);
    assert.deepEqual([stand.isOpen("alpha"), stand.isNarrowed("alpha"), stand.leftOf("alpha"), stand.lendable], [true, false, null, 0]);
    assert.equal(expectedUsd({ capacity: null, expected: new Map() }, "review", "opus"), null);
  });

  test("the worked week: others lend half of what they leave, and a budget past its share goes on with that", () => {
    const week = combinedOf([budget("alpha", 40, 4000), budget("maintenance", 20, 1200), budget("personal", 10), budget(UNASSIGNED_BUDGET, 20, 1000)], turnOf("alpha"));
    const stand = new Stand(week, []);
    assert.deepEqual(["alpha", "maintenance", "personal", UNASSIGNED_BUDGET].map((id) => round(stand.spareOf(id))), [0, 400, 500, 500]);
    assert.deepEqual([round(stand.lendable), stand.isOpen("alpha"), round(stand.leftOf("alpha"))], [1400, true, 1400]);
  });

  test("what waits, what an epic still takes of its bet and a budget that keeps its share are not lent", () => {
    const spare = (rest: Partial<BudgetNow>): number => round(new Stand(combinedOf([budget("alpha", 20, 500, rest)]), []).spareOf("alpha"))!;
    assert.deepEqual([spare({}), spare({ waiting: 300 }), spare({ waiting: 300, heldBack: 1000 }), spare({ waiting: 1600 }), spare({ lends: false })], [750, 600, 100, 0, 0]);
  });

  test("no more can be borrowed than all of them have above the reserve, without what is borrowed and set aside already", () => {
    const budgets = [budget("alpha", 40, 4600), budget("beta", 30, 1000), budget(UNASSIGNED_BUDGET, 20, 0)];
    // Beta and Unassigned lend 1000 each, and 600 of that are borrowed.
    assert.equal(round(new Stand(combinedOf(budgets), []).lendable), 1400);
    assert.equal(round(new Stand(combinedOf(budgets), [claim("alpha", 100)]).lendable), 1300, "what is set aside for a run on a loan is a loan");
    assert.equal(round(new Stand(combinedOf(budgets), [claim("beta", 100)]).lendable), 1350, "and for any other it makes the margin smaller");
    assert.equal(round(new Stand(combinedOf(budgets, { used: 8900 }), []).lendable), 100, "the reserve is nobody's");
    assert.equal(new Stand(combinedOf(budgets, { used: 9500 }), []).lendable, 0);
  });

  test("a budget closes at its share when it has none, never borrows, nothing is lent or another has its turn", () => {
    const states = (rest: Partial<BudgetNow>, share = 20, known: Partial<Combined> = turnOf("alpha")): boolean => new Stand(combinedOf([budget("alpha", share, (share / 100) * 10_000, rest), budget("beta", 30)], known), []).isOpen("alpha");
    assert.deepEqual([states({}), states({ borrows: false }), states({}, 0), states({}, 20, turnOf("beta")), states({}, 20, { ...turnOf("alpha"), used: 9000 })], [true, false, false, false, false]);
  });

  test("what runs have set aside counts against the share, and a run does not count its own", () => {
    const week = combinedOf([budget("alpha", 10, 950, { borrows: false })]);
    const claims = [claim("alpha", 60, { id: "start-1", isReservation: true })];
    assert.deepEqual([new Stand(week, []), new Stand(week, claims), new Stand(week, claims, ({ id }) => id === "start-1")].map((stand) => stand.isOpen("alpha")), [true, false, true]);
    // What is to come out of a ready release is not the budget's, and what the run was measured to use since is counted already.
    assert.equal(new Stand(week, [claim("alpha", 60, { release: "release-1" })]).isOpen("alpha"), true);
    assert.equal(new Stand({ ...week, charged: new Map([["start-1", 30]]) }, claims).isOpen("alpha"), true);
    assert.equal(new Stand(week, [claim("alpha", null)]).spentOf("alpha"), 950, "nobody knows what it takes");
  });

  test("narrows a budget close to its share once all of them are within ten points of the reserve", () => {
    const narrowed = (used: number, real: number, rest: Partial<BudgetNow> = {}): boolean => new Stand(combinedOf([budget("alpha", 20, real, rest), budget("beta", 30)], { used, ...turnOf("beta") }), []).isNarrowed("alpha");
    assert.deepEqual([narrowed(7999, 1900), narrowed(8000, 1799), narrowed(8000, 1800), narrowed(8999, 1999)], [false, false, true, true]);
    assert.equal(narrowed(8500, 2000), false, "one that is closed is not narrowed as well");
    assert.equal(narrowed(8000, 2200, { spent: 1700 }), false, "what a cut spares counts for nothing of its own");
  });

  test("a sub-slice closes at its part of its budget, whatever that has left", () => {
    const part = (spent: number): PartNow => ({ id: "library", name: "Library", parent: "alpha", share: 30, spent, opensAt: null });
    const used = (spent: number, claims = [claim("alpha", 0)]): boolean => new Stand(combinedOf([budget("alpha", 20, spent)], { parts: new Map([["library", part(spent)]]) }), claims).isPartUsedUp("library");
    assert.deepEqual([used(599), used(600), used(599, [claim("alpha", 5, { slice: "library" })])], [false, true, true]);
  });
});

suite("a lender that comes back", () => {
  const back = (rest: Partial<BudgetNow>, others: readonly BudgetNow[] = []): number => round(new Stand(combinedOf([budget("personal", 10, 0, rest), ...others]), []).returningOf("personal"))!;

  test("may take what others borrowed of it from the reserve, and gets less by as much as it uses", () => {
    assert.deepEqual([back({}), back({ lent: 214 }), back({ lent: 214, returned: 100 }), back({ lent: 214, returned: 214 })], [0, 214, 114, 0]);
  });
  test("never gets more than is left of its share", () => {
    assert.deepEqual([back({ lent: 500, spent: 800, real: 800 }), back({ lent: 500, spent: 800, real: 800, returned: 150 }), back({ lent: 500, spent: 1000, real: 1000 })], [200, 50, 0]);
  });
  test("one that never lends gets it while anything is borrowed at all", () => {
    assert.deepEqual([back({ lends: false }), back({ lends: false }, [budget("alpha", 40, 4300)]), back({ lends: false, returned: 250 }, [budget("alpha", 40, 4300)])], [0, 300, 50]);
  });
});
