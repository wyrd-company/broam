import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { NewBudget, ShareChange, Source } from "../interface/http-api.generated.ts";
import { sourceKey } from "../labels/labels.ts";
import { Store } from "../store/store.ts";
import { Budgets, isSound, Refused, withEditedBudget, withNewBudget, withoutOne, withShares, type Budgeting, type There } from "./budgets.ts";
import { RESERVE, shareOn, sliceOn, UNASSIGNED, UNDIVIDED } from "./division.ts";

const GEMINI = "antigravity/gemini-weekly";
const SHOP = { kind: "project", workspace: "box", project: "shop" } as const;
const BOX = { kind: "workspace", workspace: "box" } as const;
const GROUP = { kind: "thread-group", "thread-group": "g" } as const;
const there: There = { pools: new Map([["claude/7d", "Claude"], [GEMINI, "Gemini"]]), sources: new Set([SHOP, BOX, GROUP].map(sourceKey)) };

const NOTHING: Budgeting = { division: UNDIVIDED, covers: new Map() };
const budget = (name: string, share: number, rest: Partial<NewBudget> = {}): NewBudget => ({ name, product: null, share, covers: [], ...rest });
const week = [budget("Storefront", 55, { covers: [SHOP], exceptions: [{ pool: GEMINI, share: 25 }] }), budget("Checkout", 40, { product: "storefront", covers: [GROUP] }), budget("Billing", 15)].reduce<Budgeting>((before, wanted) => withNewBudget(before, wanted, there), NOTHING);
const share = (id: string, percent: number | null, pool: string | null = null): ShareChange => ({ target: { kind: "budget", budget: id }, pool, share: percent });
const refused = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
  return assert.fail("it was not refused");
};
const coveredBy = ({ covers }: Budgeting, source: Source): string | undefined => covers.get(sourceKey(source));

suite("what a person changes about budgets", () => {
  test("a refused share says the most or the least that it can be, and what has that", () => {
    const why = (...changes: ShareChange[]): unknown => (refused(() => withShares(week, changes, there)) as { message: string }).message;
    assert.deepEqual(refused(() => withShares(week, [share("storefront/checkout", 60)], there)), { code: "share-too-large", message: "At most 55%: all Storefront has", limit: { target: { kind: "budget", budget: "storefront/checkout" }, pool: null, share: 55 } });
    assert.equal(why(share("storefront", 30)), "At least 40%: its epics have that");
    assert.equal(why(share("billing", 80, GEMINI)), "At most 65% on Gemini: all Unassigned has there");
    assert.equal(why({ target: RESERVE, pool: null, share: 31 }), "At most 30%: all Unassigned has");
    assert.equal(why(share("storefront/checkout", 20, GEMINI), share("storefront", 10, GEMINI)), "At least 20% on Gemini: its epics have that there");
  });

  test("shares are set in their order, each from what the ones before it left, or none of them", () => {
    const { division, changes } = withShares(week, [share("storefront", 45), share("billing", 25)], there);
    assert.deepEqual([shareOn(division, "storefront", null), shareOn(division, "billing", null), sliceOn(division, UNASSIGNED, null)], [45, 25, 20]);
    assert.deepEqual(changes.map(({ from, to, left }) => [from, to, left]), [[55, 45, { budget: { id: UNASSIGNED, name: "Unassigned" }, share: 20 }], [15, 25, { budget: { id: UNASSIGNED, name: "Unassigned" }, share: 20 }]]);
    assert.equal((refused(() => withShares(week, [share("billing", 40), share("storefront", 45)], there)) as { code: string }).code, "share-too-large");
  });

  test("what is said of a pool is what every change together comes to", () => {
    const tight = withShares(week, [share("storefront", 65, GEMINI)], there);
    assert.deepEqual(withShares(tight, [share("billing", 30)], there).notes, [{ target: { kind: "budget", budget: "billing" }, pool: GEMINI, kind: "less", share: 25 }]);
    assert.deepEqual(withShares(tight, [share("billing", 30), share("billing", 5, GEMINI)], there).notes, [], "the person set that one");
    // A limit that is not read any more keeps its exceptions, and nobody is told of it.
    assert.deepEqual(withShares(tight, [share("billing", 30)], { ...there, pools: new Map([["claude/7d", "Claude"]]) }).notes, []);
  });

  test("a share that nothing can have is refused in words", () => {
    const codes = [share("docs", 5), share(UNASSIGNED, 5), share("billing", null), share("billing", 5, "claude/5h")].map((change) => (refused(() => withShares(week, [change], there)) as { code: string }).code);
    assert.deepEqual(codes, ["not-found", "invalid-call", "invalid-call", "not-found"]);
  });

  test("a type cap is set and taken away, and a budget's share is never taken from it", () => {
    const cap = { kind: "type-cap", "work-type": "review" } as const;
    const set = withShares(week, [{ target: cap, pool: null, share: 20 }], there);
    assert.deepEqual(set.changes, [{ target: cap, pool: null, from: null, to: 20, left: null }]);
    const gone = withShares(set, [{ target: cap, pool: null, share: null }], there);
    assert.deepEqual([gone.changes[0]!.from, gone.changes[0]!.to, gone.division.caps.size], [20, null, 0]);
  });

  test("a new budget gets an ID from its name, or is for the owner that is named", () => {
    const id = (wanted: NewBudget): string => withNewBudget(week, wanted, there).budget;
    assert.deepEqual([id(budget("Docs & Tools", 1)), id(budget("Crème brûlée ", 1)), id(budget("Suche", 1, { product: "storefront" })), id(budget("文档", 1)), id(budget("Invoices", 1, { owner: "billing/invoices-epic" }))], ["docs-tools", "creme-brulee", "storefront/suche", "budget-1", "billing/invoices-epic"]);
    const why = (wanted: NewBudget): unknown => Object.values(refused(() => withNewBudget(week, wanted, there)) as object).slice(0, 2);
    assert.deepEqual(why(budget("billing", 1)), ["budget-exists", "There is a budget Billing already."]);
    assert.deepEqual(why(budget("Unassigned", 1)), ["budget-exists", "There is a budget Unassigned already."]);
    assert.deepEqual(why(budget("Search", 1, { product: "docs" })), ["not-found", "There is no such product any more."]);
    assert.deepEqual(why(budget("Search", 1, { product: "storefront/checkout" })), ["not-found", "There is no such product any more."]);
    assert.deepEqual(why(budget(" ", 1)), ["invalid-call", "The budget needs a name."]);
    assert.deepEqual(why(budget("Search", 20, { product: "storefront" })), ["share-too-large", "At most 15%: all Storefront has"]);
  });

  test("the first budget's form sets the reserve too, and a share is taken from what that leaves", () => {
    const { division, changes } = withNewBudget(NOTHING, budget("Storefront", 85, { reserve: 15 }), there);
    assert.deepEqual([division.reserve.share, sliceOn(division, UNASSIGNED, null)], [15, 0]);
    assert.deepEqual(changes.map(({ target, from, to, left }) => [target.kind, from, to, left?.share]), [["reserve", 10, 15, 0], ["budget", null, 85, 0]]);
    assert.equal((refused(() => withNewBudget(NOTHING, budget("Storefront", 86, { reserve: 15 }), there)) as { message: string }).message, "At most 85%: all Unassigned has");
  });

  test("ticking exactly what another budget covers moves it, and saving a form sets everything in it", () => {
    const moved = withNewBudget(week, budget("Tools", 5, { covers: [BOX, SHOP] }), there);
    assert.deepEqual([SHOP, BOX, GROUP].map((source) => coveredBy(moved, source)), ["tools", "tools", "storefront/checkout"]);
    const edited = withEditedBudget(moved, "tools", "Docs and tools", [BOX], there);
    assert.deepEqual([edited.division.budgets.get("tools")!.name, coveredBy(edited, SHOP), coveredBy(edited, BOX)], ["Docs and tools", undefined, "tools"]);
    assert.equal(shareOn(edited.division, "tools", null), 5);
    const gone = { kind: "project", workspace: "box", project: "gone" } as const;
    assert.equal((refused(() => withEditedBudget(moved, "tools", "Tools", [gone], there)) as { code: string }).code, "not-found");
    // What it covers already stays when T3 Code does not list it any more.
    assert.equal(coveredBy(withEditedBudget(moved, "tools", "Tools", [BOX], { ...there, sources: new Set() }), BOX), "tools");
  });

  test("a budget that goes gives back its share and what it covers, and says where its use counts then", () => {
    const epic = withoutOne(week, "storefront/checkout");
    assert.deepEqual([epic.into, sliceOn(epic.division, "storefront", null), coveredBy(epic, GROUP)], ["storefront", 55, undefined]);
    const product = withoutOne(week, "storefront");
    assert.deepEqual([product.into, shareOn(product.division, "storefront/checkout", null), sliceOn(product.division, UNASSIGNED, null), coveredBy(product, GROUP)], [UNASSIGNED, 40, 35, "storefront/checkout"]);
    assert.equal((refused(() => withoutOne(week, "docs")) as { code: string }).code, "not-found");
  });

  test("what is kept is read back as it was, and only what differs is set", () => {
    const store = new Store(null);
    const budgets = new Budgets(store);
    const capped = withShares(week, [{ target: { kind: "type-cap", "work-type": "review" }, pool: GEMINI, share: 20 }, { target: RESERVE, pool: GEMINI, share: 12 }], there);
    assert.deepEqual(budgets.now(), NOTHING);
    store.changeSettings(budgets.settingsFor(capped), "one");
    const { division, covers } = capped;
    assert.deepEqual(budgets.now(), { division, covers });
    assert.ok(isSound(budgets.now()));
    assert.deepEqual([...budgets.settingsFor(withShares(capped, [share("billing", 20)], there))], [["share:budget:billing", 20]]);
    assert.deepEqual([...budgets.settingsFor(withoutOne(capped, "billing"))].map(([, value]) => value), [null, null, null]);
  });
});
