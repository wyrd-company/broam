import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { suite, test } from "node:test";

import type { AdmittedStart, BudgetList, Division, Label, NewBudget, OldLimit, StartAnswer, StartRequest, TurnAnswer, WaitingStart } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const CLAUDE = "claude/7d";
const CODEX = "codex/7d";
const MODELS = [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }];
const UPDATES = { kind: "work-type", "work-type": "dependency-updates" } as const;

/** A workspace whose projects each have a budget, at the beginning of its week. */
const withProjects = (work: (broam: Serving) => Promise<void>, prepare: (broam: Serving) => void = () => undefined) => async (): Promise<void> => {
  const broam = await Serving.start(false, (one) => {
    for (const project of ["shop", "docs", "tools"]) one.box.projects.set(project, project);
    prepare(one);
  });
  try {
    await broam.work(MONDAY + HOUR, {});
    for (const [name, project, share] of [["Storefront", "shop", 30], ["Docs", "docs", 20]] as const) await broam.change("budget.add", { budget: { name, product: null, share, covers: [{ kind: "project", workspace: broam.box.id, project }] } });
    await work(broam);
  } finally {
    await broam.stop();
  }
};
const division = async (broam: Serving): Promise<Division> => (await broam.person("budgets", {})).division;
/** What each budget used of Claude's week beside its epics. */
const used = async (broam: Serving): Promise<Record<string, number>> => Object.fromEntries((await division(broam)).budgets.map(({ id, pools }) => [id, pools.find(({ pool }) => pool === CLAUDE)!.own.used]));
const near = (actual: number | undefined, expected: number, by = 0.3): void => assert.ok(Math.abs(actual! - expected) <= by, `${actual} is not about ${expected}`);
const ask = (broam: Serving, id: string, rest: Partial<StartRequest>): Promise<StartAnswer> => broam.automation("POST", "/v1/starts", { "request-id": id, "work-type": "dependency-updates", models: MODELS, ...rest });
const updates = (rest: Partial<NewBudget> = {}): NewBudget => ({ name: "Dependency updates", product: null, share: 10, covers: [UPDATES], ...rest });
/** Has the run of a start begin in a project, and waits until its thread has what the start gave it. */
async function begin(broam: Serving, start: AdmittedStart, project: string, rest: object = {}): Promise<TurnAnswer> {
  const [thread, model, at] = [start["thread-id"], { instance: "claudeAgent", model: "claude-opus-5-6" }, broam.clock.now * 1000];
  broam.box.setThread({ id: thread, project, model, runs: [{ id: `run-${start.start}`, status: "running", askedAt: at, startedAt: at, endedAt: null, model, conversation: thread, message: start["message-id"] }], conversations: [{ driver: "claudeAgent", id: thread }], ...rest });
  const answer = await broam.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: thread, thread, model: "claude-opus-5-6", "waits-for": 2000 });
  await until(async () => (await broam.person("thread", { thread: { workspace: broam.box.id, thread } })).label["work-type"].from === "thread");
  return answer;
}

suite("budgets by type of work", () => {
  test("a night of dependency updates counts in their budget, which closes at its share while others would lend, and an epic pays for its own", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates({ "never-borrows": true }) });
    await broam.change("budget.add", { budget: { name: "Checkout", product: "storefront", share: 10, covers: [] } });
    const starts: AdmittedStart[] = [];
    for (const project of ["shop", "docs", "tools"]) {
      const start = (await ask(broam, project, { project, workflow: "dependency-updates" })) as AdmittedStart;
      assert.deepEqual([start.status, start.owner, start.budget], ["admitted", "dependency-updates", { id: "dependency-updates", name: "Dependency updates" }]);
      assert.equal((await begin(broam, start, project)).action, "begin");
      starts.push(start);
    }
    // The epic's orchestrator has a delegate do one of its tasks, which is an update.
    await broam.thread("orchestrator");
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront/checkout" }, { thread: "orchestrator" });
    const delegate = await ask(broam, "of-the-epic", { delegated: true, "for-thread": "orchestrator" });
    assert.deepEqual([delegate.owner, delegate.budget.id], ["storefront/checkout", "storefront/checkout"]);
    await broam.thread("delegate", { parent: "orchestrator", project: "shop" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "dependency-updates" }, { thread: "delegate" });

    await broam.work(MONDAY + 2 * DAY, { ...Object.fromEntries(starts.map((start) => [start["thread-id"], 3.4 / 47])), delegate: 2 / 47 });
    const now = await used(broam);
    near(now["dependency-updates"], 10.2);
    near(now["storefront/checkout"], 2);
    assert.deepEqual([now["storefront"], now["docs"], now["unassigned"]], [0, 0, 0]);

    const waits = (await ask(broam, "the-next", { project: "tools" })) as WaitingStart;
    assert.deepEqual([waits.status, waits.reasons.map(({ text }) => text), waits.reopens], ["waiting", ["Dependency updates has used its 10% rolling share"], { at: "2027-03-08T10:55:01Z", about: true }]);
    const own = (await division(broam)).budgets.find(({ id }) => id === "dependency-updates")!;
    assert.deepEqual([own["never-borrows"], own.pools[0]!.own.loan!["open-now"], own.pools[0]!.own.loan!["by-the-reset"]], [true, 0, 0]);
    assert.equal((await ask(broam, "other-work", { project: "tools", "work-type": "building" })).status, "admitted", "work of another type goes on");

    // The others lend it once it may borrow, and at the reset it opens by itself.
    await broam.change("lending.save", { budget: "dependency-updates", "never-borrows": false });
    assert.equal((await broam.automation<StartAnswer>("GET", "/v1/starts/{start}", undefined, { start: waits.start })).status, "admitted");
  }));

  test("a person sees to which budget another type of work moves a thread before saving, and can have the type say it again", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    await broam.thread("one");
    const thread = { workspace: broam.box.id, thread: "one" };
    const view = async (): Promise<unknown[]> => {
      const { label, budget } = await broam.person("thread", { thread });
      return [budget.id, label.owner.from, label["work-type"].value];
    };
    const preview = async (parts: object): Promise<unknown[]> => {
      const { label, budget } = await broam.person("label.preview", { thread, ...parts });
      return [budget.id, label.owner.from, label["work-type"].value];
    };
    assert.deepEqual(await preview({}), ["storefront", "project", null], "what it is for now");
    assert.deepEqual(await preview({ "work-type": "dependency-updates" }), ["dependency-updates", "work-type", "dependency-updates"]);
    assert.deepEqual(await view(), ["storefront", "project", null], "nothing was kept");

    // What a person gives the thread itself comes before its type, None too.
    await broam.change("thread.label", { thread, owner: "unassigned", "work-type": "dependency-updates", "whole-period": false });
    assert.deepEqual(await view(), ["unassigned", "thread", "dependency-updates"]);
    assert.deepEqual(await preview({ "work-type": "review" }), ["unassigned", "thread", "review"]);
    for (const type of ["dependency-updates", "building"]) {
      const parts = { owner: null, "work-type": type };
      const said = await preview(parts);
      assert.deepEqual(said, type === "building" ? ["storefront", "project", type] : [type, "work-type", type]);
      await broam.change("thread.label", { thread, ...parts, "whole-period": false });
      assert.deepEqual(await view(), said, "a save does what the preview says");
      await broam.change("thread.label", { thread, owner: "unassigned", "work-type": "dependency-updates", "whole-period": false });
    }
    assert.equal((await broam.asked("label.preview", { thread: { ...thread, workspace: "2f9d1c52-0b1f-4a37-9f1d-8b7a6c5d4e3f" } })).refused?.code, "not-found");
  }));

  test("the first thing that says something pays: the thread, the one that started it, its type of work, its place, and then nobody", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates({ covers: [UPDATES, { kind: "work-type", "work-type": "review" }] }) });
    await broam.thread("in-shop");
    await broam.thread("in-tools", { project: "tools" });
    await broam.thread("started", { parent: "in-shop", project: "docs" });
    const of = async (id: string, rest: Partial<StartRequest>): Promise<unknown[]> => {
      const { owner, budget } = await ask(broam, id, rest);
      return [owner, budget.id];
    };
    const type = ["dependency-updates", "dependency-updates"];
    assert.deepEqual(await of("type", { project: "shop" }), type, "before the project");
    assert.deepEqual(await of("named", { owner: "storefront", project: "docs" }), ["storefront", "storefront"]);
    assert.deepEqual(await of("epic", { owner: "storefront/search", project: "docs" }), ["storefront/search", "storefront"], "an epic without a budget is its product's");
    assert.deepEqual(await of("no-budget", { owner: "billing", project: "shop" }), ["billing", "dependency-updates"], "nobody gave the owner a budget");
    assert.deepEqual(await of("nobody", { owner: "unassigned", project: "shop" }), ["unassigned", "unassigned"]);
    assert.deepEqual(await of("place", { project: "shop", "work-type": "building" }), ["storefront", "storefront"]);
    assert.deepEqual(await of("nothing", { project: "tools", "work-type": "building" }), ["unassigned", "unassigned"]);
    assert.deepEqual(await of("thread", { thread: "in-shop" }), type, "what covers its project is not its own");
    assert.deepEqual(await of("started", { thread: "started" }), ["storefront", "storefront"], "what the one that started it is for comes first");
    assert.deepEqual(await of("delegate", { delegated: true, "for-thread": "in-shop" }), ["storefront", "storefront"]);
    assert.deepEqual(await of("delegate-of-nobody", { delegated: true, "for-thread": "in-tools" }), type);
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "docs" }, { thread: "in-shop" });
    assert.deepEqual(await of("labelled", { thread: "in-shop" }), ["docs", "docs"]);
    assert.deepEqual(await of("labelled-delegate", { delegated: true, "for-thread": "in-shop" }), ["docs", "docs"]);

    // The thread of a start gets its type, and no owner of its own.
    const start = (await ask(broam, "type", { project: "shop" })) as AdmittedStart;
    await begin(broam, start, "shop");
    const view = await broam.person("thread", { thread: { workspace: broam.box.id, thread: start["thread-id"] } });
    assert.deepEqual([view.label.owner, view.budget], [{ value: "dependency-updates", from: "work-type" }, { id: "dependency-updates", name: "Dependency updates" }]);
    // And so has one whose owner somebody named and that has no budget.
    const named = (await ask(broam, "no-budget", { owner: "billing", project: "shop" })) as AdmittedStart;
    await begin(broam, named, "shop");
    const other = await broam.person("thread", { thread: { workspace: broam.box.id, thread: named["thread-id"] } });
    assert.deepEqual([other.label.owner, other.budget.id], [{ value: "billing", from: "thread" }, "dependency-updates"]);
    const list = await broam.automation<BudgetList>("GET", "/v1/budgets", undefined, {}, 200, broam.token, `?thread=${named["thread-id"]}`);
    assert.deepEqual([list.thread!.label.owner.value, list.thread!.budget.id], ["billing", "dependency-updates"]);
  }));

  test("a delegate of another type stays with the budget of the one that started it, also beside a budget for its own", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    await broam.change("budget.add", { budget: { name: "Reviews", product: null, share: 5, covers: [{ kind: "work-type", "work-type": "review" }] } });
    await broam.thread("bump");
    await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "dependency-updates" }, { thread: "bump" });
    const review = { "work-type": "review", project: "shop" };
    assert.equal((await ask(broam, "delegate", { ...review, delegated: true, "for-thread": "bump" })).budget.id, "dependency-updates");
    assert.equal((await ask(broam, "alone", review)).budget.id, "reviews");
    await broam.thread("reviewer", { parent: "bump" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "review" }, { thread: "reviewer" });
    const { label, budget } = await broam.person("thread", { thread: { workspace: broam.box.id, thread: "reviewer" } });
    assert.deepEqual([label.owner, label["work-type"].value, budget.id], [{ value: "dependency-updates", from: "parent-thread" }, "review", "dependency-updates"]);
  }));

  for (const [what, owner] of [["a budget that is removed", "billing"], ["an epic that is finished", "billing/invoices"]] as const) test(`${what} leaves its share, its use and its loan together in Unassigned, beside a budget for the type of its threads`, withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    await broam.change("budget.add", { budget: { name: "Tools", product: null, share: 20, covers: [] } });
    // Nothing is left for Unassigned.
    await broam.change("budget.add", { budget: { name: "Invoices", owner, product: null, share: 10, covers: [] } });
    await broam.thread("bill", { project: "tools" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "dependency-updates" }, { thread: "bill" });
    await broam.work(MONDAY + 3 * DAY, { bill: 12 / 71 });
    const own = async (id: string) => (await division(broam)).budgets.find((one) => one.id === id)!.pools[0]!.own;
    const before = await own(owner);
    near(before.used, 12);
    near(before.loan!.borrowed, 2);
    assert.ok(before.loan!.from.length > 1);
    if (owner.includes("/")) await broam.change("epic.finish", { epic: owner });
    else await broam.change("budget.remove", { budget: owner });
    const after = await own("unassigned");
    assert.deepEqual([after.share, after.used, after.loan!.borrowed, after.loan!.from], [10, before.used, before.loan!.borrowed, before.loan!.from]);
    assert.equal((await own("dependency-updates")).used, 0);
    await broam.work(MONDAY + 3 * DAY + HOUR, { bill: 1 });
    near((await own("dependency-updates")).used, 1);
    near((await own("unassigned")).used, before.used);
  }));

  test("what was charged before a budget went stays in Unassigned, also once the thread's workspace is removed", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 20, covers: [] } });
    await broam.thread("bill", { project: "tools" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "billing", "work-type": "dependency-updates" }, { thread: "bill" });
    await broam.work(MONDAY + DAY, { bill: 3 / 23 });
    await broam.change("budget.remove", { budget: "billing" });
    await broam.work(MONDAY + DAY + 2 * HOUR, { bill: 1 });
    await broam.change("workspace.remove", { workspace: broam.box.id });
    broam.clock.now += INTERVAL;
    broam.read(5, broam.clock.now - MINUTE);
    await broam.broam.look();
    const now = await used(broam);
    near(now["unassigned"], 3);
    near(now["dependency-updates"], 2);
  }));

  test("what a start sets aside is its type's, also while its thread has no label yet, and its first turn is decided so", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates({ "never-borrows": true }) });
    const left = async (budget: string): Promise<number> => (await broam.automation<BudgetList>("GET", "/v1/budgets")).budgets.find(({ id }) => id === budget)!.pools[0]!.left!;
    const [before, shop] = [await left("dependency-updates"), await left("storefront")];
    const typed = (await ask(broam, "typed", { project: "shop" })) as AdmittedStart;
    await ask(broam, "named", { owner: "billing", project: "shop" });
    near(before - (await left("dependency-updates")), 1, 0.05);
    assert.equal(await left("storefront"), shop);
    await broam.restart();
    await broam.broam.look();
    near(before - (await left("dependency-updates")), 1, 0.05);
    // A person lowers the share below what was set aside before the run begins. That never holds its own run, and the next turn is held by the type's budget, not by the project's.
    const share = (to: number): Promise<unknown> => broam.change("shares.save", { changes: [{ target: { kind: "budget", budget: "dependency-updates" }, pool: null, share: to }] });
    await share(0.5);
    assert.equal((await begin(broam, typed, "shop")).action, "begin");
    assert.equal(broam.xolotl.holds.held.includes(sessionDigest("claude-code", typed["thread-id"])), false);
    await share(0);
    const view = await broam.person("thread", { thread: { workspace: broam.box.id, thread: typed["thread-id"] } });
    assert.deepEqual(view.blocked!.reasons.map(({ text }) => text), ["Dependency updates has no rolling share"]);
  }));

  test("a type that comes, changes or is moved counts from its interval on, from the beginning or for the week", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    for (const thread of ["first", "second"]) await broam.thread(thread);
    await broam.work(MONDAY + DAY, { first: 4 / 23, second: 2 / 23 });
    near((await used(broam))["storefront"], 6);
    const label = (thread: string, type: string): Promise<Label> => broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": type }, { thread });
    assert.deepEqual((await label("first", "dependency-updates")).owner, { value: "dependency-updates", from: "work-type" });
    near((await used(broam))["dependency-updates"], 4);
    await label("second", "building");
    await broam.work(MONDAY + DAY + HOUR, { first: 1, second: 1 });
    await label("second", "dependency-updates");
    near((await used(broam))["dependency-updates"], 5);
    await broam.work(MONDAY + DAY + 2 * HOUR, { second: 1 });
    near((await used(broam))["dependency-updates"], 6);
    near((await used(broam))["storefront"], 3);
    await broam.change("thread.label", { thread: { workspace: broam.box.id, thread: "second" }, "whole-period": true });
    near((await used(broam))["dependency-updates"], 9);
    assert.equal((await used(broam))["storefront"], 0);
  }));

  test("a preview says from which budgets a type comes, and what is saved is that, and an undo brings all of it back", withProjects(async (broam) => {
    for (const [thread, project] of [["one", "shop"], ["two", "tools"], ["three", "docs"]] as const) {
      await broam.thread(thread, { project });
      await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": thread === "three" ? "building" : "dependency-updates" }, { thread });
    }
    await broam.work(MONDAY + DAY, { one: 4 / 23, two: 2 / 23, three: 1 / 23 });
    const before = await division(broam);
    const preview = await broam.person("budget.preview", { budget: updates() });
    const [change, ...others] = preview.covers;
    assert.deepEqual([change!.source, others, change!.routes.map(({ from, to }) => [from.id, to.id]), preview["ends-limits"]], [UPDATES, [], [["storefront", "dependency-updates"], ["unassigned", "dependency-updates"]], []]);
    for (const [index, percent] of [4, 2].entries()) near(change!.routes[index]!.used[0]!.used, percent);
    const id = "11111111-2222-4333-8444-555555555555";
    await broam.change("budget.add", { budget: updates() }, id);
    assert.deepEqual(await division(broam), { ...preview.division, revision: preview.division.revision + 1 });
    await broam.change("change.undo", { undo: id });
    assert.deepEqual({ ...(await division(broam)), revision: 0 }, { ...before, revision: 0 });

    // The form can change everything in one step, and a mixture is refused.
    await broam.change("budget.add", { budget: updates() });
    await broam.change("budget.edit", { budget: "dependency-updates", name: "Updates", share: 12, lends: false, "never-borrows": true, covers: [UPDATES, { kind: "work-type", "work-type": "building" }] });
    const edited = (await division(broam)).budgets.find((one) => one.id === "dependency-updates")!;
    assert.deepEqual([edited.name, edited.share, edited.lends, edited["never-borrows"], (await broam.person("budget", { budget: edited.id })).covers.length], ["Updates", 12, false, true, 2]);
    near((await used(broam))["dependency-updates"], 7);
    const mixed = await broam.asked("budget.preview", { budget: "dependency-updates", name: "Updates", covers: [UPDATES, { kind: "workspace", workspace: broam.box.id }] });
    assert.equal(mixed.refused!.code, "cannot-cover");
  }));

  test("the open row, the form and a finished week know a budget for types of work", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates({ "never-borrows": true }) });
    for (const [thread, project] of [["one", "shop"], ["two", "tools"]] as const) {
      await broam.thread(thread, { project });
      await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "dependency-updates" }, { thread });
    }
    await broam.thread("three");
    // Nobody gave its owner a budget.
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "billing" }, { thread: "two" });
    await broam.work(MONDAY + DAY, { one: 4 / 23, two: 2 / 23, three: 1 / 23 });
    const { covers, budget } = await broam.person("budget", { budget: "dependency-updates" });
    assert.deepEqual([budget.name, covers.map(({ source, name, environment }) => [source, name, environment])], ["Dependency updates", [[UPDATES, "Dependency updates", null]]]);
    near(covers[0]!.used[0]!.used, 6);
    const types = (await broam.person("choices", {}))["work-types"];
    assert.deepEqual(types.map((one) => [one["work-type"], one["covered-by"]]), [["building", null], ["dependency-updates", "dependency-updates"], ["orchestration", null], ["review", null]]);

    broam.clock.now = MONDAY + WEEK + INTERVAL;
    broam.reset();
    broam.read(0, broam.clock.now - MINUTE);
    await broam.broam.look();
    const rows = async (): Promise<Record<string, readonly [string, number, number | null]>> => Object.fromEntries((await broam.person("report", { by: "budgets" })).pools[0]!.weeks[0]!.rows.map(({ id, name, used: sum, share }) => [id!, [name, sum, share]]));
    const week = await rows();
    assert.deepEqual([week["dependency-updates"]![0], week["dependency-updates"]![2]], ["Dependency updates", 10]);
    near(week["dependency-updates"]![1], 6);
    near(week["storefront"]![1], 1);
    await broam.change("budget.remove", { budget: "dependency-updates" });
    assert.deepEqual(await rows(), week, "it stays as it was");
  }));

  test("a budget that goes leaves what it was charged in Unassigned with its share, and only later work counts by its type", withProjects(async (broam) => {
    await broam.change("budget.add", { budget: updates() });
    await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 20, covers: [] } });
    await broam.thread("bill", { project: "tools" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "billing", "work-type": "dependency-updates" }, { thread: "bill" });
    await broam.thread("bump");
    await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "dependency-updates" }, { thread: "bump" });
    await broam.work(MONDAY + DAY, { bill: 5 / 23, bump: 3 / 23 });
    const [, removed] = [await broam.change("budget.remove", { budget: "billing" }), "99999999-2222-4333-8444-555555555555"];
    let now = await used(broam);
    near(now["unassigned"], 5);
    near(now["dependency-updates"], 3);
    await broam.work(MONDAY + DAY + 2 * HOUR, { bill: 1 });
    now = await used(broam);
    near(now["unassigned"], 5);
    near(now["dependency-updates"], 5);

    // The same with the budget of the type: its share, its use and what comes later.
    await broam.change("budget.remove", { budget: "dependency-updates" }, removed);
    now = await used(broam);
    near(now["unassigned"], 10);
    assert.equal(now["storefront"], 0);
    await broam.change("change.undo", { undo: removed });
    now = await used(broam);
    near(now["dependency-updates"], 5);
    await broam.change("budget.remove", { budget: "dependency-updates" });
    await broam.work(MONDAY + DAY + 4 * HOUR, { bump: 1, bill: 1 });
    now = await used(broam);
    near(now["unassigned"], 12);
    near(now["storefront"], 2);
    // Another budget for the owner has all of its week.
    await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 20, covers: [] } });
    near((await used(broam))["billing"], 9);
  }));
});

/** What Broam 0.1.3 left behind: a budget for the project `shop` with 50%, and 70% on Codex, and a limit for each of five types of work. Dependency updates are over theirs. */
const as013 = (broam: Serving): void => {
  const folder = broam.dataDir();
  mkdirSync(folder, { recursive: true });
  for (const name of ["broam", "turns"]) {
    const db = new DatabaseSync(join(folder, `${name}.db`));
    db.exec(readFileSync(new URL(`releases/0.1.3-limits/${name}.sql`, import.meta.url), "utf8"));
    if (name === "broam") (broam.box as { id: string }).id = db.prepare("SELECT id FROM workspace").get()!["id"] as string;
    db.close();
  }
  for (const project of ["shop", "docs"]) broam.box.projects.set(project, project);
  for (const [id, project] of [["bumps", "docs"], ["checks", "docs"], ["builds", "shop"], ["steers", "shop"]] as const) broam.box.setThread({ id, project, title: id, ranAt: MONDAY, conversations: [{ driver: "claudeAgent", id }] });
  broam.clock.now = MONDAY + 8 * HOUR;
};
const updated = (work: (broam: Serving) => Promise<void>) => async (): Promise<void> => {
  const broam = await Serving.start(false, as013);
  try {
    await broam.broam.look();
    await work(broam);
  } finally {
    await broam.stop();
  }
};
/** What holds the work of a type on every provider, by what a start of it is told. */
async function heldBy(broam: Serving, type: string): Promise<string[]> {
  const told: string[] = [];
  for (const model of [MODELS[0]!, { "provider-instance": "codex", model: "gpt-6.2-sol" }]) {
    const id = `${type} ${model.model} ${Math.random()}`;
    const answer = await ask(broam, id, { project: "docs", "work-type": type, models: [model] });
    if (answer.status === "waiting") told.push(...answer.reasons.map(({ text }) => text));
    await broam.automation("DELETE", "/v1/starts/{start}", undefined, { start: answer.start }, 204);
  }
  return told;
}

suite("the limits by type of work of an installation that is updated from 0.1.3", () => {
  const DAWDLES = "Dependency updates has used its 10% of Claude's week";
  /** The same of the budget that took the place of the limit, which has one share of all providers. */
  const IS_USED_UP = "Dependency updates has used its 10% rolling share";
  const LIMITS: Record<string, OldLimit> = {
    accessibility: { "work-type": "accessibility", name: "Accessibility", share: 30, exceptions: [] },
    building: { "work-type": "building", name: "Building", share: 60, exceptions: [] },
    "dependency-updates": { "work-type": "dependency-updates", name: "Dependency updates", share: 10, exceptions: [] },
    orchestration: { "work-type": "orchestration", name: "Orchestration", share: 0, exceptions: [] },
    review: { "work-type": "review", name: "Review", share: null, exceptions: [{ pool: CLAUDE, share: 15 }] },
  };
  const limits = async (broam: Serving): Promise<string[]> => (await broam.person("notifications", {})).notifications.filter(({ kind }) => kind === "old-limit").map(({ limit }) => limit!["work-type"]).sort();

  test("each goes on holding what it held, in every budget, and nobody can set one", updated(async (broam) => {
    assert.deepEqual((await division(broam)).budgets.map(({ id, share, "never-borrows": never }) => [id, share, never]), [["storefront", 50, false], ["unassigned", 40, false]], "no share has changed");
    assert.deepEqual(await limits(broam), Object.keys(LIMITS));
    assert.deepEqual(await heldBy(broam, "dependency-updates"), [DAWDLES]);
    assert.deepEqual(await heldBy(broam, "orchestration"), ["Orchestration has no share of Claude's week", "Orchestration has no share of Codex's week"]);
    for (const type of ["review", "building", "accessibility"]) assert.deepEqual(await heldBy(broam, type), [], type);
    // Also in a budget with room, and in the turns of a thread.
    const waits = await ask(broam, "in-shop", { project: "shop" }) as WaitingStart;
    assert.deepEqual([waits.budget.id, waits.reasons.map(({ kind }) => kind)], ["storefront", ["type-cap"]]);
    const thread = { workspace: broam.box.id, thread: "bumps" };
    const { blocked, used: [claude] } = await broam.person("thread", { thread });
    assert.deepEqual([blocked!.reasons.map(({ text }) => text), claude!.cap!.share], [[DAWDLES], 10]);
    await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "bumps", thread: "bumps", model: "claude-opus-5-6", "waits-for": 2000 });
    // The one that held on Claude alone closes there at its 15%.
    const [at, before] = [broam.clock.now, (await division(broam)).pools[0]!.used!];
    broam.xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", "checks"), price: 110 });
    broam.clock.now += INTERVAL;
    broam.read(before + 11, broam.clock.now - MINUTE);
    await broam.broam.look();
    assert.deepEqual(await heldBy(broam, "review"), ["Review has used its 15% of Claude's week"]);

    const { refused } = await broam.asked("shares.save", { "change-id": "11111111-2222-4333-8444-555555555556", revision: (await division(broam)).revision, changes: [{ target: { kind: "type-cap", "work-type": "review" } as never, pool: null, share: 50 }] });
    assert.equal(refused!.code, "invalid-call");
    await broam.restart();
    await broam.broam.look();
    assert.deepEqual(await limits(broam), Object.keys(LIMITS));
    // At the reset of the pool it lets go, and it holds again in the next week.
    broam.clock.now = MONDAY + WEEK + INTERVAL;
    broam.reset();
    broam.read(0, broam.clock.now - MINUTE);
    await broam.broam.look();
    assert.deepEqual(await heldBy(broam, "dependency-updates"), []);
    assert.deepEqual(await limits(broam), Object.keys(LIMITS));
  }));

  test("each is a notification from the update on, until it ends", updated(async (broam) => {
    const told = async (): Promise<unknown[]> => (await broam.person("notifications", {})).notifications.filter(({ kind }) => kind === "old-limit").map(({ text, since, limit }) => [text, since, limit]);
    const since = "2027-03-01T17:00:00Z";
    const all = [
      ["Accessibility is still limited to 30%", since, LIMITS["accessibility"]],
      ["Building is still limited to 60%", since, LIMITS["building"]],
      ["Dependency updates is still limited to 10%", since, LIMITS["dependency-updates"]],
      ["Orchestration is still limited to 0%", since, LIMITS["orchestration"]],
      ["Review is still limited on some providers", since, LIMITS["review"]],
    ];
    assert.deepEqual(await told(), all);
    broam.clock.now += HOUR;
    await broam.restart();
    await broam.broam.look();
    assert.deepEqual(await told(), all, "the time stays that of the update");
    const id = "55555555-2222-4333-8444-555555555555";
    await broam.change("budget.add", { budget: updates({ share: 5 }) }, id);
    await broam.change("limit.end", { "work-type": "review" });
    assert.deepEqual(await told(), [all[0], all[1], all[3]]);
    await broam.change("change.undo", { undo: id });
    assert.deepEqual((await told()).length, 4);
  }));

  test("a person drops each, and an undo brings it back", updated(async (broam) => {
    for (const [index, type] of Object.keys(LIMITS).entries()) {
      const id = `2222222${index}-2222-4333-8444-555555555555`;
      const [before, held] = [await division(broam), await heldBy(broam, type)];
      const answer = await broam.change("limit.end", { "work-type": type }, id);
      assert.equal(answer.division!.revision, before.revision + 1);
      assert.deepEqual(await heldBy(broam, type), [], type);
      assert.ok(!(await limits(broam)).includes(type));
      await broam.change("change.undo", { undo: id });
      assert.deepEqual({ ...(await division(broam)), revision: 0 }, { ...before, revision: 0 });
      assert.deepEqual(await heldBy(broam, type), held, type);
    }
    await broam.change("limit.end", { "work-type": "review" });
    const again = await broam.asked("limit.end", { "change-id": "33333333-2222-4333-8444-555555555555", revision: (await division(broam)).revision, "work-type": "review" });
    assert.equal(again.refused!.code, "not-found");
  }));

  test("a type never has a budget and its old limit together, in whichever order they end and come back", updated(async (broam) => {
    const ids = { end: "66666661-2222-4333-8444-555555555555", add: "66666662-2222-4333-8444-555555555555", remove: "66666663-2222-4333-8444-555555555555" };
    const undo = async (id: string): Promise<string | undefined> => (await broam.asked("change.undo", { "change-id": crypto.randomUUID(), undo: id })).refused?.message;
    const has = async (): Promise<[boolean, boolean]> => [(await limits(broam)).includes("dependency-updates"), (await division(broam)).budgets.some(({ id }) => id === "dependency-updates")];
    const both = "Dependency updates cannot have its old limit beside the budget Dependency updates, which covers it. Undo the newer change first.";
    await broam.change("limit.end", { "work-type": "dependency-updates" }, ids.end);
    await broam.change("budget.add", { budget: updates() }, ids.add);
    assert.deepEqual([await undo(ids.end), await has()], [both, [false, true]]);
    assert.deepEqual([await undo(ids.add), await has()], [undefined, [false, false]], "the change that made the budget is undone first");
    assert.deepEqual([await undo(ids.end), await has()], [undefined, [true, false]]);

    // One change gave the budget and ended the limit, and so does its undo with both.
    await broam.change("budget.add", { budget: updates() }, ids.remove);
    assert.deepEqual(await has(), [false, true]);
    assert.deepEqual([await undo(ids.remove), await has()], [undefined, [true, false]]);
    assert.deepEqual(await heldBy(broam, "dependency-updates"), [DAWDLES]);

    // A budget that was there before comes to cover the type, and one that went cannot come back beside the limit.
    const [end, edit, gone] = ["66666664-2222-4333-8444-555555555555", "66666665-2222-4333-8444-555555555555", "66666666-2222-4333-8444-555555555555"];
    await broam.change("limit.end", { "work-type": "dependency-updates" }, end);
    await broam.change("budget.add", { budget: updates({ covers: [{ kind: "work-type", "work-type": "libraries" }] }) });
    await broam.change("budget.edit", { budget: "dependency-updates", name: "Dependency updates", covers: [UPDATES] }, edit);
    assert.deepEqual([await undo(end), await has()], [both, [false, true]]);
    await broam.change("budget.remove", { budget: "dependency-updates" }, gone);
    assert.deepEqual([await undo(end), await has()], [undefined, [true, false]]);
    assert.deepEqual([await undo(gone), await has()], [both, [true, false]]);
  }));

  test("a budget for the type ends each, as its preview says, and an undo brings the limit back", updated(async (broam) => {
    const free = async (pool: string | null): Promise<number> => {
      const unassigned = (await division(broam)).budgets.find(({ id }) => id === "unassigned")!;
      return pool === null ? unassigned.share : unassigned.pools.find((one) => one.pool === pool)!.share;
    };
    for (const [index, [type, limit]] of Object.entries(LIMITS).entries()) {
      const id = `4444444${index}-2222-4333-8444-555555555555`;
      const before = await division(broam);
      // As the form begins: its shares, lowered to what Unassigned has on each pool.
      const general = Math.min(limit.share ?? Math.max(...limit.exceptions.map(({ share }) => share)), await free(null));
      const exceptions: { pool: string; share: number }[] = [];
      for (const pool of [CLAUDE, CODEX]) {
        const wanted = limit.exceptions.find((one) => one.pool === pool)?.share ?? general;
        if (Math.min(wanted, await free(pool)) !== general) exceptions.push({ pool, share: Math.min(wanted, await free(pool)) });
      }
      const budget: NewBudget = { name: limit.name, product: null, share: general, exceptions, "never-borrows": true, covers: [{ kind: "work-type", "work-type": type }] };
      const preview = await broam.person("budget.preview", { budget });
      assert.deepEqual(preview["ends-limits"], [limit]);
      await broam.change("budget.add", { budget }, id);
      assert.ok(!(await limits(broam)).includes(type), type);
      const own = (await division(broam)).budgets.find((one) => one.id === type)!;
      assert.deepEqual(own.pools.map(({ pool, share }) => [pool, share]), [CLAUDE, CODEX].map((pool) => [pool, exceptions.find((one) => one.pool === pool)?.share ?? general]), type);
      await broam.change("change.undo", { undo: id });
      assert.deepEqual({ ...(await division(broam)), revision: 0 }, { ...before, revision: 0 });
    }
    // What held the work of the type before holds it still.
    await broam.change("budget.add", { budget: updates({ "never-borrows": true }) });
    assert.deepEqual(await heldBy(broam, "dependency-updates"), [IS_USED_UP, IS_USED_UP]);
    assert.deepEqual(await limits(broam), ["accessibility", "building", "orchestration", "review"]);
  }));
});
