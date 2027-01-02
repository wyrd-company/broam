import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { MONDAY } from "../../tests/told.ts";
import { DAY } from "../pools/types.ts";
import { applyDue, schedule } from "./schedules.ts";

const AT = MONDAY + DAY;
const shares = ({ store }: Budgeting): Record<string, number> => Object.fromEntries(store.books.budgets().filter(({ status }) => status === "active").map(({ name, share }) => [name, share]));

suite("shares for later", () => {
  test("those of one change set change together once their time has come, also where one has to give the other room", () => {
    const all = new Budgeting();
    const { store } = all;
    const [docs, shop] = [all.ongoing("Docs", 60), all.ongoing("Shop", 20)];
    schedule(store.books, { budget: shop, share: 50, at: AT, changeSet: "cs_1" });
    schedule(store.books, { budget: docs, share: 30, at: AT, isSpared: true, changeSet: "cs_1" });
    assert.deepEqual(applyDue(store, AT - 1), []);
    assert.deepEqual(shares(all), { Docs: 60, Shop: 20, Unassigned: 10 }, "a share to come takes nothing before");
    const revision = store.divisionRevision();
    assert.deepEqual(applyDue(store, AT + 5), [{ changeSet: "cs_1", at: AT, outcome: "applied" }]);
    assert.deepEqual(shares(all), { Docs: 30, Shop: 50, Unassigned: 10 });
    assert.equal(store.divisionRevision(), revision + 1);
    assert.deepEqual(all.sql("SELECT budget_id, cut_at, old_share, new_share FROM budget_grandfather"), [{ budget_id: docs, cut_at: AT + 5, old_share: 60, new_share: 30 }]);
    assert.deepEqual(all.sql("SELECT origin, change_set_id FROM audit_event"), [{ origin: "broam", change_set_id: "cs_1" }]);
    assert.deepEqual([applyDue(store, AT + 10), store.books.scheduled()], [[], []]);
  });

  test("what does not fit waits as a whole until there is room", () => {
    const all = new Budgeting();
    const { store } = all;
    const [docs, shop] = [all.ongoing("Docs", 50), all.ongoing("Shop", 20)];
    for (const [budget, share] of [[docs, 60], [shop, 40]] as const) schedule(store.books, { budget, share, at: AT, changeSet: "cs_1" });
    assert.equal(applyDue(store, AT)[0]?.outcome, "blocked");
    assert.deepEqual([shares(all), store.books.scheduled().map(({ status }) => status)], [{ Docs: 50, Shop: 20, Unassigned: 20 }, ["blocked", "blocked"]]);
    all.change((edit) => edit.setReserve(0));
    assert.equal(applyDue(store, AT + 1)[0]?.outcome, "applied");
    assert.deepEqual(shares(all), { Docs: 60, Shop: 40, Unassigned: 0 });
  });

  test("one whose budget has ended is taken away, and the others go on", () => {
    const all = new Budgeting();
    const { store } = all;
    const [docs, shop] = [all.ongoing("Docs", 50), all.ongoing("Shop", 20)];
    schedule(store.books, { budget: docs, share: 10, at: AT, changeSet: "cs_1" });
    schedule(store.books, { budget: shop, share: 30, at: AT, changeSet: "cs_1" });
    schedule(store.books, { budget: docs, share: 20, at: AT + 1, changeSet: "cs_2" });
    all.change((edit) => edit.close(docs));
    assert.deepEqual(applyDue(store, AT + 1).map(({ outcome }) => outcome), ["applied", "cancelled"]);
    assert.deepEqual(shares(all), { Shop: 30, Unassigned: 60 });
    assert.equal(all.sql("SELECT 1 FROM audit_event").length, 3);
  });

  test("a second one for the same time takes the place of the first, and nobody schedules what has no share of its own", () => {
    const all = new Budgeting();
    const { store } = all;
    const docs = all.ongoing("Docs", 50);
    schedule(store.books, { budget: docs, share: 10, at: AT, changeSet: "cs_1" });
    schedule(store.books, { budget: docs, share: 20, at: AT, changeSet: "cs_2" });
    assert.deepEqual(store.books.scheduled().map(({ share, changeSet }) => [share, changeSet]), [[20, "cs_2"]]);
    schedule(store.books, { budget: docs, share: null, at: AT, changeSet: "cs_3" });
    assert.deepEqual(store.books.scheduled(), []);
    assert.throws(() => schedule(store.books, { budget: docs, share: null, at: AT, changeSet: "cs_3" }), /Nothing is scheduled for Docs/u);
    assert.throws(() => schedule(store.books, { budget: "bdg_unassigned", share: 5, at: AT, changeSet: "cs_3" }), /cannot be scheduled/u);
  });
});
