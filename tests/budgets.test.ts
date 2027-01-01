import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { Division, GateList, Label, NewBudget, OpenBudget, ShareTarget } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { MONDAY } from "./told.ts";

const CLAUDE = "claude/7d";
const target = (budget: string): ShareTarget => ({ kind: "budget", budget });

suite("dividing the week, as a person and an agent do it", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  const shop = () => ({ kind: "project", workspace: broam.box.id, project: "shop" }) as const;
  const docs = () => ({ kind: "project", workspace: broam.box.id, project: "docs" }) as const;
  const budget = (name: string, share: number, rest: Partial<NewBudget> = {}): NewBudget => ({ name, product: null, share, covers: [], ...rest });
  /** What each budget used of Claude's week beside its epics. */
  const used = ({ budgets }: Division): Record<string, number> => Object.fromEntries(budgets.map(({ id, pools }) => [id, pools[0]!.own.used]));
  const division = async (): Promise<Division> => (await broam.person("budgets", {})).division;
  const covers = async (budget: string): Promise<OpenBudget["covers"]> => (await broam.person("budget", { budget })).covers;
  /** Checks that what the budgets used is all that the provider says, and that they have all of it. */
  const addsUp = ({ budgets, pools: [claude], reserve }: Division): void => {
    const parts = [...budgets.map(({ pools }) => pools[0]!.own.used), claude!.outside ?? 0, claude!["before-measuring"], claude!["not-divided"]];
    assert.equal(Math.round(parts.reduce((sum, part) => sum + part, 0) * 10), Math.round(claude!.used! * 10));
    assert.equal(Math.round(budgets.reduce((sum, { pools }) => sum + pools[0]!.own.share, reserve.pools[0]!.share) * 10), 1000);
  };
  const near = (actual: number | undefined, expected: number): void => assert.ok(Math.abs(actual! - expected) <= 1, `${actual} is not about ${expected}`);

  test("a person gives a project the first budget, and sees before and after what that comes to", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await broam.work(MONDAY + 2 * DAY, { one: 0.5, two: 0.25 });
    const before = await broam.person("overview", {});
    assert.equal(before["limits-set"], false);
    assert.deepEqual([before.division.reserve.share, before.division.budgets.map(({ id, share }) => [id, share])], [10, [["unassigned", 90]]]);
    near(used(before.division)["unassigned"], 36);
    assert.deepEqual((await broam.automation<GateList>("GET", "/v1/gates")).gates.map(({ state }) => state), ["open"]);

    const wanted = budget("Storefront", 20, { covers: [shop()], reserve: 12 });
    const preview = await broam.person("budget.preview", { budget: wanted });
    addsUp(preview.division);
    assert.equal(preview.budget, "storefront");
    near(used(preview.division)["storefront"], 24);
    near(used(preview.division)["unassigned"], 12);
    // It has used 4 points more than its share, and Unassigned is on course to leave 68 - 12 x 3.5 = 26. Of that, 5 points are lent once the root of 5/26 of the week has passed, about 74 hours after it began.
    const [closed, ...others] = preview.closes;
    assert.deepEqual([closed!.target, closed!.pool, closed!.until!.about, others], [target("storefront"), CLAUDE, true, []]);
    near((Date.parse(closed!.until!.at) / 1000 - MONDAY) / HOUR, 73.7);
    assert.deepEqual(preview.changes.map(({ target: of, from, to, left }) => [of.kind, from, to, left!.share]), [["reserve", 10, 12, 68], ["budget", null, 20, 68]]);
    const [offer] = preview.offers;
    assert.ok(offer!.share > 24 && offer!.share <= 68, JSON.stringify(offer));
    assert.deepEqual({ ...(await broam.person("overview", {})), at: "" }, { ...before, at: "" }, "a preview changes nothing");

    const added = await broam.change("budget.add", { budget: wanted });
    const after = await broam.person("budgets", {});
    assert.deepEqual(added, { "undo-until": "2027-03-03T09:10:00Z", budget: "storefront", division: after.division });
    assert.deepEqual(after.division, { ...preview.division, revision: preview.division.revision + 1 }, "a preview says what a save then does");
    assert.deepEqual([after["limits-set"], (await broam.person("choices", {})).environments[0]!.projects.map((project) => project["covered-by"])], [true, [null, "storefront"]]);
    const { gates } = await broam.automation<GateList>("GET", "/v1/gates");
    assert.deepEqual(gates.map(({ budget: of, state, reasons, reopens }) => [of, state, reasons.map(({ text }) => text), reopens?.at]), [["storefront", "closed", ["Storefront has used its 20% of Claude's week"], closed!.until!.at], ["unassigned", "open", [], undefined]]);
    assert.equal((await broam.join())["limits-set"], true);

    // The share that was offered keeps it open.
    const kept = await broam.person("budget.preview", { budget: budget("Other", 5, { covers: [docs()] }) });
    await broam.change("budget.add", { budget: budget("Other", 5, { covers: [docs()], exceptions: [...kept.offers] }) });
    assert.equal((await division()).budgets.find(({ id }) => id === "other")!.pools[0]!.own.state, "open");
    addsUp(await division());
  });

  test("a share is changed, refused with the most or the least that it can be, and sent twice", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.25 });
    await broam.change("budget.add", { budget: budget("Storefront", 50, { covers: [shop()] }) });
    await broam.change("budget.add", { budget: budget("Checkout", 40, { product: "storefront" }) });
    const refusal = async (budgetId: string, share: number, pool: string | null = null): Promise<unknown> => (await broam.asked("shares.save", { "change-id": randomUUID(), revision: (await division()).revision, changes: [{ target: target(budgetId), pool, share }] })).refused;
    assert.deepEqual(await refusal("storefront", 95), { code: "share-too-large", message: "At most 90%: all Unassigned has", limit: { target: target("storefront"), pool: null, share: 90 } });
    assert.deepEqual(await refusal("storefront", 30), { code: "share-too-small", message: "At least 40%: its epics have that", limit: { target: target("storefront"), pool: null, share: 40 } });
    assert.deepEqual(await refusal("storefront/checkout", 51, CLAUDE), { code: "share-too-large", message: "At most 50% on Claude: all Storefront has there", limit: { target: target("storefront/checkout"), pool: CLAUDE, share: 50 } });
    const shown = (await division()).budgets.map(({ id, product, share, least, most, "share-beside-epics": beside, pools: [claude] }) => [id, product, share, least, most, beside, claude!.least, claude!.most]);
    assert.deepEqual(shown, [["storefront", null, 50, 40, 90, 10, 0, 90], ["storefront/checkout", "storefront", 40, 0, 50, 40, 0, 50], ["unassigned", null, 40, null, null, 40, null, null]]);

    const id = randomUUID();
    const changes = [{ target: target("storefront/checkout"), pool: null, share: 45 }];
    const { opens, closes, changes: said } = await broam.person("shares.preview", { changes });
    assert.deepEqual([opens, closes.map(({ target: of }) => of), said], [[], [target("storefront")], [{ target: target("storefront/checkout"), pool: null, from: 40, to: 45, left: { budget: { id: "storefront", name: "Storefront" }, share: 5 } }]]);
    const first = await broam.change("shares.save", { changes }, id);
    await broam.change("shares.save", { changes: [{ target: target("storefront/checkout"), pool: null, share: 35 }] });
    assert.deepEqual(await broam.change("shares.save", { changes }, id), first);
    assert.equal((await division()).budgets[1]!.share, 35, "the change that came again changed nothing");
  });

  test("a type of work is limited in every budget, and that limit is taken away", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await broam.work(MONDAY + DAY, { one: 0.25, two: 0.25 });
    for (const thread of ["one", "two"]) await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { "work-type": "dependency-updates" }, { thread });
    const cap = { kind: "type-cap", "work-type": "dependency-updates" } as const;
    const preview = await broam.person("shares.preview", { changes: [{ target: cap, pool: null, share: 3 }] });
    assert.deepEqual(preview.closes, [{ target: cap, pool: CLAUDE, until: { at: "2027-03-08T09:00:00Z", about: false } }]);
    await broam.change("shares.save", { changes: [{ target: cap, pool: null, share: 3 }] });
    const page = await broam.person("overview", {});
    assert.deepEqual(page.division.caps.map(({ share, pools: [claude] }) => [share, claude!.state]), [[3, "closed"]]);
    near(page["work-types"].find((type) => type["work-type"] === "dependency-updates")!.used[0]!.used, 12);
    assert.equal(page.division.budgets[0]!.pools[0]!.own.state, "open", "a gate says nothing about type caps");
    const away = await broam.person("shares.preview", { changes: [{ target: cap, pool: null, share: null }] });
    assert.deepEqual([away.opens, away.changes[0]!.to, away.division.caps], [[{ target: cap, pool: CLAUDE, until: null }], null, []]);
  });

  test("an agent says what its thread is for, and a person moves the week to it", async () => {
    await broam.thread("one");
    await broam.thread("child", { parent: "one", project: "docs" });
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [shop()] }) });
    await broam.change("budget.add", { budget: budget("Billing", 20) });
    await broam.work(MONDAY + DAY, { one: 0.5, child: 0.25 });
    near(used(await division())["storefront"], 18);

    // A later label counts from its interval on, and the threads that it started follow it.
    const label = await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { owner: "billing", "work-type": "review", operator: "ana" }, { thread: "one" });
    assert.deepEqual(label, { owner: { value: "billing", from: "thread" }, "work-type": { value: "review", from: "thread" }, operator: { value: "ana", from: "thread" } });
    await broam.work(MONDAY + 2 * DAY, { one: 0.5, child: 0.25 });
    const page = await broam.person("overview", {});
    addsUp(page.division);
    near(used(page.division)["storefront"], 18);
    near(used(page.division)["billing"], 18);
    // The work type and the operator came for the first time, so they count for all of it.
    assert.deepEqual([page.operators.map(({ operator }) => operator), page["work-types"].map((type) => type["work-type"])], [["ana"], ["building", "dependency-updates", "orchestration", "review"]]);
    near(page["work-types"].find((type) => type["work-type"] === "review")!.used[0]!.used, 36);

    const thread = { workspace: broam.box.id, thread: "one" };
    assert.deepEqual(await broam.change("thread.label", { thread, "whole-period": true }), { "undo-until": null });
    near(used(await division())["billing"], 30);
    near(used(await division())["storefront"], 6);

    await broam.change("thread.label", { thread, owner: "unassigned", "whole-period": true });
    near(used(await division())["unassigned"], 24);
    addsUp(await division());
    const list = await broam.person("threads", { threads: [thread, { ...thread, thread: "child" }, { ...thread, thread: "draft" }] });
    assert.deepEqual(list.threads.map((one) => [one.thread.thread, one.budget, one["work-type"], one.held]), [["one", "unassigned", "review", false], ["child", "unassigned", "review", false]]);
    assert.deepEqual([list.budgets.map(({ name }) => name), list["work-types"]], [["Storefront", "Billing", "Unassigned"], ["building", "dependency-updates", "orchestration", "review"]]);

    // Taking away what the thread says leaves what its project says.
    await broam.change("thread.label", { thread, owner: null, "whole-period": false });
    assert.deepEqual((await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { operator: "ana" }, { thread: "one" })).owner, { value: "storefront", from: "project" });
  });

  test("undo puts back a budget with everything that followed from it, as if it had never been there", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const before = await broam.person("overview", {});
    const add = randomUUID();
    await broam.change("budget.add", { budget: budget("Storefornt", 30, { covers: [shop()] }) }, add);
    broam.clock.now += 9 * MINUTE;
    await broam.change("change.undo", { undo: add });
    broam.clock.now -= 9 * MINUTE;
    assert.deepEqual(await broam.person("overview", {}), { ...before, division: { ...before.division, revision: before.division.revision + 2 } }, "no limit is set any more either");
    broam.clock.now += 9 * MINUTE;
    // The whole week moves to the budget that the person meant.
    await broam.change("budget.add", { budget: budget("Storefront", 30, { covers: [shop()] }) });
    near(used(await division())["storefront"], 12);
  });

  test("a product's budget and then its epic's, in the middle of the week, each have what they cover since it began, on every provider", async () => {
    await broam.thread("one", { group: { id: "g", name: "Checkout" } });
    await broam.thread("two");
    for (let at = MONDAY; at < MONDAY + 3 * DAY; at += 6 * HOUR) broam.xolotl.reads.push({ at: at + MINUTE, provider: "codex", windows: [{ name: "7d", used: Math.floor((at - MONDAY) / (6 * HOUR)), resetsAt: MONDAY + 5 * DAY, length: WEEK }] });
    for (let at = MONDAY + INTERVAL; at < MONDAY + 3 * DAY; at += HOUR) broam.xolotl.log.push({ at, client: "agents/build-box", provider: "codex", model: "gpt-6.2-sol", session: sessionDigest("claude-code", "one"), price: 1 });
    await broam.work(MONDAY + 3 * DAY, { one: 0.4, two: 0.05 });
    const usedOn = ({ budgets }: Division, index: number): number[] => budgets.map(({ pools }) => Math.round(pools[index]!.own.used));

    await broam.change("budget.add", { budget: budget("Storefront", 50, { covers: [shop()] }) });
    const product = await division();
    assert.ok(usedOn(product, 0)[0]! > 30 && usedOn(product, 1)[0]! > 8, "the product has all of it");
    const epic = budget("Checkout", 40, { product: "storefront", covers: [{ kind: "thread-group", "thread-group": "g" }] });
    const preview = await broam.person("budget.preview", { budget: epic });
    assert.deepEqual(preview.closes, [], "the product has only its own use beside its epic");
    const add = randomUUID();
    await broam.change("budget.add", { budget: epic }, add);
    const both = await division();
    assert.deepEqual(both, { ...preview.division, revision: preview.division.revision + 1 });
    addsUp(both);
    near(usedOn(both, 0)[0], 4);
    near(usedOn(both, 0)[1], 29);
    assert.deepEqual([usedOn(both, 1)[0], usedOn(both, 1)[1]! > 8], [0, true]);

    await broam.change("change.undo", { undo: add });
    assert.deepEqual(await division(), { ...product, revision: product.revision + 2 });
    // A form that covers something else moves the week as well.
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] });
    near(usedOn(await division(), 0)[0], 0);
  });

  test("a budget that was removed comes back with its share and what it covers, and not after something newer changed it", async () => {
    await broam.thread("one", { group: { id: "g", name: "Checkout" } });
    await broam.work(MONDAY + DAY, { one: 0.5 });
    await broam.change("budget.add", { budget: budget("Storefront", 50, { covers: [shop()], exceptions: [{ pool: CLAUDE, share: 40 }] }) });
    await broam.change("budget.add", { budget: budget("Checkout", 30, { product: "storefront", covers: [{ kind: "thread-group", "thread-group": "g" }] }) });
    const before = await division();
    const remove = randomUUID();
    assert.deepEqual((await broam.change("budget.remove", { budget: "storefront" }, remove))["counts-in"], { id: "unassigned", name: "Unassigned" });
    const without = await division();
    addsUp(without);
    assert.deepEqual(without.budgets.map(({ id, product, pools: [claude] }) => [id, product, claude!.share]), [["storefront/checkout", null, 24], ["unassigned", null, 66]]);
    await broam.change("change.undo", { undo: remove });
    assert.deepEqual(await division(), { ...before, revision: before.revision + 2 });

    const share = randomUUID();
    const set = (percent: number): Parameters<typeof broam.change<"shares.save">>[1] => ({ changes: [{ target: target("storefront/checkout"), pool: null, share: percent }] });
    await broam.change("shares.save", set(35), share);
    await broam.change("shares.save", set(20));
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: share })).refused, { code: "cannot-undo", message: "Something newer changed the same." });
  });

  test("what a removed budget was charged goes where its share goes, and only later use to whatever covers its threads next", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + HOUR, { one: 0.01 });
    await broam.change("budget.add", { budget: budget("Tools", 40, { covers: [{ kind: "workspace", workspace: broam.box.id }] }) });
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [shop()] }) });
    await broam.work(MONDAY + 9 * HOUR, { one: 1 });
    assert.deepEqual((await broam.change("budget.remove", { budget: "storefront" }))["counts-in"], { id: "unassigned", name: "Unassigned" });
    near(used(await division())["unassigned"], 8);
    await broam.work(MONDAY + 14 * HOUR, { one: 1 });
    near(used(await division())["unassigned"], 8);
    near(used(await division())["tools"], 5);
  });

  test("an undo is refused when a thread that the budget covers was labelled or moved since, and changes nothing", async () => {
    const site = { kind: "project", workspace: broam.box.id, project: "site" } as const;
    await broam.thread("one", { project: "docs" });
    await broam.thread("two", { project: "site" });
    await broam.work(MONDAY + 2 * HOUR, { two: 0.01 });
    await broam.change("budget.add", { budget: budget("Tools", 40, { covers: [{ kind: "workspace", workspace: broam.box.id }] }) });
    await broam.change("budget.add", { budget: budget("Site", 40, { covers: [site] }) });
    await broam.work(MONDAY + 10 * HOUR, { one: 1 });
    const cover = async (): Promise<string> => {
      const edit = randomUUID();
      await broam.change("budget.edit", { budget: "site", name: "Site", covers: [site, docs()] }, edit);
      return edit;
    };
    const undo = async (id: string): Promise<string | undefined> => (await broam.asked("change.undo", { "change-id": randomUUID(), undo: id })).refused?.message;
    const thread = { workspace: broam.box.id, thread: "one" };
    for (const [what, act] of [
      ["an agent", () => broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "review" }, { thread: "one" })],
      ["a person who moves its week", () => broam.change("thread.label", { thread, "whole-period": true })],
      ["T3 Code", () => broam.thread("one", { project: "site" })],
    ] as const) {
      const edit = await cover();
      // Another thread, and one that is new there, stand in nobody's way.
      await broam.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "building" }, { thread: "two" });
      await broam.thread(randomUUID(), { project: "docs" });
      assert.equal(await undo(edit), undefined, what);
      near(used(await division())["tools"], 8);

      const again = await cover();
      await act();
      const before = await division();
      near(used(before)["site"], 8);
      assert.equal(await undo(again), "A thread that this covers was labelled or moved since.", what);
      assert.deepEqual(await division(), before, what);
      await broam.change("budget.edit", { budget: "site", name: "Site", covers: [site] });
    }
  });

  test("an undo is refused once a week in which the change was made is over, and is offered no longer than that", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + HOUR, { one: 1 });
    broam.clock.now = MONDAY + WEEK - 2 * MINUTE;
    const add = randomUUID();
    assert.equal((await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [shop()] }) }, add))["undo-until"], "2027-03-08T09:00:00Z");
    broam.clock.now += 3 * MINUTE;
    const undo = async (): Promise<unknown> => (await broam.asked("change.undo", { "change-id": randomUUID(), undo: add })).refused;
    const refused = { code: "cannot-undo", message: "A week in which this was changed is over." };
    assert.deepEqual(await undo(), refused);
    // The account of that week goes, and another is measured in its place.
    broam.xolotl.isThere = (account) => account !== "claude-1";
    broam.xolotl.reads.push({ at: broam.clock.now, provider: "claude", account: "claude-2", windows: [{ name: "7d", used: 7, resetsAt: broam.clock.now + 3 * DAY, length: WEEK }] });
    broam.clock.now += 4 * MINUTE;
    await broam.broam.look();
    await broam.restart();
    assert.equal((await division()).pools[0]!.used, 7);
    assert.deepEqual(await undo(), refused);
    assert.equal((await division()).budgets[0]!.id, "storefront");
  });

  test("an undo is refused as soon as a reading shows that the week was reset ahead of its date, and the week keeps what it had", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + 2 * DAY, { one: 1 / 6 });
    await broam.change("budget.add", { budget: budget("Alpha", 40, { covers: [shop()] }) });
    await broam.change("budget.add", { budget: budget("Beta", 40) });
    const edit = randomUUID();
    await broam.change("budget.edit", { budget: "beta", name: "Beta", covers: [shop()] }, edit);
    near(used(await division())["beta"], 8);
    // Two minutes later the provider has begun another week. The interval in which it did is still open.
    broam.clock.now += 2 * MINUTE;
    broam.xolotl.reads.push({ at: broam.clock.now, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: broam.clock.now + WEEK, length: WEEK }] });
    broam.clock.now += 30;
    await broam.broam.look();
    assert.equal((await division()).pools[0]!.used, 0);
    assert.deepEqual(broam.settled(), [], "it is over and not settled");
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: edit })).refused, { code: "cannot-undo", message: "A week in which this was changed is over." });

    broam.clock.now += INTERVAL;
    await broam.broam.look();
    const [week] = broam.settled();
    assert.deepEqual([...new Set(week!.charges.map(({ owner }) => owner))], ["beta"]);
    near(week!.charges.reduce((sum, { percent }) => sum + percent, 0), 8);
  });

  test("a save that changes nothing is somebody's all the same, so the one before it cannot be undone", async () => {
    await broam.work(MONDAY + HOUR, {});
    await broam.change("budget.add", { budget: budget("Storefront", 50) });
    const save = async (of: ShareTarget, pool: string | null, share: number | null): Promise<string> => {
      const id = randomUUID();
      await broam.change("shares.save", { changes: [{ target: of, pool, share }] }, id);
      return id;
    };
    const undo = async (id: string): Promise<string | undefined> => (await broam.asked("change.undo", { "change-id": randomUUID(), undo: id })).refused?.message;
    const review = { kind: "type-cap", "work-type": "review" } as const;
    for (const [of, pool, share] of [[target("storefront"), null, 40], [target("storefront"), CLAUDE, 30], [target("storefront"), CLAUDE, null], [{ kind: "reserve" }, null, 10], [review, null, 20], [review, null, null]] as const) {
      const what = JSON.stringify([of, pool, share]);
      const [one, other] = [await save(of, pool, share), await save(of, pool, share)];
      assert.equal(await undo(one), "Something newer changed the same.", what);
      assert.equal(await undo(other), undefined, what);
      assert.equal(await undo(one), undefined, `${what}: what came after it is undone, so it is the last again`);
      await save(of, pool, share);
    }
    const [one, other] = [randomUUID(), randomUUID()];
    for (const id of [one, other]) await broam.change("budget.edit", { budget: "storefront", name: "Shop", covers: [] }, id);
    assert.equal(await undo(one), "Something newer changed the same.");
    assert.deepEqual([await undo(other), await undo(one)], [undefined, undefined]);
    assert.equal((await division()).budgets[0]!.name, "Storefront");
  });

  test("taking away what nobody set is no limit, and blocks nothing", async () => {
    await broam.work(MONDAY + HOUR, {});
    broam.read(95, broam.clock.now);
    await broam.broam.look();
    const changes = [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: null }, { target: { kind: "reserve" }, pool: CLAUDE, share: null }] as const;
    assert.deepEqual((await broam.person("shares.preview", { changes })).closes, []);
    await broam.change("shares.save", { changes });
    const page = await broam.person("overview", {});
    assert.deepEqual([page["limits-set"], page.division.budgets[0]!.pools[0]!.own.state], [false, "open"]);
    await broam.change("shares.save", { changes: [{ target: { kind: "reserve" }, pool: null, share: 10 }] });
    assert.equal((await division()).budgets[0]!.pools[0]!.own.state, "closed", "the reserve that there was is a limit once a person sets it");
  });

  test("from its reset on a week is over for everything, also before Broam has worked that out", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + HOUR, { one: 0.01 });
    await broam.change("budget.add", { budget: budget("Billing", 20) });
    await broam.change("budget.add", { budget: budget("Storefront", 5, { covers: [shop()] }) });
    for (const id of ["billing", "unassigned"]) await broam.change("lending.save", { budget: id, lends: false });
    broam.clock.now = MONDAY + WEEK - 12 * HOUR;
    await broam.work(MONDAY + WEEK - INTERVAL, { one: 0.5 });
    const gates = async (): Promise<unknown> => (await broam.automation<GateList>("GET", "/v1/gates")).gates.map(({ budget: of, state, reopens }) => [of, state, reopens?.at ?? null]);
    assert.deepEqual(await gates(), [["billing", "open", null], ["storefront", "closed", "2027-03-08T09:00:00Z"], ["unassigned", "open", null]]);

    // A minute after the reset nothing has looked again.
    broam.clock.now = MONDAY + WEEK + MINUTE;
    assert.deepEqual(await gates(), [["billing", "open", null], ["storefront", "open", null], ["unassigned", "open", null]]);
    const page = await broam.person("overview", {});
    assert.deepEqual([page.division.pools[0]!.used, page.division.pools[0]!["resets-at"], page.workspaces[0]!.projects[0]!.used], [0, null, []]);
    assert.deepEqual((await broam.person("shares.preview", { changes: [{ target: target("storefront"), pool: null, share: 1 }] })).closes, []);

    // A week that is moved now is the new one. What was used since the reset is not measured yet, and moves too.
    await broam.change("thread.label", { thread: { workspace: broam.box.id, thread: "one" }, owner: "billing", "whole-period": true });
    assert.deepEqual(used(await division()), { billing: 0, storefront: 0, unassigned: 0 });
    broam.reset();
    broam.clock.now = MONDAY + WEEK;
    await broam.work(MONDAY + WEEK + 2 * HOUR, { one: 2 });
    near(used(await division())["billing"], 4);
    assert.equal(used(await division())["storefront"], 0);
  });

  test("an undo that would give a share twice is refused", async () => {
    await broam.change("budget.add", { budget: budget("Storefront", 60) });
    const lower = randomUUID();
    await broam.change("shares.save", { changes: [{ target: target("storefront"), pool: null, share: 20 }] }, lower);
    await broam.change("budget.add", { budget: budget("Billing", 50) });
    assert.equal((await broam.asked("change.undo", { "change-id": randomUUID(), undo: lower })).refused!.code, "cannot-undo");
    addsUpTo90(await division());
  });
  const addsUpTo90 = ({ budgets }: Division): void => assert.equal(budgets.reduce((sum, one) => sum + one["share-beside-epics"], 0), 90);

  test("a restart keeps the division, the labels and the answers", async () => {
    await broam.thread("one");
    const add = randomUUID();
    const wanted = budget("Storefront", 40, { covers: [shop()] });
    const first = await broam.change("budget.add", { budget: wanted }, add);
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const before = await broam.person("overview", {});
    await broam.restart();
    assert.deepEqual((await broam.person("overview", {})).division, before.division);
    assert.deepEqual(await broam.change("budget.add", { budget: wanted }, add), first);
  });

  test("a provider that comes later is new, and divided like the others from its first reading", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.25 });
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [shop()], exceptions: [{ pool: CLAUDE, share: 30 }] }) });
    broam.clock.now += HOUR;
    broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "codex", windows: [{ name: "7d", used: 3, resetsAt: broam.clock.now + 2 * DAY, length: WEEK }] });
    await broam.work(broam.clock.now + 2 * INTERVAL, { one: 0.25 });
    const { pools, budgets: [storefront] } = await division();
    assert.deepEqual(pools.map((pool) => [pool.id, pool["is-new"]]), [[CLAUDE, false], ["codex/7d", true]]);
    assert.deepEqual(storefront!.pools.map(({ share, differs, own }) => [share, differs, own.state]), [[30, true, "open"], [40, false, "open"]]);
  });

  test("a provider that was read before the first budget is not new, also when no reading was kept yet", async () => {
    // The first look comes a minute into an interval, and the first budget a minute later.
    broam.clock.now = MONDAY + DAY + MINUTE;
    broam.read(3, broam.clock.now - 10);
    await broam.broam.look();
    broam.clock.now += MINUTE;
    await broam.change("budget.add", { budget: budget("Storefront", 40) });
    assert.deepEqual((await division()).pools.map((pool) => [pool.id, pool["is-new"]]), [[CLAUDE, false]]);
    // The reading that comes with the interval takes the place of the first one.
    broam.read(3, MONDAY + DAY + 4 * MINUTE);
    broam.clock.now = MONDAY + DAY + 2 * INTERVAL;
    await broam.broam.look();
    assert.deepEqual((await division()).pools.map((pool) => [pool.id, pool["is-new"]]), [[CLAUDE, false]]);
  });

  test("a new week begins from zero, and its first day is forecast by what each budget did in the week before", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await broam.work(MONDAY + 3 * DAY, { one: 0.25, two: 0.25 });
    await broam.change("budget.add", { budget: budget("Storefront", 45, { covers: [shop()] }) });
    await broam.work(MONDAY + WEEK - 2 * INTERVAL, { one: 0.25, two: 0.25 });
    near(used(await division())["storefront"], 42);
    await broam.work(MONDAY + WEEK, {});
    broam.reset();
    await broam.work(MONDAY + WEEK + 5 * HOUR, { one: 0.2, two: 0.2 });
    const page = await division();
    addsUp(page);
    assert.ok(used(page)["storefront"]! <= 1.5);
    const [storefront] = page.budgets;
    assert.ok(Math.abs(storefront!.pools[0]!.own.forecast! - 42) < 3, `${storefront!.pools[0]!.own.forecast}`);
    // A budget that comes on that day is forecast by what it covers, and not by who had it then.
    await broam.change("budget.add", { budget: budget("Docs", 45, { covers: [docs()] }) });
    assert.deepEqual((await division()).budgets.map(({ id, pools: [claude] }) => [id, Math.round(claude!.own.forecast! / 10)]), [["storefront", 4], ["docs", 4], ["unassigned", 0]]);
    // What the week before was for does not change any more with a later label, and the present one does.
    await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { owner: "docs" }, { thread: "one" });
    broam.clock.now += INTERVAL;
    assert.ok(Math.abs((await division()).budgets[0]!.pools[0]!.own.forecast! - 42) < 3);
  });

  test("a few measured hours before a week say nothing of it, so its first day has no forecast, and nothing follows from one", async () => {
    // At the first pace the new week would come to far more than all of it, and at the second most of it would be left over.
    for (const pace of [3, 0.4]) {
      const late = await Serving.start(false, (serving) => {
        serving.clock.now = MONDAY + WEEK - 15 * HOUR;
        serving.events = new NatsStandIn();
      });
      try {
        await late.thread("one");
        await late.change("budget.add", { budget: budget("Storefront", 45, { covers: [{ kind: "project", workspace: late.box.id, project: "shop" }] }) });
        await late.change("ready.add", { item: { kind: "owner", owner: "storefront" } });
        await late.work(MONDAY + WEEK - 2 * INTERVAL, { one: pace });
        await late.work(MONDAY + WEEK, {});
        late.reset();
        await late.work(MONDAY + WEEK + 20 * HOUR, { one: 0.3 });
        const { division: { pools: [claude], budgets: [storefront] }, ready: [item] } = await late.person("overview", {});
        assert.equal(claude!.used, 6);
        assert.deepEqual([claude!.forecast, claude!["above-reserve"], claude!["reaches-reserve-at"], storefront!.pools[0]!.own.forecast, storefront!.pools[0]!.own.lent], [null, null, null, null, 0]);
        assert.deepEqual((await late.automation<GateList>("GET", "/v1/gates")).gates.map(({ state }) => state), ["open", "open"]);
        assert.deepEqual([item!.state, item!.release], ["next", null]);
        await late.work(MONDAY + WEEK + 25 * HOUR, { one: 0.3 });
        near((await late.person("overview", {})).division.pools[0]!.forecast!, 50);
      } finally {
        await late.stop();
      }
    }
  });

  test("what does not fit the definition is refused in words, and an agent can change no budget", async () => {
    const { refused } = await broam.asked("shares.save", { "change-id": randomUUID(), revision: 0, changes: [{ target: target("Store front"), pool: null, share: 120 }] } as never);
    assert.equal(refused!.code, "invalid-call");
    const { error } = await broam.automation<{ readonly error: { readonly code: string } }>("PUT", "/v1/threads/{thread}/label", { owner: "Store front" }, { thread: "one" }, 400);
    assert.equal(error.code, "invalid-request");
    broam.token = "brm_unknown";
    await broam.automation("GET", "/v1/gates", undefined, {}, 401);
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "docs" }, { thread: "one" }, 401);
  });

  test("two people who move different ready work both get theirs, and each answer has the order as it then is", async () => {
    const ids: string[] = [];
    for (const owner of ["a", "b", "c", "d"]) ids.push((await broam.change("ready.add", { item: { kind: "owner", owner } })).item);
    const [a, b, c, d] = ids as [string, string, string, string];
    const names = async (): Promise<string[]> => (await broam.person("overview", {})).ready.map(({ id }) => id);
    const revision = async (): Promise<number> => (await broam.person("overview", {}))["ready-revision"];
    const before = await revision();
    // Both saw a, b, c, d.
    const press = randomUUID();
    const first = await broam.change("ready.order", { item: b, side: "before", other: a }, press);
    assert.deepEqual([first.items, first["ready-revision"], await revision()], [[b, a, c, d], before + 1, before + 1]);
    assert.deepEqual((await broam.change("ready.order", { item: d, side: "before", other: c })).items, [b, a, d, c]);
    assert.deepEqual(await names(), [b, a, d, c]);
    assert.deepEqual(await broam.change("ready.order", { item: b, side: "before", other: a }, press), first, "the same press gives the same");
    assert.deepEqual(await names(), [b, a, d, c]);
    // The same move by somebody else, who did not see it: it is there already, further than this would put it.
    const again = await broam.change("ready.order", { item: b, side: "before", other: d });
    assert.deepEqual([again.items, again["undo-until"], again["ready-revision"]], [[b, a, d, c], null, before + 2]);
    const last = randomUUID();
    assert.deepEqual((await broam.change("ready.order", { item: b, side: "after", other: d }, last)).items, [a, d, b, c]);
    await broam.change("change.undo", { undo: last });
    assert.deepEqual([await names(), await revision()], [[b, a, d, c], before + 4]);
    await broam.change("ready.remove", { item: d });
    assert.equal(await revision(), before + 5);
    for (const move of [{ item: c, side: "before", other: d }, { item: d, side: "before", other: c }, { item: c, side: "after", other: c }] as const) assert.equal((await broam.asked("ready.order", { "change-id": randomUUID(), ...move })).refused!.code, "not-found");
    assert.deepEqual(await names(), [b, a, c]);
  });

  test("two people, two windows, a repeated press with an old revision, and an undo between preview and save", async () => {
    await broam.thread("one", { project: "shop" });
    await broam.thread("two", { project: "docs" });
    await broam.work(MONDAY + DAY, { one: 0.25, two: 0.25 });
    const ana = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-ana", name: "Ana Lee" } } };
    const ben = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-ben", name: "Ben Ito" } } };

    const baseRev = (await broam.person("overview", {}, ana)).division.revision;
    assert.equal(baseRev, 1, "initial workspace join sets revision to 1");
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [shop()] }) }, randomUUID(), ana);
    const rev1 = (await broam.person("overview", {}, ana)).division.revision;
    assert.equal(rev1, baseRev + 1);

    // Two people at once: Ana and Ben both open Storefront at rev1. Ben adds docs to Covers; Ana tries to rename with the old covers at rev1.
    const benEditId = randomUUID();
    await broam.change("budget.edit", { revision: rev1, budget: "storefront", name: "Storefront", covers: [shop(), docs()] }, benEditId, ben);
    const rev2 = (await broam.person("overview", {}, ben)).division.revision;
    assert.equal(rev2, rev1 + 1);

    const anaConflict = await broam.asked("budget.edit", { "change-id": randomUUID(), revision: rev1, budget: "storefront", name: "Shop", covers: [shop()] }, ana);
    assert.deepEqual(anaConflict.refused, { code: "division-changed", message: "The division of the week changed since you saw it." });
    const afterConflict = await division();
    assert.equal(afterConflict.revision, rev2);
    assert.equal(afterConflict.budgets[0]!.name, "Storefront");
    assert.equal((await covers("storefront")).length, 2, "Ben's cover change was not undone");

    // Two windows of the same person: both preview shares at rev2; Window 2 saves first, Window 1 is refused.
    const win1Preview = await broam.person("shares.preview", { changes: [{ target: target("storefront"), pool: null, share: 50 }] }, ana);
    const win2Preview = await broam.person("shares.preview", { changes: [{ target: target("storefront"), pool: null, share: 30 }] }, ana);
    assert.equal(win1Preview.division.revision, rev2);
    assert.equal(win2Preview.division.revision, rev2);
    const win2Id = randomUUID();
    const win2Answer = await broam.change("shares.save", { revision: win2Preview.division.revision, changes: [{ target: target("storefront"), pool: null, share: 30 }] }, win2Id, ana);
    const win1Conflict = await broam.asked("shares.save", { "change-id": randomUUID(), revision: win1Preview.division.revision, changes: [{ target: target("storefront"), pool: null, share: 50 }] }, ana);
    assert.equal(win1Conflict.refused?.code, "division-changed");
    assert.equal((await division()).budgets[0]!.share, 30);

    // Lost answer: repeating Window 2's press with its original change-id and old revision returns its first answer, even after another change raised the revision.
    const rev3 = (await division()).revision;
    await broam.change("lending.save", { revision: rev3, budget: "storefront", lends: false }, randomUUID(), ben);
    const rev4 = (await division()).revision;
    assert.equal(rev4, rev3 + 1);
    const replayed = await broam.asked("shares.save", { "change-id": win2Id, revision: rev2, changes: [{ target: target("storefront"), pool: null, share: 30 }] }, ana);
    assert.deepEqual(replayed.result, win2Answer);
    assert.equal((await division()).revision, rev4);

    // Undo between preview and save: Ana previews at rev4, Ben undoes win2Id (raising rev to rev4 + 1), Ana's save at rev4 is refused.
    const beforeUndoPreview = await broam.person("shares.preview", { changes: [{ target: target("storefront"), pool: null, share: 35 }] }, ana);
    assert.equal(beforeUndoPreview.division.revision, rev4);
    await broam.change("change.undo", { undo: win2Id }, randomUUID(), ben);
    assert.equal((await division()).revision, rev4 + 1);
    const afterUndoConflict = await broam.asked("shares.save", { "change-id": randomUUID(), revision: beforeUndoPreview.division.revision, changes: [{ target: target("storefront"), pool: null, share: 35 }] }, ana);
    assert.equal(afterUndoConflict.refused?.code, "division-changed");
    assert.equal((await division()).budgets[0]!.share, 40, "undo stayed intact");

    // Measuring, counting, a new period, overrides, and thread labels do not raise division.revision.
    const steadyRev = (await division()).revision;
    await broam.work(MONDAY + 2 * DAY, { one: 0.25 });
    await broam.change("thread.label", { thread: { workspace: broam.box.id, thread: "one" }, "work-type": "review", "whole-period": false });
    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    await broam.change("override.withdraw", { override: granted.override.id });
    assert.equal((await division()).revision, steadyRev);

    // workspace.hold checks revision (known press first), raises revision on save and on undo.
    const staleHold = await broam.asked("workspace.hold", { "change-id": randomUUID(), revision: steadyRev - 1, workspace: broam.box.id, held: false }, ana);
    assert.deepEqual(staleHold.refused, { code: "division-changed", message: "The division of the week changed since you saw it." });
    assert.equal((await division()).revision, steadyRev);
    const holdId = randomUUID();
    const holdAns = await broam.change("workspace.hold", { revision: steadyRev, workspace: broam.box.id, held: false }, holdId, ana);
    assert.equal((await division()).revision, steadyRev + 1);
    // Repeated hold press with old revision returns its first answer instead of refusing.
    assert.deepEqual((await broam.asked("workspace.hold", { "change-id": holdId, revision: steadyRev, workspace: broam.box.id, held: false }, ana)).result, holdAns);
    assert.equal((await division()).revision, steadyRev + 1);
    await broam.change("change.undo", { undo: holdId }, randomUUID(), ben);
    assert.equal((await division()).revision, steadyRev + 2);

    // Reproduction (review finding 1): read overview in session 1, add a budget covering that environment in session 2, then send session 1's workspace.remove with old revision -> refused, environment stays joined and new budget's covers stay intact.
    const revBeforeEnvBudget = (await broam.person("overview", {}, ana)).division.revision;
    await broam.change("budget.add", { revision: revBeforeEnvBudget, budget: budget("EnvBudget", 20, { covers: [{ kind: "workspace", workspace: broam.box.id }] }) }, randomUUID(), ben);
    const revAfterEnvBudget = (await division()).revision;
    assert.equal(revAfterEnvBudget, revBeforeEnvBudget + 1);
    const staleRemove = await broam.asked("workspace.remove", { "change-id": randomUUID(), revision: revBeforeEnvBudget, workspace: broam.box.id }, ana);
    assert.deepEqual(staleRemove.refused, { code: "division-changed", message: "The division of the week changed since you saw it." });
    assert.equal((await broam.person("overview", {}, ana)).workspaces.length, 1, "environment stays joined after stale remove refusal");
    assert.equal((await covers("envbudget")).length, 1, "new budget cover stays intact");

    // Removing with the current revision succeeds and raises revision; repeating with old revision returns first answer; undo puts it back and raises revision.
    const rmId = randomUUID();
    const rmAns = await broam.change("workspace.remove", { revision: revAfterEnvBudget, workspace: broam.box.id }, rmId, ana);
    assert.equal((await division()).revision, revAfterEnvBudget + 1);
    assert.deepEqual((await broam.asked("workspace.remove", { "change-id": rmId, revision: revAfterEnvBudget, workspace: broam.box.id }, ana)).result, rmAns);
    await broam.change("change.undo", { undo: rmId }, randomUUID(), ben);
    assert.equal((await division()).revision, revAfterEnvBudget + 2);
  });

  test("environment removal without direct workspace/project covers, its undo, and rejoin all advance division revision and invalidate stale previews", async () => {
    const grpSource = { kind: "thread-group", "thread-group": "g-shared" } as const;
    await broam.thread("one", { project: "shop", group: { id: "g-shared", name: "Shared" } });
    await broam.work(MONDAY + DAY, { one: 0.5 });
    // Budget covers ONLY the thread group (no direct workspace or project covers).
    await broam.change("budget.add", { budget: budget("Storefront", 40, { covers: [grpSource] }) });
    const previewBeforeRemove = await broam.person("budget.preview", { budget: "storefront", name: "Storefront", covers: [] });
    assert.ok(previewBeforeRemove.covers.some((c) => c.source.kind === "thread-group" && c.routes.some((r) => r.used.length > 0)));

    // Remove the environment (no direct workspace/project covers) -> revision must advance so the old preview cannot save!
    const rmId = randomUUID();
    await broam.change("workspace.remove", { revision: previewBeforeRemove.division.revision, workspace: broam.box.id }, rmId);
    const revAfterRemove = (await division()).revision;
    assert.equal(revAfterRemove, previewBeforeRemove.division.revision + 1);
    const staleEdit = await broam.asked("budget.edit", { "change-id": randomUUID(), revision: previewBeforeRemove.division.revision, budget: "storefront", name: "Storefront", covers: [] });
    assert.equal(staleEdit.refused?.code, "division-changed");

    // Undo puts the environment back and advances revision again.
    await broam.change("change.undo", { undo: rmId });
    const revAfterUndo = (await division()).revision;
    assert.equal(revAfterUndo, revAfterRemove + 1);

    // Remove again, record usage on its former client key while absent, preview unticking the group, then rejoin -> rejoin must advance revision and invalidate that preview!
    await broam.change("workspace.remove", { revision: revAfterUndo, workspace: broam.box.id });
    const revWhileAbsent = (await division()).revision;
    assert.equal(revWhileAbsent, revAfterUndo + 1);
    const absentEnd = MONDAY + DAY + 4 * HOUR;
    for (let at = broam.clock.now; at < absentEnd; at += INTERVAL) {
      broam.xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 10 });
    }
    broam.read(20, absentEnd - MINUTE);
    broam.clock.now = absentEnd;
    await broam.broam.look();
    const previewWhileAbsent = await broam.person("budget.preview", { budget: "storefront", name: "Storefront", covers: [] });
    assert.equal(previewWhileAbsent.division.revision, revWhileAbsent);
    assert.deepEqual(previewWhileAbsent.covers, [], "while removed, frozen usage does not move");

    broam.token = (await broam.join()).token;
    await broam.broam.look();
    const revAfterRejoin = (await division()).revision;
    assert.equal(revAfterRejoin, revWhileAbsent + 1, "rejoin must advance revision");
    const previewAfterRejoin = await broam.person("budget.preview", { budget: "storefront", name: "Storefront", covers: [] });
    assert.equal(previewAfterRejoin.division.revision, revAfterRejoin);
    assert.ok(previewAfterRejoin.covers.some((c) => c.source.kind === "thread-group" && c.routes.some((r) => r.used.length > 0)), "after rejoin, usage recorded while absent moves with the group");
    const staleAfterRejoin = await broam.asked("budget.edit", { "change-id": randomUUID(), revision: previewWhileAbsent.division.revision, budget: "storefront", name: "Storefront", covers: [] });
    assert.equal(staleAfterRejoin.refused?.code, "division-changed");
  });

  test("budget.preview previews an edit and resolves routes for projects, workspaces and multi-budget thread groups with moved use", async () => {
    const wsSource = { kind: "workspace", workspace: broam.box.id } as const;
    const grpSource = { kind: "thread-group", "thread-group": "g-checkout" } as const;
    const multiGrp = { kind: "thread-group", "thread-group": "g-multi" } as const;
    const zeroGrp = { kind: "thread-group", "thread-group": "g-zero" } as const;
    await broam.thread("one", { project: "shop" });
    await broam.thread("two", { project: "docs" });
    await broam.thread("three", { project: "shop" });
    await broam.thread("four", { project: "docs", group: { id: "g-checkout", name: "Checkout" } });
    // Two threads in one thread group belonging to two differently budgeted projects (shop -> Storefront, docs -> Billing) plus a third in an uncovered project -> Unassigned.
    await broam.thread("five", { project: "shop", group: { id: "g-multi", name: "Cross" } });
    await broam.thread("six", { project: "docs", group: { id: "g-multi", name: "Cross" } });
    // Thread group with zero usage yet, in a project covered by Billing.
    await broam.thread("seven", { project: "docs", group: { id: "g-zero", name: "Quiet" } });
    // Thread three has a thread-level label, so unticking shop must not count three's usage as moving.
    await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { owner: "billing" }, { thread: "three" });
    await broam.work(MONDAY + DAY, { one: 0.5, two: 0.25, three: 0.25, four: 0.25, five: 0.125, six: 0.125 });

    // Billing covers the workspace; Storefront covers project shop (small share so Billing closes when shop falls back to it); Ops covers g-multi.
    await broam.change("budget.add", { budget: budget("Billing", 20, { covers: [wsSource] }) });
    await broam.change("budget.add", { budget: budget("Storefront", 15, { covers: [shop(), grpSource] }) });
    await broam.change("budget.add", { budget: budget("Ops", 15, { covers: [multiGrp] }) });
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    const before = await broam.person("overview", {});

    // 1. Unticking multiGrp from Ops must report BOTH resolved routes (to Storefront for five, to Billing for six) with each route's moved usage, and NO null destination!
    const untickMulti = await broam.person("budget.preview", { budget: "ops", name: "Ops", covers: [] });
    const multiMove = untickMulti.covers.find((c) => c.source.kind === "thread-group" && c.source["thread-group"] === "g-multi");
    assert.ok(multiMove, "g-multi must appear in preview.covers");
    assert.equal(multiMove.routes.length, 2, "g-multi must report both resolved routes");
    const toBilling = multiMove.routes.find((r) => r.to.id === "billing");
    const toStorefront = multiMove.routes.find((r) => r.to.id === "storefront");
    assert.deepEqual(toBilling?.from, { id: "ops", name: "Ops" });
    assert.deepEqual(toBilling?.to, { id: "billing", name: "Billing" });
    near(toBilling?.used[0]?.used, 3);
    assert.deepEqual(toStorefront?.from, { id: "ops", name: "Ops" });
    assert.deepEqual(toStorefront?.to, { id: "storefront", name: "Storefront" });
    near(toStorefront?.used[0]?.used, 3);

    // 2. Adding a new budget covering an uncovered multi-budget group reports each origin route (from Billing and from Storefront) and zero-usage group route!
    await broam.change("budget.edit", { budget: "ops", name: "Ops", covers: [] });
    const addMulti = await broam.person("budget.preview", { budget: budget("Special", 15, { covers: [multiGrp, zeroGrp] }) });
    const addMultiMove = addMulti.covers.find((c) => c.source.kind === "thread-group" && c.source["thread-group"] === "g-multi");
    assert.ok(addMultiMove);
    assert.equal(addMultiMove.routes.length, 2, "adding g-multi must report both origin routes");
    const fromBilling = addMultiMove.routes.find((r) => r.from.id === "billing");
    const fromStorefront = addMultiMove.routes.find((r) => r.from.id === "storefront");
    assert.deepEqual(fromBilling?.to, { id: "special", name: "Special" });
    near(fromBilling?.used[0]?.used, 3);
    assert.deepEqual(fromStorefront?.to, { id: "special", name: "Special" });
    near(fromStorefront?.used[0]?.used, 3);
    const addZeroMove = addMulti.covers.find((c) => c.source.kind === "thread-group" && c.source["thread-group"] === "g-zero");
    assert.deepEqual(addZeroMove?.routes, [{ from: { id: "billing", name: "Billing" }, to: { id: "special", name: "Special" }, used: [] }]);

    // Restore Ops covering multiGrp to check single-route project + group fallback and gates.
    await broam.change("budget.edit", { budget: "ops", name: "Ops", covers: [multiGrp] });
    const beforeEdit = await broam.person("overview", {});

    // 3. Preview editing Storefront to untick shop and thread group g-checkout:
    // - shop falls back to Billing (its workspace's budget), NOT Unassigned, carrying one's usage (not three's).
    // - g-checkout resolves to Billing (four's workspace budget), carrying four's usage.
    const editPreview = await broam.person("budget.preview", { budget: "storefront", name: "Shop", covers: [] });
    assert.equal(editPreview.budget, "storefront");
    assert.equal(editPreview.division.revision, beforeEdit.division.revision);
    assert.deepEqual(editPreview.offers, []);
    assert.deepEqual(editPreview.changes, []);
    assert.deepEqual(editPreview.notes, []);

    const shopMove = editPreview.covers.find((c) => c.source.kind === "project" && c.source.project === "shop");
    assert.ok(shopMove, "shop must appear in preview.covers");
    assert.equal(shopMove.routes.length, 1);
    assert.deepEqual(shopMove.routes[0]!.from, { id: "storefront", name: "Storefront" });
    assert.deepEqual(shopMove.routes[0]!.to, { id: "billing", name: "Billing" });
    assert.equal(shopMove.routes[0]!.used.length, 1);
    near(shopMove.routes[0]!.used[0]!.used, 12);

    const groupMove = editPreview.covers.find((c) => c.source.kind === "thread-group" && c.source["thread-group"] === "g-checkout");
    assert.ok(groupMove, "thread group must appear in preview.covers");
    assert.equal(groupMove.routes.length, 1);
    assert.deepEqual(groupMove.routes[0]!.from, { id: "storefront", name: "Storefront" });
    assert.deepEqual(groupMove.routes[0]!.to, { id: "billing", name: "Billing" });
    assert.equal(groupMove.routes[0]!.used.length, 1);
    near(groupMove.routes[0]!.used[0]!.used, 6);

    // Billing receives shop + four (pushing it over 20%), so preview.closes reports Billing and preview.opens reports Storefront.
    assert.ok(editPreview.closes.some((g) => g.target.kind === "budget" && g.target.budget === "billing"));
    assert.ok(editPreview.opens.some((g) => g.target.kind === "budget" && g.target.budget === "storefront"));

    // Preview changed nothing.
    assert.deepEqual({ ...(await broam.person("overview", {})), at: "" }, { ...beforeEdit, at: "" });

    // Saving the edit matches the previewed division (with revision raised by 1).
    await broam.change("budget.edit", { revision: editPreview.division.revision, budget: "storefront", name: "Shop", covers: [] });
    const after = await division();
    assert.deepEqual(after, { ...editPreview.division, revision: editPreview.division.revision + 1 });

    // Unticking the workspace from Billing moves both the workspace and its uncovered projects to Unassigned.
    const untickWs = await broam.person("budget.preview", { budget: "billing", name: "Billing", covers: [] });
    const wsMove = untickWs.covers.find((c) => c.source.kind === "workspace");
    const docsMove = untickWs.covers.find((c) => c.source.kind === "project" && c.source.project === "docs");
    assert.deepEqual(wsMove?.routes[0]?.to, { id: "unassigned", name: "Unassigned" });
    assert.deepEqual(docsMove?.routes[0]?.from, { id: "billing", name: "Billing" });
    assert.deepEqual(docsMove?.routes[0]?.to, { id: "unassigned", name: "Unassigned" });
    near(docsMove?.routes[0]?.used[0]?.used, 12);
    void before;
  });

  test("overview carries an opaque caller key that stays stable across restarts and differs between people", async () => {
    const anaUser = { issuer: "https://id.example.com", subject: "ana-subject-42", name: "Ana Lee" };
    const ana = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: anaUser } };
    const ben = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "ben-subject-99", name: "Ben Ito" } } };
    const lengthPrefixed = (...parts: readonly string[]): Buffer =>
      Buffer.concat(
        parts.flatMap((part) => {
          const bytes = Buffer.from(part, "utf8");
          const length = Buffer.alloc(8);
          length.writeBigUInt64BE(BigInt(bytes.length));
          return [length, bytes];
        }),
      );
    const plainHashes = [anaUser.issuer, anaUser.subject, `${anaUser.issuer}:${anaUser.subject}`, `${anaUser.issuer}\n${anaUser.subject}`, lengthPrefixed(anaUser.issuer, anaUser.subject)].flatMap(
      (input) => [createHash("sha256").update(input).digest("base64url"), createHash("sha256").update(input).digest("hex")],
    );

    const anaBefore = await broam.person("overview", {}, ana);
    const benBefore = await broam.person("overview", {}, ben);
    assert.notEqual(anaBefore.caller, benBefore.caller);
    assert.match(anaBefore.caller, /^[A-Za-z0-9_-]{43}$/u);
    assert.match(benBefore.caller, /^[A-Za-z0-9_-]{43}$/u);
    assert.notEqual(anaBefore.caller, anaUser.issuer);
    assert.notEqual(anaBefore.caller, anaUser.subject);
    assert.notEqual(anaBefore.caller, anaUser.name);
    for (const digest of plainHashes) assert.notEqual(anaBefore.caller, digest);

    await broam.restart();
    const anaAfter = await broam.person("overview", {}, ana);
    const benAfter = await broam.person("overview", {}, ben);
    assert.equal(anaAfter.caller, anaBefore.caller);
    assert.equal(benAfter.caller, benBefore.caller);
  });

  test("every division-revising action returns the committed division and revision, supports back-to-back mixed changes without overview, and preserves the first division on replay", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.1 });
    const thread = { workspace: broam.box.id, thread: "one" };
    const startRev = (await division()).revision;

    // 1. budget.add returns committed division (revision + 1) matching overview.
    const addId = randomUUID();
    const added = await broam.person("budget.add", { "change-id": addId, revision: startRev, budget: budget("Storefront", 40, { covers: [shop()] }) });
    assert.ok(added.division, "budget.add must return committed division");
    assert.equal(added.division.revision, startRev + 1);
    assert.deepEqual(added.division, await division());

    // 2. Back-to-back mixed change without calling overview: shares.save (budget share, reserve, type cap) uses added.division.revision!
    const shareId = randomUUID();
    const shared = await broam.person("shares.save", {
      "change-id": shareId,
      revision: added.division.revision,
      changes: [
        { target: target("storefront"), pool: null, share: 45 },
        { target: { kind: "reserve" }, pool: null, share: 12 },
        { target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 25 },
      ],
    });
    assert.ok(shared.division, "shares.save must return committed division");
    assert.equal(shared.division.revision, startRev + 2);
    assert.equal(shared.division.budgets.find(({ id }) => id === "storefront")?.share, 45);
    assert.equal(shared.division.reserve.share, 12);
    assert.equal(shared.division.caps.find((c) => c["work-type"] === "review")?.share, 25);
    assert.deepEqual(shared.division, await division());

    // 3. Back-to-back lending.save using shared.division.revision (no intervening overview!).
    const lendId = randomUUID();
    const lent = await broam.person("lending.save", { "change-id": lendId, revision: shared.division.revision, budget: "storefront", lends: false });
    assert.ok(lent.division, "lending.save must return committed division");
    assert.equal(lent.division.revision, startRev + 3);
    assert.equal(lent.division.budgets.find(({ id }) => id === "storefront")?.lends, false);
    assert.deepEqual(lent.division, await division());

    // 4. budget.edit (name + covers/sources) using lent.division.revision.
    const editId = randomUUID();
    const edited = await broam.person("budget.edit", { "change-id": editId, revision: lent.division.revision, budget: "storefront", name: "Shop", covers: [] });
    assert.ok(edited.division, "budget.edit must return committed division");
    assert.equal(edited.division.revision, startRev + 4);
    assert.equal(edited.division.budgets.find(({ id }) => id === "storefront")?.name, "Shop");
    assert.deepEqual(edited.division, await division());

    // 5. workspace.hold using edited.division.revision.
    const holdId = randomUUID();
    const held = await broam.person("workspace.hold", { "change-id": holdId, revision: edited.division.revision, workspace: broam.box.id, held: false });
    assert.ok(held.division, "workspace.hold must return committed division");
    assert.equal(held.division.revision, startRev + 5);
    assert.deepEqual(held.division, await division());

    // 6. change.undo of a division-revising change returns the restored division and bumped revision.
    const undoHold = await broam.person("change.undo", { "change-id": randomUUID(), undo: holdId });
    assert.ok(undoHold.division, "undo of division change must return committed division");
    assert.equal(undoHold.division.revision, startRev + 6);
    assert.deepEqual(undoHold.division, await division());

    const undoEdit = await broam.person("change.undo", { "change-id": randomUUID(), undo: editId });
    assert.ok(undoEdit.division);
    assert.equal(undoEdit.division.revision, startRev + 7);
    assert.equal(undoEdit.division.budgets.find(({ id }) => id === "storefront")?.name, "Storefront");
    assert.deepEqual(undoEdit.division, await division());

    // 7. Replay of an earlier change-id returns its exact stored first answer (with its original revision) and does not alter current state.
    const replayedShare = await broam.person("shares.save", {
      "change-id": shareId,
      revision: startRev + 1,
      changes: [{ target: target("storefront"), pool: null, share: 45 }],
    });
    assert.deepEqual(replayedShare, shared);
    assert.equal((await division()).revision, startRev + 7);

    // 8. non-division change (thread.label) omits division; budget.remove and workspace.remove return committed division.
    const labeled = await broam.change("thread.label", { thread, "work-type": "review", "whole-period": false });
    assert.equal("division" in labeled, false, "non-division changes must not include division");

    const removed = await broam.person("budget.remove", { "change-id": randomUUID(), revision: undoEdit.division.revision, budget: "storefront" });
    assert.ok(removed.division, "budget.remove must return committed division");
    assert.equal(removed.division.revision, startRev + 8);
    assert.deepEqual(removed.division, await division());

    const wsRemoved = await broam.person("workspace.remove", { "change-id": randomUUID(), revision: removed.division.revision, workspace: broam.box.id });
    assert.ok(wsRemoved.division, "workspace.remove must return committed division");
    assert.equal(wsRemoved.division.revision, startRev + 9);
    assert.deepEqual(wsRemoved.division, await division());
  });
});
