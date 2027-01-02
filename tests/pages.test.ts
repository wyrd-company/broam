import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { AdmittedStart, NewBudget, PeopleActions } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store } from "../src/store/store.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import { T3CodeStandIn, type StandInRun } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const [CLAUDE, FABLE] = ["claude/7d", "claude/7d-fable"];

suite("what the Budgets page reads", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());
  const project = (id: string) => ({ kind: "project", workspace: broam.box.id, project: id }) as const;
  const budget = (name: string, share: number, rest: Partial<NewBudget> = {}): NewBudget => ({ name, product: null, share, covers: [], ...rest });

  test("the old page is told to update the plugin", async () => {
    const answer = await fetch(broam.broam.url + "/v1/people", broam.kiroshi.signed("overview"));
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { refused: { code: "page-outdated", message: "Update the Broam plugin in Kiroshi. This page is of an earlier version." } });
  });

  test("a promotion changes one provider’s weekly pools together, including on undo", async () => {
    const windows = ["7d", "7d-fable"].map((name) => ({ name, used: 12, resetsAt: MONDAY + WEEK, length: WEEK }));
    broam.xolotl.reads.push({ at: MONDAY, provider: "claude", windows }, { at: MONDAY, provider: "codex", windows: windows.slice(0, 1) });
    await until(async () => (await broam.broam.look(), (await broam.person("budgets", {})).division.pools.length === 3));
    const promotion = { factor: 2, until: "2027-03-05T16:00:00Z" };
    const current = async () => (await broam.person("budgets", {})).division.pools.map((pool) => pool.promotion);
    const pools = [CLAUDE, FABLE];
    const refused = async (ids: string[]) => (await broam.asked("promotion.save", { "change-id": randomUUID(), pools: ids, promotion })).refused?.code;
    assert.equal(await refused([CLAUDE, "codex/7d"]), "invalid-call");
    assert.equal(await refused([CLAUDE, "claude/unknown"]), "not-found");
    assert.deepEqual(await current(), [null, null, null]);
    await broam.change("promotion.save", { pools, promotion });
    assert.deepEqual(await current(), [promotion, promotion, null]);
    const removal = randomUUID();
    await broam.change("promotion.remove", { pools }, removal);
    assert.deepEqual(await current(), [null, null, null]);
    await broam.change("change.undo", { undo: removal });
    assert.deepEqual(await current(), [promotion, promotion, null]);
  });

  test("one column for each provider, with the limits that are inside another after that one, and one that was never read", async () => {
    await broam.thread("one");
    for (let at = MONDAY; at < MONDAY + DAY; at += HOUR) broam.xolotl.log.push({ at, client: "agents/build-box", provider: "codex", model: "gpt-6.2-sol", session: sessionDigest("codex", "two"), price: 1 });
    broam.xolotl.reads.push({ at: MONDAY, provider: "codex", windows: [] });
    await broam.work(MONDAY + DAY, { one: 0.5 });
    broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }, { name: "7d-fable", used: 20, resetsAt: MONDAY + WEEK, length: WEEK }, { name: "5h", used: 3, resetsAt: broam.clock.now + HOUR, length: 5 * HOUR }], heldResets: [{ expiresAt: broam.clock.now + 3 * DAY, count: 2, refills: ["7d-fable"] }] });
    await broam.broam.look();

    const page = await broam.person("budgets", {});
    assert.deepEqual([page["limits-set"], page.environments, page["events-stopped"], page.ready], [false, 1, { since: null }, []]);
    assert.deepEqual(page.division.pools.map(({ id, inside }) => [id, inside]), [[CLAUDE, null], [FABLE, { pool: CLAUDE, part: 50 }]]);
    assert.deepEqual(page.providers.map(({ resets, models, ...one }) => [one, resets.map(({ name, count }) => [name, count]), models]), [
      [{ id: "claude", name: "Claude", pools: [CLAUDE, FABLE], "unread-since": null, "accounts-left-out": 0 }, [["Fable reset", 2]], []],
      [{ id: "codex", name: "Codex", pools: [], "unread-since": "2027-03-02T09:00:00Z", "accounts-left-out": 0 }, [], [{ model: "gpt-6.2-sol", requests: 24, "draws-on-a-pool": null, "has-a-price": true }]],
    ]);
  });

  test("an open row has what the budget covers and what each of that used, and Unassigned has the projects that are left", async () => {
    await broam.thread("one", { group: { id: "g", name: "Checkout" } });
    await broam.thread("two", { project: "docs" });
    await broam.work(MONDAY + DAY, { one: 0.25, two: 0.5 });
    const week = await broam.person("budget", { budget: "unassigned" });
    assert.deepEqual(week.covers.map(({ source, name, environment, used }) => [source.kind, name, environment, used.map((one) => one.pool)]), [["project", "docs", "build-box", [CLAUDE]], ["project", "shop", "build-box", [CLAUDE]]], "the week so far by project, the largest first");

    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [project("shop"), { kind: "thread-group", "thread-group": "g" }] }) });
    await broam.change("budget.add", { budget: budget("Checkout", 10, { product: "storefront", owner: "storefront/checkout-epic" }) });
    await broam.change("epic.finish", { epic: "storefront/checkout-epic" });
    const [open, left] = [await broam.person("budget", { budget: "storefront" }), await broam.person("budget", { budget: "unassigned" })];
    assert.deepEqual([open.budget, open.covers.map(({ name, environment, used }) => [name, environment, used.length]), open.finished.map(({ name }) => name), open["held-threads"], open["extra-usage"], open.next], [{ id: "storefront", name: "Storefront" }, [["shop", "build-box", 1], ["Checkout", null, 1]], ["Checkout"], [], [], null]);
    assert.deepEqual([left.covers.map(({ name }) => name), left.finished], [["docs"], []]);
    assert.ok("covers" in (await broam.person("budgets", {})).division.budgets[0]! === false, "the page reads that with the row alone");

    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "two" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    assert.deepEqual((await broam.person("budget", { budget: "unassigned" }))["extra-usage"].map(({ id, by }) => [id, by]), [[granted.override.id, "Ana Lee"]]);
    assert.equal((await broam.asked("budget", { budget: "nothing" })).refused!.code, "not-found");
    assert.equal((await broam.asked("budget", { budget: "storefront", after: "nothing" })).refused!.code, "invalid-call");
  });

  test("the forms offer everything that can be covered, and the epics that work goes to without a budget", async () => {
    await broam.thread("one", { group: { id: "g", name: "Checkout" } });
    await broam.thread("two", { project: "docs" });
    for (const [thread, label] of [["one", { owner: "storefront/search-epic", "work-type": "review" }], ["two", { owner: "docs", "work-type": "building" }]] as const) await broam.automation("PUT", "/v1/threads/{thread}/label", label, { thread });
    await broam.work(MONDAY + DAY, { one: 0.25, two: 0.5 });
    await broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Invoices", tasks: 3, work: [{ provider: "claude", "work-type": "building", usd: 10 }] }, { product: "billing", epic: "invoices-epic" }, 204);
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [project("shop")] }) });

    const offered = await broam.person("choices", {});
    assert.deepEqual(offered["work-types"].map(({ "work-type": type, used, "last-week": last }) => [type, used.length, last]), [["building", 1, []], ["dependency-updates", 0, []], ["orchestration", 0, []], ["review", 1, []]]);
    assert.deepEqual(offered.epics.map(({ owner, name, estimate }) => [owner, name, estimate?.tasks ?? null]), [["billing/invoices-epic", "Invoices", 3], ["storefront/search-epic", "search-epic", null]]);
    assert.deepEqual([offered["thread-groups"], offered.environments.map(({ name, projects }) => [name, projects.map((one) => [one.name, one["covered-by"], one.used.length])]), offered.next], [[{ id: "g", name: "Checkout", "covered-by": null }], [["build-box", [["docs", null, 1], ["shop", "storefront", 1]]]], null]);

    // A week later, a work type says what it used in the one that is over.
    broam.reset();
    await broam.work(MONDAY + WEEK + HOUR, { two: 0.1 });
    const [building] = (await broam.person("choices", {}))["work-types"];
    assert.ok(building!["last-week"][0]!.used > 11, JSON.stringify(building));
    assert.equal(building!["last-week"][0]!.pool, CLAUDE);
  });

  test("ready work has the budget that it counts in, and what an estimate still asks for", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const epic = { product: "storefront", epic: "checkout-epic" };
    await broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { tasks: 3, work: [{ provider: "claude", "work-type": "building", usd: 100 }] }, epic, 204);
    await broam.change("budget.add", { budget: budget("Storefront", 40) });
    for (const owner of ["storefront/checkout-epic", "docs"]) await broam.change("ready.add", { item: { kind: "owner", owner } });
    const { ready } = await broam.person("budgets", {});
    assert.deepEqual(ready.map(({ budget: of, needs }) => [of!.name, needs?.map(({ pool, used }) => [pool, Math.round(used)]) ?? null]), [["Storefront", [[CLAUDE, 10]]], ["Unassigned", null]]);
  });
});

test("a closed row counts the threads that are held, and the open one has them", Holding.with(async (broam, desk) => {
  const { serving } = broam;
  await broam.close();
  desk.open("one", "claude-code");
  await desk.over("one", desk.send("one"));
  await broam.isHeld("one");
  const counts = async (): Promise<unknown> => (await serving.person("budgets", {})).division.budgets.map(({ id, held }) => [id, held]);
  assert.deepEqual(await counts(), [["storefront", 1], ["unassigned", 0]]);
  const row = async (budget: string): Promise<unknown> => (await serving.person("budget", { budget }))["held-threads"].map(({ thread, state, budget: of }) => [thread.thread, state, of]);
  assert.deepEqual([await row("storefront"), await row("unassigned")], [[["one", "waiting", "storefront"]], []]);
  // A form that would take the thread out of the budget says so in its preview, as the page then does.
  const preview = await serving.person("budget.preview", { budget: "storefront", name: "Storefront", covers: [] });
  assert.deepEqual(preview.division.budgets.map(({ id, held }) => [id, held]), [["storefront", 0], ["unassigned", 1]]);
  await broam.open();
  await until(async () => JSON.stringify(await counts()) === JSON.stringify([["storefront", 0], ["unassigned", 0]]));
}));

suite("what the other three pages read", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());
  const budget = (name: string, share: number, rest: Partial<NewBudget> = {}): NewBudget => ({ name, product: null, share, covers: [], ...rest });
  const project = (id: string) => ({ kind: "project", workspace: broam.box.id, project: id }) as const;
  const run = (id: string, message: string, rest: Partial<StandInRun> = {}): StandInRun => ({ id, status: "completed", askedAt: MONDAY * 1000, startedAt: MONDAY * 1000, endedAt: (MONDAY + 60) * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: id, message, ...rest });
  const kinds = async (): Promise<string[]> => (await broam.person("notifications", {})).notifications.map(({ kind }) => kind);

  test("a finished week has what each budget, type of work and person had in it, and no later change reaches it", async () => {
    const { clock } = broam;
    const started = await broam.automation<AdmittedStart>("POST", "/v1/starts", { "request-id": "nightly-1", project: "docs", "work-type": "dependency-updates", workflow: "nightly", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }] });
    await broam.thread("one");
    await broam.thread("task", { project: "docs", runs: [run("task", "m-task", { scheduledTaskId: "every-night" })] });
    await broam.thread("child", { project: "docs", parent: "task" });
    const flow = started["thread-id"];
    await broam.thread(flow, { project: "docs", runs: [run(flow, started["message-id"])] });
    await broam.thread("plain", { project: "docs" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { operator: "ana", "work-type": "building" }, { thread: "one" });
    await broam.change("budget.add", { budget: budget("Storefront", 30, { covers: [project("shop")] }) });
    await broam.change("budget.add", { budget: budget("Checkout", 10, { product: "storefront", owner: "storefront/checkout-epic" }) });
    assert.deepEqual((await broam.person("report", { by: "budgets" })).pools, [], "nothing was read yet");

    await broam.work(MONDAY + 2 * DAY, { one: 0.5, task: 0.05, child: 0.05, [flow]: 0.05, plain: 0.05 });
    const first = await broam.person("report", { by: "budgets" });
    assert.deepEqual(first.pools.map(({ pool, weeks, "resets-at": resets }) => [pool.id, weeks, resets]), [[CLAUDE, [], "2027-03-08T09:00:00Z"]]);
    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 });
    await broam.work(MONDAY + 3 * DAY, { one: 0.5, task: 0.05, child: 0.05, [flow]: 0.05, plain: 0.05 });
    // It is another week now, and what was lent, paid and scheduled in the last one is written with it.
    broam.reset();
    clock.now = MONDAY + WEEK;
    await broam.work(MONDAY + WEEK + HOUR, { plain: 1 });

    const weekBy = async (by: "budgets" | "work-types" | "people") => (await broam.person("report", { by })).pools[0]!.weeks;
    const [[week], [types], [people]] = [await weekBy("budgets"), await weekBy("work-types"), await weekBy("people")];
    assert.deepEqual([week!["began-at"], week!["ended-at"], week!.reserve!.share], ["2027-03-01T09:00:00Z", "2027-03-08T09:00:00Z", 10]);
    const [storefront, checkout, unassigned] = week!.rows;
    assert.deepEqual(week!.rows.map(({ id, name, product, share }) => [id, name, product, share]), [["storefront", "Storefront", null, 30], ["storefront/checkout-epic", "Checkout", "storefront", 10], ["unassigned", "Unassigned", null, 60]]);
    assert.ok(Math.abs(storefront!.used - 36) < 1 && storefront!.extra === 5 && Math.abs(storefront!.borrowed! - (storefront!.used - 25)) < 0.11 && storefront!.lent! > 0, JSON.stringify(storefront));
    assert.ok(Math.abs(checkout!.lent! + checkout!.expired! - 10) < 0.11 && unassigned!.lent! > 0 && Math.abs(unassigned!.used + unassigned!.lent! + unassigned!.expired! - 60) < 0.11, JSON.stringify([checkout, unassigned]));
    assert.ok(Math.abs(week!.reserve!.left - 5) < 0.01, "the override took the rest of it");
    assert.deepEqual(types!.rows.map(({ kind, name }) => [kind, name]), [["work-type", "Building"], ["no-work-type", "No type"], ["work-type", "Dependency updates"]].sort((one, other) => Number(one[0] === "no-work-type") - Number(other[0] === "no-work-type")));
    assert.deepEqual(people!.rows.map(({ kind, id, extra }) => [kind, id, extra]), [["operator", "ana", 5], ["scheduled", null, 0], ["nobody", null, 0]]);
    const [, scheduled, nobody] = people!.rows;
    assert.ok(Math.abs(scheduled!.used - 3 * nobody!.used) < 1.5, `a scheduled task, what it started, and a workflow: ${JSON.stringify(people!.rows)}`);

    const before = JSON.stringify([week, types, people]);
    await broam.automation("PUT", "/v1/threads/{thread}/label", { operator: "ben", "work-type": "review", owner: "docs" }, { thread: "one" });
    await broam.change("budget.edit", { budget: "storefront", name: "Shop", covers: [] });
    for (const id of ["storefront/checkout-epic", "storefront"]) await broam.change("budget.remove", { budget: id });
    await broam.change("workspace.remove", { workspace: broam.box.id });
    await broam.restart();
    assert.equal(JSON.stringify([(await weekBy("budgets"))[0], (await weekBy("work-types"))[0], (await weekBy("people"))[0]]), before);
  });

  test("what an epic lent that ended before the week did is in the budget that has its share", async () => {
    await broam.thread("one");
    await broam.change("budget.add", { budget: budget("Storefront", 10, { covers: [project("shop")] }) });
    await broam.change("budget.add", { budget: budget("Site", 80, { owner: "docs/site-epic" }) });
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    await broam.work(MONDAY + 2 * DAY + 12 * HOUR, { one: 0.3 });
    const lent = (await broam.person("budgets", {})).division.budgets.find(({ id }) => id === "docs/site-epic")!.pools[0]!.own.lent;
    assert.ok(lent > 3, `${lent}`);
    await broam.change("epic.finish", { epic: "docs/site-epic" });
    broam.reset();
    broam.clock.now = MONDAY + WEEK;
    await broam.work(MONDAY + WEEK + HOUR, { one: 1 });
    const { rows } = (await broam.person("report", { by: "budgets" })).pools[0]!.weeks[0]!;
    assert.deepEqual(rows.map(({ id, borrowed, lent: gave }) => [id, borrowed, gave]), [["storefront", lent, 0], ["unassigned", 0, lent]]);
    assert.equal(rows[1]!.expired, Math.round((80 - lent) * 10) / 10);
  });

  test("an expected reset moves the plan of its week, and is there from the reading that shows it did not come until a person settles it", async () => {
    const at = (time: number): string => new Date(time * 1000).toISOString().replace(".000", "");
    await broam.thread("one");
    await broam.work(MONDAY + 2 * DAY, { one: 0.25 });
    broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }], heldResets: [{ expiresAt: broam.clock.now + 12 * HOUR, count: 1, refills: ["7d"] }] });
    await broam.broam.look();
    assert.deepEqual(await kinds(), ["reset-due"]);
    const expectedAt = MONDAY + 2 * DAY + HOUR;
    await broam.change("reset.expect", { resets: [{ pool: CLAUDE, at: at(expectedAt) }] });
    const claude = async () => (await broam.person("budgets", {})).division.pools[0]!;
    assert.deepEqual([(await claude())["expected-reset"], (await claude())["plan-until"]], [{ at: at(expectedAt), state: "expected", pool: CLAUDE, by: "Ana Lee" }, at(expectedAt)]);
    assert.deepEqual([await kinds(), (await broam.person("budgets", {})).providers[0]!.resets.map(({ because }) => because)], [[], [null]], "nobody has to claim what the reset gives");

    // Two hours later there is an entry only once a reading still shows the old week.
    broam.clock.now = expectedAt + 2 * HOUR + MINUTE;
    await broam.broam.look();
    assert.deepEqual(await kinds(), ["reset-due"]);
    const read = broam.clock.now + MINUTE;
    broam.xolotl.reads.push({ at: read, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }], heldResets: [] });
    broam.clock.now += 10 * MINUTE;
    await broam.broam.look();
    const missed = async () => (await broam.person("notifications", {})).notifications.filter(({ kind }) => kind === "reset-missed").map(({ id, text, since, pool, "expected-at": was, "resets-at": own }) => [id, text, since, pool!.name, was, own]);
    const entry = [[`reset-missed:${CLAUDE}`, "The Claude reset did not come", at(read), "Claude", at(expectedAt), at(MONDAY + WEEK)]];
    assert.deepEqual([await missed(), (await claude())["expected-reset"]!.state, (await claude())["plan-until"]], [entry, "missed", at(MONDAY + WEEK)]);
    await broam.restart();
    assert.deepEqual(await missed(), entry);
    await broam.change("reset.expect", { resets: [{ pool: CLAUDE, at: at(MONDAY + 4 * DAY) }] });
    assert.deepEqual([await missed(), (await claude())["plan-until"]], [[], at(MONDAY + 4 * DAY)]);

    // One that did not come goes with its week.
    broam.clock.now = MONDAY + 4 * DAY + 3 * HOUR;
    broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 13, resetsAt: MONDAY + WEEK, length: WEEK }], heldResets: [] });
    await broam.broam.look();
    assert.equal((await missed()).length, 1);
    broam.clock.now = MONDAY + WEEK + 1;
    assert.deepEqual(await missed(), []);
  });

  test("an environment that does not answer is first on its page, a notification after a day, and both go once it does", async () => {
    const other = await new T3CodeStandIn("a-box").start();
    try {
      broam.xolotl.keys.set("xol_other", "agents/a-box");
      const { token } = await broam.join(other, "xol_other");
      await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "broam-hook-setup", "waits-for": 2000, trial: true }, {}, 200, token);
      await until(async () => (await broam.broam.look(), (await broam.person("environments", {})).environments.length === 2));
      const names = async () => (await broam.person("environments", {})).environments.map(({ name, "unreachable-since": since }) => [name, since]);
      assert.deepEqual(await names(), [["a-box", null], ["build-box", null]]);

      await broam.box.stop();
      broam.clock.now += HOUR;
      await until(async () => (await broam.broam.look(), (await names())[0]![0] === "build-box"));
      const [[, since]] = (await names()) as [[string, string]];
      assert.deepEqual(await kinds(), []);
      broam.clock.now += DAY;
      await broam.restart();
      assert.deepEqual([await names(), await kinds()], [[["build-box", since], ["a-box", null]], ["environment-away"]], "a restart changes neither");
      await broam.broam.look();
      const list = await broam.person("notifications", {});
      assert.deepEqual(list.notifications.map(({ text, since: from, environment }) => [text, from, environment!.id]), [["build-box can’t be reached", since, broam.box.id]]);
      await broam.change("workspace.remove", { workspace: broam.box.id, revision: list.revision });
      assert.deepEqual([await names(), await kinds()], [[["a-box", null]], []]);

      // It is back, and joining again has reached it. Nothing has looked at it since.
      await broam.box.start();
      await broam.join();
      assert.deepEqual([await names(), await kinds()], [[["a-box", null], ["build-box", null]], []]);
    } finally {
      await other.stop();
    }
  });

  test("a planned epic and a reset that is about to expire are there from when they are so until they are dealt with", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const epic = { product: "storefront", epic: "search-epic" };
    const plan = (tasks: number): Promise<unknown> => broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Search", tasks, work: [{ provider: "claude", "work-type": "building", usd: 100 }] }, epic, 204);
    await plan(3);
    const since = new Date(broam.clock.now * 1000).toISOString().replace(".000", "");
    broam.clock.now += HOUR;
    await plan(4);
    const list = await broam.person("notifications", {});
    assert.deepEqual(list.notifications.map(({ id, since: from, text, epic: of }) => [id, from, text, of!.estimate!.tasks]), [["epic-planned:storefront/search-epic", since, "Search is planned and has no budget", 4]]);

    const held = (expiresAt: number | null): void => void broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }], ...(expiresAt === null ? { heldResets: [] } : { heldResets: [{ expiresAt, count: 2, refills: ["7d"] }] }) });
    held(broam.clock.now + DAY + HOUR);
    await broam.broam.look();
    assert.deepEqual(await kinds(), ["epic-planned"]);
    broam.clock.now += 2 * HOUR;
    assert.deepEqual(await kinds(), ["reset-due", "epic-planned"]);
    broam.xolotl.isSilent = true;
    await broam.broam.look().catch(() => undefined);
    assert.deepEqual(await kinds(), ["reset-due", "epic-planned"], "only a reading ends it");
    broam.xolotl.isSilent = false;
    broam.clock.now += HOUR;
    held(null);
    await broam.broam.look();
    assert.deepEqual(await kinds(), ["epic-planned"]);
    await broam.change("budget.add", { budget: budget("Search", 20, { owner: "storefront/search-epic" }), revision: (await broam.person("notifications", {})).revision });
    assert.deepEqual(await kinds(), []);
  });
});

test("a store that Broam 0.1.3 wrote shows its finished week without what nobody kept, and the week that was open then with everything", async () => {
  const broam = await Serving.start(false, (serving) => {
    mkdirSync(serving.dataDir(), { recursive: true });
    for (const name of ["broam", "turns"]) {
      const db = new DatabaseSync(join(serving.dataDir(), `${name}.db`));
      db.exec(readFileSync(new URL(`releases/0.1.3/${name}.sql`, import.meta.url), "utf8"));
      db.close();
    }
    // The workspace of then is gone, and the one of this test has another key.
    serving.xolotl.keys.set("xol_box", "agents/other-box");
    serving.clock.now = MONDAY + WEEK + 6 * HOUR;
    serving.xolotl.reads.push({ at: serving.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 6, resetsAt: MONDAY + 2 * WEEK, length: WEEK }] });
  });
  try {
    const weeks = async (by: "budgets" | "work-types" | "people") => (await broam.person("report", { by })).pools[0]!.weeks;
    const unknown = { extra: null, share: null, borrowed: null, lent: null, expired: null };
    const [old] = await weeks("budgets");
    assert.deepEqual(old, { "began-at": "2027-03-01T09:00:00Z", "ended-at": "2027-03-08T09:00:00Z", used: 39, expired: 61, elsewhere: 0, "before-measuring": 0, reserve: null, rows: [
      { kind: "budget", id: "storefront", name: "storefront", product: null, used: 30.7, ...unknown },
      { kind: "budget", id: "storefront/checkout-epic", name: "checkout-epic", product: "storefront", used: 14.2, ...unknown },
      { kind: "budget", id: "unassigned", name: "Unassigned", product: null, used: 8.3, ...unknown },
    ] });
    assert.deepEqual((await weeks("people"))[0]!.rows.map(({ kind, id, used, extra }) => [kind, id, used, extra]), [["operator", "ana", 16.6, null], ["nobody", null, 22.4, null]]);
    assert.deepEqual((await weeks("work-types"))[0]!.rows.map(({ name, used }) => [name, used]), [["Building", 16.5], ["Review", 14.2], ["No type", 8.3]]);

    // The week goes on where it was, with its override, and ends.
    const { budgets } = (await broam.person("budgets", {})).division;
    assert.deepEqual(budgets.map(({ id, share }) => [id, share]), [["storefront", 40], ["storefront/checkout-epic", 10], ["unassigned", 50]]);
    broam.xolotl.reads.push({ at: MONDAY + 2 * WEEK - HOUR, provider: "claude", windows: [{ name: "7d", used: 6, resetsAt: MONDAY + 2 * WEEK, length: WEEK }] });
    broam.clock.now = MONDAY + 2 * WEEK + HOUR;
    broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 1, resetsAt: MONDAY + 3 * WEEK, length: WEEK }] });
    await broam.broam.look();
    const [latest, ...rest] = await weeks("budgets");
    assert.deepEqual(rest, [old]);
    const [storefront] = latest!.rows;
    assert.deepEqual([latest!.reserve!.share, storefront!.name, storefront!.share, storefront!.extra! > 1, latest!.rows.at(-1)!.expired! > 30], [10, "Storefront", 40, true, true], JSON.stringify(latest));
  } finally {
    await broam.stop();
  }
});

test("a large installation is read in parts that Kiroshi passes on, which have everything once", async () => {
  const [ENVIRONMENTS, PROJECTS, BUDGETS] = [200, 30, 60];
  const broam = await Serving.start(false, (serving) => {
    const store = new Store(serving.dataDir());
    store.transaction(() => {
      for (let index = 0; index < ENVIRONMENTS; index++) {
        const workspace = randomUUID();
        store.join({ workspace, name: `environment-${index}`, address: `http://environment-${index}.example.com:3773`, clients: [`agents/environment-${index}`], token: workspace, session: "{}" }, MONDAY);
        store.saveProjects(Array.from({ length: PROJECTS }, (_, number) => ({ workspace, id: `${workspace}-project-${number}`, name: `Project ${number} of environment ${index}` })));
      }
    });
    store.close();
  });
  try {
    for (const provider of ["claude", "codex"]) broam.xolotl.reads.push({ at: MONDAY, provider, windows: [{ name: "7d", used: 5, resetsAt: MONDAY + WEEK, length: WEEK }, ...(provider === "claude" ? [{ name: "7d-fable", used: 5, resetsAt: MONDAY + WEEK, length: WEEK }] : [])] });
    broam.box.limits = { readAt: MONDAY, windows: ["gemini-weekly", "3p-weekly"].map((id) => ({ id, minutes: WEEK / MINUTE, used: 5, resetsAt: MONDAY + WEEK })) };
    await until(async () => (await broam.broam.look(), (await broam.person("budgets", {})).division.pools.length === 5));
    for (let index = 0; index < BUDGETS - 1; index++) await broam.change("budget.add", { budget: { name: `Product with a long name ${index}`, product: null, share: 1, covers: [] } });

    const sizes: [string, number][] = [];
    /** Reads every part of an answer, and gives what each of its lists has. */
    const whole = async <Action extends "budget" | "choices" | "environments" | "report">(action: Action, payload: PeopleActions[Action]["payload"]): Promise<Record<string, unknown[]>> => {
      const all: Record<string, unknown[]> = {};
      for (let after: string | undefined; ; ) {
        const part = await broam.person(action, { ...payload, ...(after === undefined ? {} : { after }) } as never);
        sizes.push([action, Buffer.byteLength(JSON.stringify({ result: part }))]);
        for (const [name, value] of Object.entries(part)) if (Array.isArray(value)) (all[name] ??= []).push(...value);
        if (part.next === null) return all;
        after = part.next;
      }
    };
    const unassigned = await whole("budget", { budget: "unassigned" });
    assert.equal(new Set(unassigned["covers"]!.map((one) => JSON.stringify((one as { source: unknown }).source))).size, ENVIRONMENTS * PROJECTS);
    assert.equal(unassigned["covers"]!.length, ENVIRONMENTS * PROJECTS);
    for (const [action, name] of [["choices", "environments"], ["environments", "environments"]] as const) {
      const { [name]: found } = await whole(action, {});
      assert.deepEqual([found!.length, new Set(found!.map((one) => (one as { id: string }).id)).size], [ENVIRONMENTS + 1, ENVIRONMENTS + 1], action);
    }
    await whole("report", { by: "budgets" });
    sizes.push(["budgets", Buffer.byteLength(JSON.stringify(await broam.person("budgets", {})))], ["notifications", Buffer.byteLength(JSON.stringify(await broam.person("notifications", {})))]);
    assert.ok(sizes.filter(([action]) => action === "choices").length > 3, JSON.stringify(sizes));
    for (const [action, size] of sizes) assert.ok(size <= 205 * 1024, `${action} has ${size} bytes`);
  } finally {
    await broam.stop();
  }
});
