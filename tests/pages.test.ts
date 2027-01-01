import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { NewBudget } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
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
