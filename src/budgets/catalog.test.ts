import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { MONDAY } from "../../tests/told.ts";
import { attribute } from "../labels/declaring.ts";
import { DAY, HOUR, INTERVAL } from "../pools/types.ts";
import { WorkTypeEdit } from "../work-types/work-types.ts";
import { NO_RULES } from "../store/books.ts";
import { CannotApply, lastShare, passedOn, reserveOf, resolve } from "./catalog.ts";

const rules = (rest: Partial<typeof NO_RULES>): typeof NO_RULES => ({ ...NO_RULES, ...rest });
/** The share of each budget that is active, by its name, with the reserve. */
const shares = ({ store }: Budgeting): Record<string, number> => {
  const all = store.books.budgets();
  const own = Object.fromEntries(all.filter(({ status, parent }) => status === "active" && parent === null).map(({ name, share }) => [name, share]));
  assert.equal(Math.round(Object.values(own).reduce((sum, share) => sum + share, reserveOf(all)) * 10), 1000, "all of it adds up");
  return own;
};
const refused = (work: () => unknown, text: RegExp): void => void assert.throws(work, (error) => error instanceof CannotApply && text.test(error.message));
const get = ({ store }: Budgeting, id: string) => store.books.budget(id)!;

suite("budgets", () => {
  test("one gets an ID for good, and its share comes from Unassigned", () => {
    const all = new Budgeting();
    const docs = all.ongoing("Docs", 25.5);
    assert.match(docs, /^bdg_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
    assert.deepEqual(shares(all), { Docs: 25.5, Unassigned: 64.5 });
    all.change((edit) => edit.update(docs, { name: "Documents", share: 20 }));
    assert.deepEqual(shares(all), { Documents: 20, Unassigned: 70 });
    all.change((edit) => edit.delete(docs, () => false));
    assert.notEqual(all.ongoing("Docs", 25.5), docs);
    assert.deepEqual(shares(all), { Docs: 25.5, Unassigned: 64.5 });
    all.change((edit) => edit.setReserve(15));
    assert.deepEqual(shares(all), { Docs: 25.5, Unassigned: 59.5 });
  });

  test("what changes together has to fit together, and nothing of it is made when it does not", () => {
    const all = new Budgeting();
    const docs = all.ongoing("Docs", 80);
    refused(() => all.change((edit) => edit.create({ kind: "epic", name: "Checkout", share: 20 })), /come to 110%, which is 10% too much/u);
    assert.deepEqual(shares(all), { Docs: 80, Unassigned: 10 });
    all.change((edit) => {
      edit.create({ kind: "epic", name: "Checkout", share: 20 });
      edit.update(docs, { share: 70 });
    });
    assert.deepEqual(shares(all), { Docs: 70, Checkout: 20, Unassigned: 0 });
  });

  test("two active budgets never cover the same", () => {
    const all = new Budgeting();
    new WorkTypeEdit(all.store.books, MONDAY).upsert({ name: "updates" });
    const own = { threadGroup: "g", rules: rules({ "thread-groups": ["h"], "work-types": ["updates"], repos: ["example/shop"], projects: [{ workspace: "box", project: "shop" }], workspaces: ["box"], operator: "ana" }) };
    const first = all.ongoing("First", 10, own);
    const same: Parameters<Budgeting["ongoing"]>[2][] = [{ threadGroup: "h" }, { rules: rules({ "thread-groups": ["g"] }) }, { rules: rules({ "work-types": ["updates"] }) }, { rules: rules({ repos: ["Example/Shop"] }) }, { rules: rules({ projects: [{ project: "shop", workspace: "box" }] }) }, { rules: rules({ workspaces: ["box"] }) }, { rules: rules({ operator: "ana" }) }];
    for (const rest of same) refused(() => all.ongoing("Second", 10, rest), /First and Second both cover/u);
    refused(() => all.epic("Second", 10, { threadGroup: "g" }), /both cover the same thread group/u);
    all.change((edit) => edit.close(first));
    all.ongoing("Second", 10, own);
    refused(() => all.change((edit) => edit.reopen(first, 10)), /both cover/u);
  });

  test("an epic covers no type of work and no person, and only an epic has a bet", () => {
    const all = new Budgeting();
    new WorkTypeEdit(all.store.books, MONDAY).upsert({ name: "updates" });
    refused(() => all.epic("Checkout", 10, { rules: rules({ "work-types": ["updates"] }) }), /only an ongoing budget covers a type of work/u);
    refused(() => all.epic("Checkout", 10, { rules: rules({ operator: "ana" }) }), /only an ongoing budget is for a person/u);
    refused(() => all.ongoing("Docs", 10, { rules: rules({ "work-types": ["typo"] }) }), /typo, which is not on the list/u);
    refused(() => all.epic("Checkout", 10, { githubUrl: "http://github.com/example/shop/issues/1" }), /https:/u);
    refused(() => all.ongoing("Docs", 10, { estimateUsd: 10 }), /only an epic has/u);
    const docs = all.ongoing("Docs", 10);
    refused(() => all.change((edit) => edit.update(docs, { outcomes: "It is done" })), /only an epic has/u);
  });

  test("Unassigned stays, and only whether it lends and borrows can be set", () => {
    const all = new Budgeting();
    const docs = all.ongoing("Docs", 10);
    const id = "bdg_unassigned";
    for (const work of [(edit) => edit.close(id), (edit) => edit.convert(id, "epic"), (edit) => edit.merge(id, docs), (edit) => edit.merge(docs, id), (edit) => edit.delete(id, () => false), (edit) => edit.update(id, { share: 5 }), (edit) => edit.update(id, { name: "Rest" })] satisfies Parameters<Budgeting["change"]>[0][]) refused(() => all.change(work), /Unassigned/u);
    all.change((edit) => edit.update(id, { lends: false }));
    assert.equal(get(all, id).lends, false);
  });
});

suite("the end of a budget", () => {
  test("its share goes to Unassigned, and it can be opened again with any that fits", () => {
    const all = new Budgeting();
    const grant = { kind: "thread", workspace: "box", thread: "lead" } as const;
    const checkout = all.epic("Checkout", 40, { autoCloseGrant: grant, estimateUsd: 100 });
    all.now += DAY;
    all.change((edit) => edit.close(checkout));
    assert.deepEqual(shares(all), { Unassigned: 90 });
    const closed = get(all, checkout);
    assert.deepEqual([closed.status, closed.closedAt, closed.autoCloseGrant, closed.closeAuthorityFrom, lastShare(all.store.books, closed)], ["closed", MONDAY + DAY, null, null, 40]);
    for (const work of [(edit) => edit.close(checkout), (edit) => edit.update(checkout, { share: 1 }), (edit) => edit.convert(checkout, "ongoing")] satisfies Parameters<Budgeting["change"]>[0][]) refused(() => all.change(work), /Checkout is closed/u);
    const docs = all.ongoing("Docs", 70);
    all.now += DAY;
    refused(() => all.change((edit) => edit.reopen(checkout, 40)), /too much/u);
    all.change((edit) => {
      edit.reopen(checkout, 40);
      edit.update(docs, { share: 50 });
    });
    assert.deepEqual(shares(all), { Checkout: 40, Docs: 50, Unassigned: 0 });
    refused(() => all.change((edit) => edit.reopen(checkout, 40)), /is not closed/u);
  });

  test("no authority from before an epic was opened again or stopped being one closes it", () => {
    const all = new Budgeting();
    const grant = { kind: "thread", workspace: "box", thread: "lead" } as const;
    const checkout = all.epic("Checkout", 10);
    const authority = (): unknown => [get(all, checkout).autoCloseGrant, get(all, checkout).closeAuthorityFrom];
    all.change((edit) => edit.update(checkout, { autoCloseGrant: grant }));
    assert.deepEqual(authority(), [grant, null]);
    all.now = MONDAY + HOUR;
    all.change((edit) => (edit.close(checkout), edit.reopen(checkout, 10)));
    assert.deepEqual(authority(), [null, MONDAY + HOUR]);
    all.change((edit) => edit.update(checkout, { autoCloseGrant: grant }));
    all.now = MONDAY + 2 * HOUR;
    all.change((edit) => edit.convert(checkout, "ongoing"));
    assert.deepEqual(authority(), [null, MONDAY + 2 * HOUR]);
    all.now = MONDAY;
    all.change((edit) => (edit.convert(checkout, "epic"), edit.close(checkout), edit.reopen(checkout, 10)));
    assert.deepEqual(authority(), [null, MONDAY + 2 * HOUR], "a clock that was set back brings none back");
  });

  test("what it used counts in Unassigned up to its share", () => {
    const one = { share: 10, capacity: 1000 };
    assert.deepEqual([passedOn({ ...one, spent7d: 40 }), passedOn({ ...one, spent7d: 250 }), passedOn({ ...one, spent7d: 250, capacity: null })], [40, 100, 250]);
  });

  test("converting keeps everything but what the other kind cannot have", () => {
    const all = new Budgeting();
    new WorkTypeEdit(all.store.books, MONDAY).upsert({ name: "updates" });
    const docs = all.ongoing("Docs", 10, { threadGroup: "g", rules: rules({ "work-types": ["updates"] }) });
    const slice = all.change((edit) => edit.upsertSubSlice({ parent: docs, name: "Box", share: 50, rules: { repos: [], projects: [], workspaces: ["box"] } }));
    refused(() => all.change((edit) => edit.convert(docs, "epic")), /type of work.*sub-slices/u);
    all.change((edit) => {
      edit.convert(docs, "epic");
      edit.update(docs, { rules: NO_RULES });
      edit.deleteSubSlice(slice);
    });
    assert.deepEqual([get(all, docs).kind, get(all, docs).threadGroup, get(all, docs).share], ["epic", "g", 10]);
  });
});

suite("merging", () => {
  test("one budget gets everything of the other, whose ID leads to it", () => {
    const all = new Budgeting();
    const { books } = all.store;
    const [from, into] = [all.ongoing("From", 15, { threadGroup: "g", rules: rules({ repos: ["example/one"], operator: "ana" }) }), all.ongoing("Into", 20, { threadGroup: "h", rules: rules({ repos: ["example/two"] }) })];
    all.thread("one");
    attribute(all.store, [{ workspace: "box", thread: "one" }], from, "cs_1", MONDAY);
    all.run("INSERT INTO budget_alias VALUES ('from', ?, 1)", from);
    all.run("INSERT INTO budget_lifetime_spend VALUES (?, 5), (?, 7)", from, into);
    all.change((edit) => edit.merge(from, into));
    assert.deepEqual(shares(all), { Into: 35, Unassigned: 55 });
    const merged = get(all, into);
    assert.deepEqual([merged.threadGroup, merged.rules], ["h", rules({ "thread-groups": ["g"], repos: ["example/two", "example/one"], operator: "ana" })]);
    assert.deepEqual([get(all, from).status, get(all, from).mergedInto], ["merged", into]);
    for (const reference of ["from", from]) assert.equal(resolve(books, reference)?.budget.id, into);
    assert.deepEqual([...all.store.lifetimeSpend()], [[into, 12]]);
    assert.deepEqual(all.sql("SELECT budget_id FROM thread_attribution"), [{ budget_id: into }]);
    const third = all.ongoing("Third", 5);
    all.change((edit) => edit.merge(into, third));
    assert.equal(resolve(books, from)?.budget.id, third);
    refused(() => all.change((edit) => edit.merge(from, third)), /a part of itself/u);
    refused(() => all.change((edit) => edit.delete(third, () => false)), /became a part of Third/u);
  });

  test("it is refused where the two do not fit together", () => {
    const all = new Budgeting();
    new WorkTypeEdit(all.store.books, MONDAY).upsert({ name: "updates" });
    const [docs, epic] = [all.ongoing("Docs", 10, { rules: rules({ "work-types": ["updates"] }) }), all.epic("Checkout", 10)];
    refused(() => all.change((edit) => edit.merge(docs, epic)), /Checkout is an epic/u);
    const [ana, ben] = [all.ongoing("Ana", 5, { rules: rules({ operator: "ana" }) }), all.ongoing("Ben", 5, { rules: rules({ operator: "ben" }) })];
    refused(() => all.change((edit) => edit.merge(ana, ben)), /a budget is for one person/u);
    all.change((edit) => edit.upsertSubSlice({ parent: docs, name: "Box", share: 50, rules: { repos: [], projects: [], workspaces: ["box"] } }));
    refused(() => all.change((edit) => edit.merge(docs, ana)), /has sub-slices/u);
  });
});

suite("sub-slices", () => {
  test("they have parts of an ongoing budget, and none of the week", () => {
    const all = new Budgeting();
    const docs = all.ongoing("Docs", 10);
    const box = { repos: [], projects: [], workspaces: ["box"] };
    const first = all.change((edit) => edit.upsertSubSlice({ parent: docs, name: "Box", share: 60, rules: box }));
    assert.deepEqual(shares(all), { Docs: 10, Unassigned: 80 });
    refused(() => all.change((edit) => edit.upsertSubSlice({ parent: docs, name: "Box too", share: 50, rules: box })), /come to 110% of it/u);
    refused(() => all.change((edit) => edit.upsertSubSlice({ parent: docs, name: "Nowhere", share: 5, rules: { ...box, workspaces: [] } })), /names no place/u);
    refused(() => all.change((edit) => edit.upsertSubSlice({ parent: all.epic("Checkout", 5), name: "Box", share: 5, rules: box })), /only an ongoing budget has sub-slices/u);
    refused(() => all.change((edit) => edit.upsertSubSlice({ parent: first, name: "Inner", share: 5, rules: box })), /is a sub-slice/u);
    all.change((edit) => edit.upsertSubSlice({ id: first, parent: docs, name: "Box", share: 100, rules: box, priority: 3 }));
    assert.deepEqual([get(all, first).share, get(all, first).priority], [100, 3]);
    refused(() => all.change((edit) => edit.delete(docs, () => false)), /has sub-slices/u);
    refused(() => attribute(all.store, [{ workspace: "box", thread: "one" }], first, "cs_1", MONDAY), /is a sub-slice/u);
    all.change((edit) => edit.deleteSubSlice(first));
    all.change((edit) => edit.delete(docs, () => false));
  });
});

test("a budget in which work has counted can only be closed", () => {
  const all = new Budgeting();
  const hasUse = (id: string): boolean => {
    const counts = all.counts;
    return all.store.usageEntries(0, Number.MAX_SAFE_INTEGER).some(({ interval, workspace, session }) => counts.of(workspace, session, interval).budget.id === id);
  };
  const docs = all.ongoing("Docs", 10, { threadGroup: "g" });
  all.thread("one", { group: "g" });
  all.use(MONDAY, { one: 1 });
  refused(() => all.change((edit) => edit.delete(docs, hasUse)), /so it can only be closed/u);
  all.store.deleteBefore(MONDAY + INTERVAL, { budgetOf: () => docs });
  refused(() => all.change((edit) => edit.delete(docs, hasUse)), /so it can only be closed/u);
  const old = all.ongoing("Old", 5);
  all.run("INSERT INTO budget_alias VALUES ('old', ?, 1)", old);
  all.run("INSERT INTO period VALUES ('claude', 'c', '7d', 1, 2, 2, 1, 2, 1, 0, 0, 1, NULL, NULL)");
  all.run(`INSERT INTO period_charge VALUES ('claude', 'c', '7d', 2, 1, NULL, NULL, NULL, NULL, 'old', NULL, NULL, 1, 1, 0, 0, 0)`);
  refused(() => all.change((edit) => edit.delete(old, hasUse)), /so it can only be closed/u);
});
