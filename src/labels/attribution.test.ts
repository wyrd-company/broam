import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { assertFitsSchema } from "../../tests/definition.ts";
import { CannotApply } from "../budgets/catalog.ts";
import { NO_RULES } from "../store/books.ts";
import { HOUR, INTERVAL } from "../pools/types.ts";
import { MONDAY } from "../../tests/told.ts";
import { WorkTypeEdit } from "../work-types/work-types.ts";
import { attributions, budgetsOfUse, NO_FACTS } from "./attribution.ts";
import { attribute, declareOwner, followPlaces, label } from "./declaring.ts";

const BY = { workspace: "box" };
const rules = (rest: Partial<typeof NO_RULES>): typeof NO_RULES => ({ ...NO_RULES, ...rest });
const withTypes = (...names: readonly string[]): Budgeting => {
  const all = new Budgeting();
  for (const name of names) new WorkTypeEdit(all.store.books, MONDAY).upsert({ name });
  return all;
};

suite("which budget a thread counts in", () => {
  /** A thread for which every step leads to another budget, and what takes the first of them away. */
  test("each step comes before all those after it", () => {
    const all = withTypes("updates");
    all.epic("Pinned", 1);
    const [pinned] = all.sql("SELECT id FROM budget WHERE name = 'Pinned'") as [{ id: string }];
    all.epic("Grouped", 1, { threadGroup: "g" });
    const above = all.epic("Above", 1, { threadGroup: "h" });
    const declared = all.ongoing("Declared", 1);
    all.ongoing("Standing group", 1, { threadGroup: "s" });
    all.ongoing("Typed", 1, { rules: rules({ "work-types": ["updates"] }) });
    all.ongoing("Placed", 1, { rules: rules({ projects: [{ workspace: "box", project: "shop" }] }) });
    all.ongoing("Ana", 1, { rules: rules({ operator: "ana" }) });
    all.thread("parent", { group: "h" });
    all.thread("one", { parent: "parent", group: "g" });
    all.say("one", "work-type", "updates");
    all.say("one", "operator", "ana");
    declareOwner(all.store, { workspace: "box", thread: "one" }, declared, MONDAY);
    attribute(all.store, [{ workspace: "box", thread: "one" }], pinned.id, "cs_1", MONDAY);

    assert.equal(all.of("one"), "Pinned, operator");
    attribute(all.store, [{ workspace: "box", thread: "one" }], null, "cs_2", MONDAY);
    assert.equal(all.of("one"), "Grouped, epic-thread-group");
    all.thread("one", { parent: "parent", group: "s" });
    assert.equal(all.of("one"), "Above, ancestor");
    all.change((edit) => edit.close(above));
    assert.equal(all.of("one"), "Declared, declared");
    label(all.store, { workspace: "box", thread: "one" }, { epic: null }, BY, MONDAY);
    assert.equal(all.of("one"), "Standing group, thread-group");
    all.thread("one", { parent: "parent" });
    assert.equal(all.of("one"), "Typed, work-type");
    label(all.store, { workspace: "box", thread: "one" }, { workType: null }, BY, MONDAY);
    assert.equal(all.of("one"), "Placed, place");
    all.thread("one", { parent: "parent", project: "elsewhere" });
    assert.equal(all.of("one"), "Ana, person");
    label(all.store, { workspace: "box", thread: "one" }, { operator: null }, BY, MONDAY);
    assert.equal(all.of("one"), "Unassigned, unassigned");
  });

  test("every delegate stays with the closest thread above it that an operator set or that counts for an epic", () => {
    const all = withTypes("updates");
    const checkout = all.epic("Checkout", 10);
    all.epic("Placed epic", 10, { rules: rules({ workspaces: ["lab"] }) });
    all.ongoing("Updates", 10, { rules: rules({ "work-types": ["updates"] }) });
    all.thread("lead");
    all.thread("child", { parent: "lead" });
    all.thread("grandchild", { parent: "child", group: "none" });
    all.say("grandchild", "work-type", "updates");
    assert.equal(all.of("grandchild"), "Updates, work-type");
    label(all.store, { workspace: "box", thread: "lead" }, { epic: checkout }, BY, MONDAY);
    assert.deepEqual(["lead", "child", "grandchild"].map((one) => all.of(one)), ["Checkout, declared", "Checkout, ancestor", "Checkout, ancestor"]);
    attribute(all.store, [{ workspace: "box", thread: "child" }], "bdg_unassigned", "cs_1", MONDAY);
    assert.deepEqual(["lead", "child", "grandchild"].map((one) => all.of(one)), ["Checkout, declared", "Unassigned, operator", "Unassigned, ancestor"], "also when it was set to none");
    // An epic that covers a place, as the update from 0.2 leaves one, is an epic for those below too.
    all.thread("there", { workspace: "lab" });
    all.thread("below", { workspace: "lab", parent: "there" });
    all.say("below", "work-type", "updates", "lab");
    assert.equal(all.of("below", { workspace: "lab" }), "Placed epic, ancestor");
  });

  test("a delegate that declares nothing follows an ongoing budget that one above it declares, and its own epic comes first", () => {
    const all = withTypes("updates");
    const storefront = all.ongoing("Storefront", 10);
    const checkout = all.epic("Checkout", 10);
    all.ongoing("Updates", 10, { rules: rules({ "work-types": ["updates"] }) });
    for (const [id, parent] of [["lead", null], ["child", "lead"], ["grandchild", "child"]] as const) all.thread(id, { parent });
    all.say("lead", "work-type", "updates");
    assert.equal(all.of("grandchild"), "Updates, work-type", "a type goes on to those below too");
    declareOwner(all.store, { workspace: "box", thread: "lead" }, storefront, MONDAY);
    assert.equal(all.of("grandchild"), "Storefront, declared");
    declareOwner(all.store, { workspace: "box", thread: "child" }, "unassigned", MONDAY);
    assert.deepEqual([all.of("child"), all.of("grandchild")], ["Unassigned, declared", "Unassigned, declared"]);
    label(all.store, { workspace: "box", thread: "grandchild" }, { epic: checkout }, BY, MONDAY);
    assert.equal(all.of("grandchild"), "Checkout, declared");
    all.change((edit) => edit.close(checkout));
    assert.equal(all.of("grandchild"), "Updates, work-type", "it declared something itself, so what those above declare is not asked");
  });

  test("the sub-slice that fits best is a repository's, then a project's, then a workspace's, then the first by priority, then the oldest", () => {
    const all = withTypes("updates");
    const updates = all.ongoing("Updates", 20, { rules: rules({ "work-types": ["updates"] }) });
    const slice = (name: string, places: Partial<typeof NO_RULES>, priority = 0): void => void all.change((edit) => edit.upsertSubSlice({ parent: updates, name, share: 10, priority, rules: { repos: [], projects: [], workspaces: [], ...places } }));
    all.thread("one");
    all.say("one", "work-type", "updates");
    assert.equal(all.of("one"), "Updates, work-type");
    slice("Later", { workspaces: ["box"] }, 1);
    assert.equal(all.of("one"), "Updates > Later, work-type");
    all.now += 1;
    slice("First", { workspaces: ["box"] });
    all.now += 1;
    slice("Younger", { workspaces: ["box"] });
    assert.equal(all.of("one"), "Updates > First, work-type");
    slice("Shop", { projects: [{ workspace: "box", project: "shop" }] }, 9);
    assert.equal(all.of("one"), "Updates > Shop, work-type");
    followPlaces(all.store, [{ workspace: "box", id: "shop", name: "Shop", remote: "https://github.com/Example/Shop" }], MONDAY);
    slice("Repository", { repos: ["example/shop"] }, 9);
    assert.equal(all.of("one"), "Updates > Repository, work-type");
    all.thread("lab", { workspace: "lab" });
    all.say("lab", "work-type", "updates", "lab");
    assert.equal(all.of("lab", { workspace: "lab" }), "Updates, work-type", "what fits none counts in the budget alone");
  });

  test("a repository comes before a project and that before a workspace, and a person is asked last and for nothing that was scheduled", () => {
    const all = withTypes();
    all.ongoing("Ana", 10, { rules: rules({ operator: "ana" }) });
    for (const [id, parent] of [["one", null], ["below", "one"]] as const) all.thread(id, { parent });
    all.say("one", "operator", "ana");
    assert.deepEqual([all.of("one"), all.of("below")], ["Ana, person", "Ana, person"]);
    all.store.saveScheduled("box", "one", true);
    assert.deepEqual([all.of("one"), all.of("below")], ["Unassigned, unassigned", "Unassigned, unassigned"]);
    all.ongoing("Box", 10, { rules: rules({ workspaces: ["box"] }) });
    assert.deepEqual([all.of("one"), all.of(null)], ["Box, place", "Box, place"]);
    all.ongoing("Shop", 10, { rules: rules({ projects: [{ workspace: "box", project: "shop" }] }) });
    assert.equal(all.of("one"), "Shop, place");
    all.ongoing("Repository", 10, { rules: rules({ repos: ["Example/Shop"] }) });
    followPlaces(all.store, [{ workspace: "box", id: "shop", name: "Shop", remote: "git@github.com:example/shop.git" }], MONDAY);
    assert.equal(all.of("one"), "Repository, place");
  });

  test("threads that started each other count the same whichever is asked first", () => {
    const all = withTypes();
    const [one, two] = [all.epic("One", 10, { threadGroup: "g" }), all.ongoing("Two", 10)];
    all.thread("a", { parent: "b" });
    all.thread("b", { parent: "a", group: "g" });
    declareOwner(all.store, { workspace: "box", thread: "a" }, two, MONDAY);
    const both = (first: string, second: string): string[] => {
      const counts = attributions(all.store);
      counts.of("box", first);
      return [counts.of("box", second).budget.id, counts.of("box", first).budget.id];
    };
    assert.deepEqual(both("a", "b"), [one, one]);
    assert.deepEqual(both("b", "a"), [one, one]);
  });
});

suite("what was used before a change", () => {
  test("a change of what is known of a thread reaches back, and the end of a budget does not", () => {
    const all = withTypes();
    const checkout = all.epic("Checkout", 10, { threadGroup: "g" });
    const docs = all.ongoing("Docs", 10, { rules: rules({ workspaces: ["box"] }) });
    all.thread("one", { group: "g" });
    const closed = MONDAY + HOUR;
    all.now = closed;
    all.change((edit) => edit.close(checkout));
    assert.deepEqual([all.of("one", { at: closed - INTERVAL }), all.of("one", { at: closed }), all.of("one")], ["Checkout, epic-thread-group", "Docs, place", "Docs, place"]);
    // Another epic gets the group. It does not take what the first one used.
    all.now += HOUR;
    const second = all.epic("Checkout again", 10, { threadGroup: "g" });
    assert.deepEqual([all.of("one", { at: MONDAY }), all.of("one", { at: closed }), all.of("one")], ["Checkout, epic-thread-group", "Checkout again, epic-thread-group", "Checkout again, epic-thread-group"]);
    attribute(all.store, [{ workspace: "box", thread: "one" }], docs, "cs_1", all.now);
    assert.equal(all.of("one", { at: MONDAY }), "Docs, operator");
    const budgetOf = budgetsOfUse(all.store);
    const use = { interval: MONDAY, workspace: "box", session: "one", provider: "claude", model: null };
    assert.deepEqual([budgetOf(use), budgetOf({ ...use, session: "unknown" }), budgetOf({ ...use, workspace: null }), budgetOf({ ...use, workspace: null, session: null })], [docs, docs, docs, "bdg_unassigned"]);
    assert.notEqual(second, checkout);
  });

  test("what named a budget that was merged leads to the one that it became a part of", () => {
    const all = withTypes("updates");
    const [from, into] = [all.epic("From", 10, { threadGroup: "g" }), all.epic("Into", 10, { threadGroup: "h" })];
    for (const id of ["pinned", "declares"]) all.thread(id);
    all.thread("grouped", { group: "g" });
    attribute(all.store, [{ workspace: "box", thread: "pinned" }], from, "cs_1", MONDAY);
    label(all.store, { workspace: "box", thread: "declares" }, { epic: from }, BY, MONDAY);
    all.change((edit) => edit.merge(from, into));
    assert.deepEqual(["pinned", "declares", "grouped"].map((one) => all.of(one)), ["Into, operator", "Into, declared", "Into, epic-thread-group"]);
    assert.deepEqual(label(all.store, { workspace: "box", thread: "grouped" }, { epic: from }, BY, MONDAY), []);
  });
});

suite("what is said of a thread", () => {
  test("an agent declares an active epic alone, and never gets past an operator", () => {
    const all = withTypes();
    const [checkout, docs] = [all.epic("Checkout", 10), all.ongoing("Docs", 10)];
    all.thread("one");
    const say = (epic: string | null): string[] => label(all.store, { workspace: "box", thread: "one" }, { epic }, BY, MONDAY).map(({ kind }) => kind);
    const code = (expected: string) => (error: unknown): boolean => error instanceof CannotApply && error.code === expected;
    assert.throws(() => say(docs), code("not-an-epic"));
    assert.throws(() => say("bdg_unassigned"), code("not-an-epic"));
    assert.throws(() => say("bdg_01KE3V8Q4N7X2M5R9T0C6B1DFG"), code("unknown-budget"));
    attribute(all.store, [{ workspace: "box", thread: "one" }], docs, "cs_1", MONDAY);
    assert.deepEqual(say(checkout), ["operator-decides"]);
    assert.equal(all.of("one"), "Docs, operator");
    assert.deepEqual(say(null), ["operator-decides"]);
    assert.equal(all.of("one"), "Docs, operator");
    all.change((edit) => edit.close(checkout));
    assert.throws(() => say(checkout), code("epic-closed"));
  });

  test("a type that is not on the list counts as none, and whoever named it is told which there are", () => {
    const all = withTypes("updates", "accessibility");
    all.ongoing("Updates", 10, { rules: rules({ "work-types": ["updates"] }) });
    all.thread("one");
    const say = (workType: string): string[] => label(all.store, { workspace: "box", thread: "one" }, { workType }, BY, MONDAY).map(({ text }) => text);
    assert.deepEqual(say("dep-updates"), ['Broam has no work type "dep-updates". It has accessibility and updates.']);
    assert.equal(all.of("one"), "Unassigned, unassigned");
    assert.equal(all.counts.reportedType("box", "one"), null);
    assert.equal(say("review").length, 1, "a step is no type");
    assert.deepEqual([all.of("one"), all.counts.reportedType("box", "one"), all.counts.workType("box", "one").value], ["Unassigned, unassigned", "review", null], "but the report has it");
    assert.deepEqual(say("updates"), []);
    assert.equal(say("building").length, 1);
    assert.deepEqual([all.of("one"), all.counts.reportedType("box", "one")], ["Updates, work-type", "updates"], "and it takes no type away");
  });

  test("what a workflow names can be any active budget, also by its path of 0.2", () => {
    const all = withTypes();
    const docs = all.ongoing("Docs", 10);
    all.run("INSERT INTO budget_alias VALUES ('docs', ?, 1), ('docs/site', ?, 0)", docs, docs);
    all.thread("one");
    const say = (owner: string): string[] => declareOwner(all.store, { workspace: "box", thread: "one" }, owner, MONDAY).map(({ kind }) => kind);
    assert.deepEqual([say("docs/site"), all.of("one")], [[], "Docs, declared"]);
    assert.deepEqual([say("unassigned"), all.of("one")], [[], "Unassigned, declared"]);
    assert.deepEqual([say(docs), all.of("one")], [[], "Docs, declared"]);
    assert.deepEqual(say("gizmo"), ["unknown-path"]);
    assert.throws(() => say("bdg_01KE3V8Q4N7X2M5R9T0C6B1DFG"), { code: "unknown-budget" });
    all.change((edit) => edit.close(docs));
    assert.deepEqual([say("docs"), all.of("one")], [["budget-closed"], "Unassigned, unassigned"]);
  });

  test("the answer says it as the definition has it", () => {
    const all = withTypes("updates");
    const updates = all.ongoing("Updates", 10, { rules: rules({ "work-types": ["updates"] }) });
    const checkout = all.epic("Checkout", 10);
    all.change((edit) => edit.upsertSubSlice({ parent: updates, name: "Box", share: 50, rules: { repos: [], projects: [], workspaces: ["box"] } }));
    all.thread("one");
    all.thread("below", { parent: "one" });
    label(all.store, { workspace: "box", thread: "one" }, { workType: "updates", epic: checkout }, BY, MONDAY);
    const texts = ["one", "below"].map((id) => all.counts.explained("box", id).text);
    assert.deepEqual(texts, ["This thread counts for Checkout, because it declares it", "This thread counts for Checkout, because the thread that started it does"]);
    all.change((edit) => edit.close(checkout));
    const said = all.counts.explained("box", "one");
    assertFitsSchema("Attribution", said);
    assert.deepEqual([said.text, said["sub-slice"]?.name, said["declared-budget"]?.name, said.warnings.map(({ kind }) => kind)], ["This thread counts for Updates, because its type of work is Updates", "Box", "Checkout", ["budget-closed"]]);
    assert.deepEqual(all.counts.explained("box", "below")["work-type"], { value: "updates", from: "ancestor" });
    assert.equal(all.counts.explained("lab", "nobody").text, "This thread counts as work without a budget, because nothing says more");
  });

  test("a thread that is still to come counts by what it will have", () => {
    const all = withTypes("updates");
    all.ongoing("Updates", 10, { rules: rules({ "work-types": ["updates"] }) });
    assert.equal(attributions(all.store, () => ({ ...NO_FACTS, workType: "updates" })).of("box", "new").budget.name, "Updates");
  });
});

test("where a thread is is written down with the repository of its project, and again once it is elsewhere", () => {
  const all = withTypes();
  all.thread("one", { group: "g" });
  const read = (): unknown => all.sql("SELECT repo, project, thread_group, declared_budget, updated_at FROM thread_meta")[0];
  followPlaces(all.store, [{ workspace: "box", id: "shop", name: "Shop", folder: "/work/Web Shop" }], MONDAY);
  const before = { repo: "web-shop", project: "shop", thread_group: "g", declared_budget: null, updated_at: MONDAY };
  assert.deepEqual(read(), before);
  followPlaces(all.store, [], MONDAY + 1);
  assert.deepEqual(read(), before, "nothing that is the same is written again, and a project that is not named keeps what was found");
  all.thread("one", { project: "docs" });
  followPlaces(all.store, [], MONDAY + 2);
  assert.deepEqual(read(), { ...before, repo: null, project: "docs", thread_group: null, updated_at: MONDAY + 2 });
});
