import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { BudgetList, Epic, ErrorAnswer, NewBudget, StartAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

suite("what a budget has left, as a workspace asks it", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  const add = (name: string, share: number, rest: Partial<NewBudget> = {}): Promise<unknown> => broam.change("budget.add", { budget: { name, product: null, share, covers: [], ...rest } });
  const project = (id: string) => ({ kind: "project", workspace: broam.box.id, project: id }) as const;
  const list = (thread?: string): Promise<BudgetList> => broam.automation("GET", "/v1/budgets", undefined, {}, 200, broam.token, thread === undefined ? "" : `?thread=${encodeURIComponent(thread)}`);
  const epic = (path: string, status = 200): Promise<Epic & ErrorAnswer> => {
    const [product, name] = path.split("/") as [string, string];
    return broam.automation("GET", "/v1/owners/{product}/{epic}", undefined, { product, epic: name }, status);
  };
  /** Checks each figure against the Budgets page's own, and gives what each budget has left of Claude's week. */
  const asOnThePage = async (): Promise<Record<string, number | null>> => {
    const [{ budgets, at }, { division }] = [await list(), await broam.overview()];
    assert.equal(at, new Date(broam.clock.now * 1000).toISOString().replace(".000Z", "Z"));
    assert.deepEqual(budgets.map(({ id, name, product }) => [id, name, product]), division.budgets.map(({ id, name, product }) => [id, name, product]));
    for (const { id, pools } of budgets) {
      const page = division.budgets.find((one) => one.id === id)!.pools;
      assert.deepEqual(pools.map(({ pool }) => pool), division.pools.map(({ id: pool, provider, name, "full-name": full }) => ({ id: pool, provider, name, "full-name": full })));
      for (const [index, room] of pools.entries()) {
        const { share, used, state, reasons, reopens, loan } = page[index]!.own;
        assert.deepEqual([room.share, room.used, room.state, room.reasons, room.reopens, room["resets-at"]], [share, used, state, reasons, reopens, division.pools[index]!["resets-at"]]);
        assert.equal(room.borrows, loan !== null || used >= share, id);
        if (state === "closed") assert.equal(room.left, 0);
        else if (loan !== null) assert.equal(room.left, loan["open-now"]);
        else assert.ok(Math.abs(room.left! - (share - used)) < 0.2, `${id} has ${room.left} left, and the page ${share - used}`);
      }
    }
    return Object.fromEntries(budgets.map(({ id, pools }) => [id, pools[0]!.left]));
  };

  test("without a budget everything is Unassigned's and nothing waits", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.5 });
    const { "limits-set": areLimitsSet, thread, budgets } = await list("one");
    assert.deepEqual([areLimitsSet, thread!.label.owner, thread!.budget, budgets.map(({ id, pools }) => [id, pools[0]!.state])], [false, { value: null, from: null }, { id: "unassigned", name: "Unassigned" }, [["unassigned", "open"]]]);
    await asOnThePage();
  });

  test("the figures are the page's own while a budget is open, borrows and is closed", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await add("Storefront", 20, { covers: [project("shop")] });
    await add("Docs", 30, { covers: [project("docs")] });
    await broam.work(MONDAY + 2 * DAY, { one: 0.24, two: 0.1 });
    const early = await asOnThePage();
    assert.ok(early["storefront"]! > 7 && early["storefront"]! < 10, JSON.stringify(early));

    await broam.work(MONDAY + 3.5 * DAY, { one: 0.24, two: 0.1 });
    await broam.work(MONDAY + 3.5 * DAY + 6 * HOUR, { one: 1, two: 0.1 });
    const borrowing = await asOnThePage();
    assert.ok(borrowing["storefront"]! > 1, JSON.stringify(borrowing));

    await broam.change("lending.save", { budget: "unassigned", lends: false });
    await broam.work(MONDAY + 4 * DAY, { one: 0, two: 1.5 });
    assert.deepEqual([(await asOnThePage())["storefront"], (await list()).budgets[0]!.pools[0]!.state], [0, "closed"]);
  });

  test("no budget has more left than its pool has above the reserve, and then only what a lender may have back", async () => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    await add("Storefront", 40, { covers: [project("shop")] });
    await add("Docs", 30, { covers: [project("docs")] });
    await broam.work(MONDAY + 3 * DAY, { one: 0.5, two: 0.05 });
    // Something outside of Broam uses the week up to five points above the reserve.
    broam.read(85, broam.clock.now + 60);
    broam.clock.now += 300;
    await broam.broam.look();
    const { budgets } = await list();
    const unassigned = budgets.at(-1)!.pools[0]!;
    assert.deepEqual([unassigned.share - unassigned.used, unassigned.left, unassigned.state], [20, 5, "open"], "the pool has less left than its share");
    for (const { id, pools } of budgets) assert.ok(pools[0]!.left! <= 5, id);

    broam.read(92, broam.clock.now + 60);
    broam.clock.now += 300;
    await broam.broam.look();
    const { division } = await broam.overview();
    for (const { id, pools } of (await list()).budgets) {
      const { state, "back-from-reserve": back } = division.budgets.find((one) => one.id === id)!.pools[0]!.own;
      assert.deepEqual([id, pools[0]!.state, pools[0]!.left], [id, state, state === "closed" ? 0 : back]);
    }
  });

  test("what a start has reserved is not left for another one, and a week without a reading leaves what the budget has left of the last seven days", async () => {
    await broam.thread("one");
    await add("Storefront", 20, { covers: [project("shop")] });
    await broam.work(MONDAY + DAY, { one: 0.1 });
    const storefront = async () => (await list()).budgets.find(({ id }) => id === "storefront")!.pools[0]!;
    const before = await storefront();
    const { start } = await broam.automation<StartAnswer>("POST", "/v1/starts", { "request-id": "one", owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }] });
    assert.deepEqual(await storefront(), { ...before, left: before.left! - 0.5 }, "half a percent until the work type has history");
    await broam.automation("DELETE", "/v1/starts/{start}", undefined, { start }, 204);
    assert.deepEqual(await storefront(), before);

    // Work of the next week is known before a reading of it.
    broam.xolotl.log.push({ at: MONDAY + WEEK + HOUR, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 1 });
    broam.clock.now = MONDAY + WEEK + 2 * HOUR;
    await broam.broam.look();
    const { left, borrows, state } = await storefront();
    assert.deepEqual([left! > 17 && left! < 18, borrows, state], [true, false, "open"], String(left));
  });

  test("a thread is told what it works for and where that counts, however it got its label", async () => {
    await broam.thread("one");
    await broam.thread("child", { project: "docs", parent: "one" });
    await add("Storefront", 50, { covers: [project("shop")] });
    const who = async (thread: string) => {
      const { label, budget } = (await list(thread)).thread!;
      return [label.owner.value, label.owner.from, budget.name];
    };
    assert.deepEqual([await who("one"), await who("child")], [["storefront", "project", "Storefront"], ["storefront", "parent-thread", "Storefront"]]);
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront/checkout-epic", "work-type": "orchestration" }, { thread: "one" });
    assert.deepEqual([await who("one"), await who("child")], [["storefront/checkout-epic", "thread", "Storefront"], ["storefront/checkout-epic", "parent-thread", "Storefront"]]);
    await add("Checkout", 30, { owner: "storefront/checkout-epic" });
    assert.deepEqual(await who("child"), ["storefront/checkout-epic", "parent-thread", "Checkout"]);

    const other = await broam.automation<ErrorAnswer>("GET", "/v1/budgets", undefined, {}, 404, broam.token, "?thread=nobody");
    assert.equal(other.error.code, "unknown-thread");
    assert.equal((await broam.automation<ErrorAnswer>("GET", "/v1/budgets", undefined, {}, 400, broam.token, "?thread=")).error.code, "invalid-request");
    assert.equal((await broam.automation<ErrorAnswer>("GET", "/v1/budgets", undefined, {}, 401, "brm_unknown")).error.code, "unknown-token");
  });

  test("an epic says when it was finished and by whom, that a person keeps it open, and what it had", async () => {
    await broam.thread("one");
    await add("Storefront", 50, { covers: [project("shop")] });
    await add("Checkout", 30, { owner: "storefront/checkout-epic" });
    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront/checkout-epic" }, { thread: "one" });
    await broam.work(MONDAY + DAY, { one: 0.2 });
    await broam.automation("POST", "/v1/owners/{product}/{epic}/finish", { "report-id": "done", thread: "one" }, { product: "storefront", epic: "checkout-epic" });
    const ended = { epic: "storefront/checkout-epic", name: "Checkout", finished: { at: "2027-03-02T09:00:00Z", by: "agent" }, "kept-open": false, "counts-in": { id: "storefront", name: "Storefront" }, estimate: null };
    assert.deepEqual([await epic("storefront/checkout-epic"), (await list("one")).thread!.budget.id], [ended, "storefront"]);
    await broam.change("change.undo", { undo: (await broam.overview()).finished[0]!.change });
    assert.deepEqual(await epic("storefront/checkout-epic"), { ...ended, finished: null, "kept-open": true, "counts-in": { id: "storefront/checkout-epic", name: "Checkout" } });
  });

  test("an epic is known by its budget or by the threads that were for it", async () => {
    await broam.thread("one");
    await add("Storefront", 50, { covers: [project("shop")] });
    assert.equal((await epic("storefront/checkout-epic", 404)).error.code, "unknown-epic");
    assert.equal((await epic("storefront/Checkout", 400)).error.code, "invalid-request");

    await broam.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront/checkout-epic" }, { thread: "one" });
    const goesOn = { epic: "storefront/checkout-epic", finished: null, "kept-open": false, estimate: null };
    assert.deepEqual(await epic("storefront/checkout-epic"), { ...goesOn, name: "checkout-epic", "counts-in": { id: "storefront", name: "Storefront" } });
    await add("Checkout", 30, { owner: "storefront/checkout-epic" });
    assert.deepEqual(await epic("storefront/checkout-epic"), { ...goesOn, name: "Checkout", "counts-in": { id: "storefront/checkout-epic", name: "Checkout" } });

    // A planned epic is known by its estimate, and called as that says. A line needs a limit that Broam has read.
    await broam.work(MONDAY + HOUR, { one: 0.1 });
    assert.equal((await epic("docs/search-epic", 404)).error.code, "unknown-epic");
    await broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Search", tasks: 9, "finished-tasks": 2, work: [{ provider: "claude", "work-type": "building", usd: 40 }] }, { product: "docs", epic: "search-epic" }, 204);
    assert.deepEqual(await epic("docs/search-epic"), { epic: "docs/search-epic", name: "Search", finished: null, "kept-open": false, "counts-in": { id: "unassigned", name: "Unassigned" }, estimate: { tasks: 9, "finished-tasks": 2 } });

    const product = await fetch(`${broam.broam.url}/v1/owners/storefront`, { headers: { authorization: `Bearer ${broam.token}` } });
    assert.equal(product.status, 404, "a product has nothing here, because it does not end");
  });
});
