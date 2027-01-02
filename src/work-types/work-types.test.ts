import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { MONDAY } from "../../tests/told.ts";
import { NO_RULES } from "../store/books.ts";
import { unknownType, workTypeNames, WorkTypeEdit } from "./work-types.ts";

const covering = (...types: readonly string[]) => ({ rules: { ...NO_RULES, "work-types": types } });

suite("the list of types of work", () => {
  const story = () => {
    const all = new Budgeting();
    const types = new WorkTypeEdit(all.store.books, MONDAY);
    for (const name of ["updates", "triage"]) types.upsert({ name });
    all.thread("one");
    all.say("one", "work-type", "updates");
    return { all, types, names: (): string[] => [...workTypeNames(all.store.books)] };
  };

  test("whoever saves one that the update took over has reviewed it", () => {
    const { all, types } = story();
    all.run("UPDATE work_type SET review_needed = 1");
    types.upsert({ of: "triage", name: "triage", description: "Looks through the backlog" });
    assert.deepEqual(all.store.books.workTypes(), [{ name: "triage", description: "Looks through the backlog", reviewNeeded: false }, { name: "updates", description: "", reviewNeeded: true }]);
    assert.throws(() => types.upsert({ name: "triage" }), /already/u);
    assert.throws(() => types.upsert({ of: "typo", name: "other" }), /There is no type of work typo/u);
  });

  test("threads and budgets follow a new name, and so does a limit from 0.1", () => {
    const { all, types, names } = story();
    const budget = all.ongoing("Updates", 10, covering("updates"));
    all.run("INSERT INTO setting VALUES ('share:cap:updates', '5', 'a'), ('share:cap:updates@claude/7d', '6', 'b'), ('share:cap:updates-more', '7', 'c')");
    types.upsert({ of: "updates", name: "dependency-updates" });
    assert.deepEqual(names(), ["dependency-updates", "triage"]);
    assert.equal(all.of("one"), "Updates, work-type");
    assert.deepEqual(all.store.books.budget(budget)!.rules["work-types"], ["dependency-updates"]);
    assert.deepEqual(all.sql("SELECT name FROM setting ORDER BY value").map(({ name }) => name), ["share:cap:dependency-updates", "share:cap:dependency-updates@claude/7d", "share:cap:updates-more"]);
    assert.throws(() => types.upsert({ of: "triage", name: "dependency-updates" }), /can only be merged/u);
  });

  test("one that becomes a part of another leaves it its threads and its budget", () => {
    const { all, types, names } = story();
    all.ongoing("Updates", 10, covering("updates", "triage"));
    types.merge("updates", "triage");
    assert.deepEqual([names(), all.of("one"), all.counts.workType("box", "one").value], [["triage"], "Updates, work-type", "triage"]);
    assert.throws(() => types.merge("triage", "triage"), /a part of itself/u);
    assert.throws(() => types.merge("updates", "triage"), /There is no type of work updates/u);
  });

  test("two budgets that would cover the same type after it refuse it", () => {
    const { all } = story();
    all.ongoing("Updates", 10, covering("updates"));
    all.ongoing("Triage", 10, covering("triage"));
    assert.throws(() => all.change(() => new WorkTypeEdit(all.store.books, MONDAY).merge("updates", "triage")), /both cover the type of work triage/u);
    assert.deepEqual([all.of("one"), workTypeNames(all.store.books).size], ["Updates, work-type", 2]);
  });

  test("one goes only when nothing holds by it, and its threads have none then", () => {
    const { all, types, names } = story();
    const budget = all.ongoing("Updates", 10, covering("updates"));
    assert.throws(() => types.delete("updates"), /Updates covers the type of work updates/u);
    all.change((edit) => edit.update(budget, { rules: NO_RULES }));
    all.run("INSERT INTO setting VALUES ('share:cap:updates@claude/7d', '5', 'a')");
    for (const work of [() => types.delete("updates"), () => types.merge("updates", "triage")]) assert.throws(work, /limit from Broam 0\.1/u);
    all.run("UPDATE setting SET value = NULL");
    types.delete("updates");
    assert.deepEqual([names(), all.counts.workType("box", "one")], [["triage"], { value: null, from: null }]);
    types.upsert({ name: "updates", description: "Again" });
    assert.deepEqual(names(), ["triage", "updates"]);
    types.delete("triage");
    types.upsert({ of: "updates", name: "triage" });
    assert.deepEqual(all.store.books.workTypes().map(({ name, description }) => [name, description]), [["triage", "Again"]], "a name that is free again can be given to another");
  });

  test("whoever names another one is told which there are", () => {
    assert.equal(unknownType("a", new Set(["a"])), null);
    assert.equal(unknownType("b", new Set())?.text, 'Broam has no work type "b". It has none.');
    assert.equal(unknownType("b", new Set(["c", "a", "d"]))?.text, 'Broam has no work type "b". It has a, c and d.');
  });
});
