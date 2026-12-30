import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { Budget, EpicFinished, ErrorAnswer, FinishedEpic, NewBudget, Overview, Refusal } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { Serving } from "./serving.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";

const CHECKOUT = "storefront/checkout-epic";
const CLAUDE = "claude/7d";
const at = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

suite("the end of an epic", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  const project = (id: string) => ({ kind: "project", workspace: broam.box.id, project: id }) as const;
  const add = (name: string, share: number, rest: Partial<NewBudget> = {}): Promise<unknown> => broam.change("budget.add", { budget: { name, product: null, share, covers: [], ...rest } });
  const page = (): Promise<Overview> => broam.person("overview", {});
  const budget = async (id: string): Promise<Budget | undefined> => (await page()).division.budgets.find((one) => one.id === id);
  const label = (thread: string, owner: string | null, type?: string): Promise<unknown> => broam.automation("PUT", "/v1/threads/{thread}/label", { owner, ...(type === undefined ? {} : { "work-type": type }) }, { thread });
  const report = (thread: string, id = "done", path = CHECKOUT, status = 200, token = broam.token): Promise<EpicFinished & ErrorAnswer> => {
    const [product, epic] = path.split("/") as [string, string];
    return broam.automation("POST", "/v1/owners/{product}/{epic}/finish", { "report-id": id, thread }, { product, epic }, status, token);
  };
  const estimate = (path = CHECKOUT, status = 204): Promise<ErrorAnswer> => {
    const [product, epic] = path.split("/") as [string, string];
    return broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Checkout", tasks: 24, work: [{ provider: "claude", "work-type": "building", usd: 100 }] }, { product, epic }, status);
  };
  const refusal = async (action: "change.undo" | "epic.finish" | "epic.dismiss" | "ready.add" | "shares.save", payload: object): Promise<[Refusal["code"], string]> => {
    const { refused } = await broam.asked(action, { "change-id": randomUUID(), ...payload } as never);
    return [refused!.code, refused!.message];
  };
  const undo = (change: string): Promise<unknown> => broam.change("change.undo", { undo: change });
  const finished = async (): Promise<readonly FinishedEpic[]> => (await page()).finished;
  const usedOf = async (id: string): Promise<number> => (await budget(id))?.pools[0]!.own.used ?? 0;
  /** A product with half of the week and its epic with 30% of that, run by the thread `steer`, and a day of work. */
  const running = async (): Promise<void> => {
    await broam.thread("steer");
    await broam.thread("shop", { project: "shop" });
    await add("Storefront", 50, { covers: [project("shop")] });
    await add("Checkout", 30, { owner: CHECKOUT });
    await label("steer", CHECKOUT, "orchestration");
    await broam.work(MONDAY + DAY, { steer: 0.2, shop: 0.1 });
  };

  test("what an epic has ends in one step, and everything that is its own counts where the share went", async () => {
    await broam.thread("elsewhere", { project: "docs", group: { id: "g-pay", name: "Payments" } });
    await add("Docs", 20, { covers: [project("docs")] });
    await running();
    await broam.thread("child", { parent: "steer", project: "docs" });
    await broam.change("shares.save", { changes: [{ target: { kind: "budget", budget: CHECKOUT }, pool: CLAUDE, share: 20 }] });
    const { division } = await page();
    await broam.change("budget.edit", { budget: CHECKOUT, name: "Checkout", covers: [{ kind: "thread-group", "thread-group": "g-pay" }] });
    await estimate();
    await broam.change("ready.add", { item: { kind: "owner", owner: CHECKOUT } });
    await broam.work(MONDAY + 2 * DAY, { steer: 0.1, child: 0.1, elsewhere: 0.1, shop: 0.1 });
    const before = { epic: await usedOf(CHECKOUT), product: await usedOf("storefront"), docs: await usedOf("docs") };
    assert.ok(before.epic > 7 && before.docs === 0, JSON.stringify(before));

    const answer = await report("steer");
    assert.deepEqual(answer, {
      epic: CHECKOUT, name: "Checkout", finished: { at: at(MONDAY + 2 * DAY), by: "agent" }, already: false, "put-back-at": null,
      returned: { share: 30, exceptions: [{ pool: { id: CLAUDE, provider: "claude", name: "Claude" }, share: 20 }] },
      "counts-in": { id: "storefront", name: "Storefront" }, running: 0, waiting: 0,
    });
    const after = await page();
    assert.deepEqual(after.division.budgets.map(({ id, share, pools }) => [id, share, pools[0]!.own.share]), [["docs", 20, 20], ["storefront", 50, 50], ["unassigned", 20, 20]]);
    assert.equal(after.division.revision, division.revision + 2, "the edit and the end");
    const storefront = after.division.budgets.find(({ id }) => id === "storefront");
    assert.ok(Math.abs(storefront!.pools[0]!.own.used - before.epic - before.product) < 0.2, `${storefront!.pools[0]!.own.used}`);
    assert.equal(await usedOf("docs"), 0, "no thread went to a third budget");
    assert.deepEqual([after.planned, after.ready, after["thread-groups"]], [[], [], [{ id: "g-pay", name: "Payments", "covered-by": CHECKOUT }]]);
    assert.deepEqual(after.finished.map(({ change: _, ...rest }) => rest), [{
      epic: CHECKOUT, name: "Checkout", at: at(MONDAY + 2 * DAY), by: null, workspace: { id: broam.box.id, name: "build-box" },
      returned: answer.returned, "counts-in": answer["counts-in"], "undo-until": at(MONDAY + 2 * WEEK),
    }]);
    // What is used from now on counts there too.
    await broam.work(MONDAY + 2 * DAY + HOUR, { child: 1 });
    assert.ok((await usedOf("storefront")) > before.epic + before.product + 0.8);
    assert.deepEqual((await broam.automation<{ gates: { budget: string }[] }>("GET", "/v1/gates")).gates.map((gate) => gate.budget), ["docs", "storefront", "unassigned"]);
  });

  test("without a budget of its own, or of its product, an epic is finished in the same way", async () => {
    await broam.thread("steer");
    await label("steer", CHECKOUT);
    await broam.work(MONDAY + DAY, { steer: 0.2 });
    const { revision } = (await page()).division;
    assert.deepEqual([(await report("steer")).returned, (await page()).division.revision, (await finished())[0]!["counts-in"].id], [null, revision, "unassigned"], "nobody has to save anything again");

    await broam.thread("other");
    await add("Search", 30, { owner: "docs/search-epic" });
    await label("other", "docs/search-epic");
    await broam.work(MONDAY + DAY + HOUR, { other: 0.5 });
    const answer = await report("other", "done", "docs/search-epic", 200);
    assert.equal(answer.epic, CHECKOUT, "a report ID names one report, whatever else the call says");
    assert.deepEqual([(await report("other", "searched", "docs/search-epic"))["counts-in"].id, (await budget("unassigned"))!.share], ["unassigned", 90]);
  });

  test("a report is decided by the first thing that is so, and only the thread that runs the epic can make one", async () => {
    await running();
    const code = async (...given: Parameters<typeof report>): Promise<string> => (await report(...given)).error.code;
    assert.equal(await code("nobody", "a", CHECKOUT, 404), "unknown-thread");
    assert.match((await report("shop", "a", CHECKOUT, 422)).error.message, /^This thread works for storefront, and not for storefront\/checkout-epic\./u);
    await broam.thread("child", { parent: "steer" });
    await broam.thread("grandchild", { parent: "child" });
    await broam.work(MONDAY + DAY + HOUR, { child: 0.5, grandchild: 0.5 });
    assert.deepEqual([await code("child", "a", CHECKOUT, 422), await code("grandchild", "a", CHECKOUT, 422)], ["epic-run-by-another", "epic-run-by-another"]);
    assert.equal(await code("steer", "", CHECKOUT, 400), "invalid-request");
    assert.equal(await code("steer", "a", "storefront/Checkout", 400), "invalid-request");
    assert.equal(await code("steer", "a", CHECKOUT, 401, "brm_unknown"), "unknown-token");

    // It is not counted yet, and the same report is good later.
    await broam.thread("late");
    await label("late", CHECKOUT);
    const { error } = await report("late", "b", CHECKOUT, 409);
    assert.deepEqual([error.code, error.message], ["epic-not-counted", "Broam has counted nothing that this thread used yet. Report it once more in ten minutes. If this is the answer again, tell the person that they can finish Checkout on the Budget page."]);
    await broam.work(MONDAY + DAY + 2 * HOUR, { late: 0.5 });
    assert.equal((await report("late", "b")).already, false);

    // Finished before says so, by whom, and changes nothing.
    const again = await report("steer", "c");
    assert.deepEqual([again.already, again.finished, again.returned], [true, { at: at(MONDAY + DAY + 2 * HOUR), by: "agent" }, null]);
    assert.equal((await finished()).length, 1);
  });

  test("a workspace can do nothing else to the division of the week", async () => {
    await running();
    const { division } = await page();
    const send = async (method: string, path: string, body?: object): Promise<Response> =>
      fetch(`${broam.broam.url}${path}`, { method, headers: { authorization: `Bearer ${broam.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const done = { "report-id": "done", thread: "steer" };
    // No call finishes a product, puts an epic back or changes a budget.
    for (const [method, path, body] of [
      ["POST", "/v1/owners/storefront/finish", { ...done, thread: "shop" }],
      ["POST", "/v1/owners/unassigned/finish", done],
      ["DELETE", `/v1/owners/${CHECKOUT}/finish`],
      ["PUT", `/v1/owners/${CHECKOUT}/finish`, done],
      ["DELETE", `/v1/owners/${CHECKOUT}`],
      ["PUT", `/v1/owners/${CHECKOUT}`, { share: 90 }],
      ["PUT", "/v1/budgets", { share: 90 }],
    ] as const) assert.equal((await send(method, path, body)).status, 404, `${method} ${path}`);
    // Nor does its token make it a person.
    const asPerson = await send("POST", "/v1/people", { connection: "wyrd.broam.service", sentAt: new Date().toISOString(), action: "epic.finish", payload: { "change-id": randomUUID(), revision: division.revision, epic: CHECKOUT } });
    assert.equal(((await asPerson.json()) as { readonly refused: Refusal }).refused.code, "unknown-kiroshi");
    assert.deepEqual((await page()).division, division);

    // A report that names a share and a budget gives neither.
    assert.equal((await send("POST", `/v1/owners/${CHECKOUT}/finish`, { ...done, share: 90, "counts-in": "unassigned" })).status, 200);
    const after = await page();
    assert.deepEqual([after.finished[0]!.returned!.share, after.finished[0]!["counts-in"].id, after.division.budgets.map(({ id, share }) => [id, share])], [30, "storefront", [["storefront", 50], ["unassigned", 40]]]);
  });

  test("use from before a label or a cover is no proof that a thread ran the epic, though the budget counts it", async () => {
    await broam.thread("steer", { project: "loose" });
    await broam.thread("covered", { project: "docs" });
    await add("Checkout", 30, { owner: CHECKOUT });
    await broam.work(MONDAY + DAY, { steer: 0.2, covered: 0.2 });
    await label("steer", CHECKOUT);
    await broam.change("budget.edit", { budget: CHECKOUT, name: "Checkout", covers: [project("docs")] });
    assert.ok((await usedOf(CHECKOUT)) > 8, "both count for all of the week");
    for (const thread of ["steer", "covered"]) assert.equal((await report(thread, thread, CHECKOUT, 409)).error.message, "Broam has not counted yet what this thread used for Checkout. Report it again in ten minutes.");
    await broam.work(MONDAY + DAY + INTERVAL, { covered: 1 });
    assert.equal((await report("covered", "covered")).already, false);
  });

  test("a thread proves by a week that is over that it ran the epic", async () => {
    await running();
    broam.reset();
    broam.clock.now = MONDAY + WEEK + HOUR;
    broam.read(0, broam.clock.now - MINUTE);
    await broam.broam.look();
    await broam.work(broam.clock.now + 2 * HOUR, { shop: 0.5 });
    assert.equal((await report("steer")).already, false);
  });

  test("a thread proves at a reset, before its week is settled, that it ran the epic", async () => {
    await running();
    broam.reset();
    broam.clock.now = MONDAY + WEEK;
    assert.equal((await report("steer")).already, false);
  });

  test("a thread that ran the epic stays proven when a person gave its week to the product, also once that is settled", async () => {
    await running();
    await broam.change("thread.label", { thread: { workspace: broam.box.id, thread: "steer" }, owner: "storefront", "whole-period": true });
    assert.equal((await report("steer", "a", CHECKOUT, 422)).error.code, "epic-not-this-thread");
    broam.reset();
    broam.clock.now = MONDAY + WEEK + HOUR;
    broam.read(0, broam.clock.now - MINUTE);
    await broam.broam.look();
    await broam.work(broam.clock.now + 2 * HOUR, { shop: 0.5 });
    await label("steer", CHECKOUT, "orchestration");
    assert.equal((await report("steer")).already, false);
  });

  test("a report that is sent again gets the same answer, also after a restart, and is told when a person has put the epic back", async () => {
    await running();
    const [first, second] = await Promise.all([report("steer"), report("steer")]);
    assert.deepEqual(second, first);
    await broam.restart();
    assert.deepEqual(await report("steer"), first);
    // Another workspace has report IDs of its own.
    const other = await new T3CodeStandIn("docs-box").start();
    broam.xolotl.keys.set("xol_docs", "agents/docs-box");
    const { token } = await broam.join(other, "xol_docs");
    assert.equal((await report("steer", "done", CHECKOUT, 404, token)).error.code, "unknown-thread");
    await other.stop();

    const [{ change }] = (await finished()) as [FinishedEpic];
    broam.clock.now += HOUR;
    await undo(change);
    assert.deepEqual(await report("steer"), { ...first, "put-back-at": at(broam.clock.now) });
    assert.deepEqual([(await budget(CHECKOUT))!.share, await finished()], [30, []]);
    // An agent does not finish it again, until a person has.
    assert.equal((await report("steer", "again", CHECKOUT, 409)).error.code, "epic-kept-open");
    const mine = randomUUID();
    await broam.change("epic.finish", { epic: CHECKOUT }, mine);
    assert.deepEqual([(await report("steer", "again")).finished.by, (await finished()).map(({ by, workspace }) => [by, workspace])], ["person", [["Ana Lee", null]]]);
    await undo(mine);
    assert.equal((await report("steer", "again", CHECKOUT, 409)).error.code, "epic-kept-open", "what the person undid leaves it as it was");
    await broam.change("budget.remove", { budget: CHECKOUT });
    await add("Checkout", 10, { owner: CHECKOUT });
    assert.equal((await report("steer", "again")).already, false, "a new budget ends that");
  });

  test("a person finishes an epic with one press, and only one that has something to end", async () => {
    await running();
    await estimate("docs/search-epic");
    const { revision } = (await page()).division;
    const ended = await broam.change("epic.finish", { epic: CHECKOUT });
    // It has the division as saved as well, like every change of it.
    const { division, ...told } = ended;
    assert.equal(division!.revision, revision + 1);
    assert.deepEqual(told, { "undo-until": at(MONDAY + 2 * WEEK), "counts-in": { id: "storefront", name: "Storefront" } });
    assert.deepEqual((await finished()).map(({ by, returned }) => [by, returned]), [["Ana Lee", { share: 30, exceptions: [] }]]);
    const now = (await page()).division.revision;
    assert.equal((await refusal("epic.finish", { epic: CHECKOUT, revision }))[0], "division-changed");
    assert.deepEqual(await refusal("epic.finish", { epic: CHECKOUT, revision: now }), ["not-found", "This epic is finished already."]);
    assert.equal((await refusal("epic.finish", { epic: "storefront/nothing", revision: now }))[0], "not-found");
    // A planned one has only its estimate.
    await broam.change("epic.finish", { epic: "docs/search-epic" });
    const after = await page();
    assert.deepEqual([after.planned, after.finished.map(({ name, returned }) => [name, returned?.share]), after.division.revision], [[], [["Checkout", undefined], ["Checkout", 30]], now], "it had no share, so the division is the same");
  });

  test("what a person had typed when a report came is refused once, and only when that gave a share back", async () => {
    await running();
    const { revision } = (await page()).division;
    await report("steer");
    const save = { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 40 }] };
    assert.equal((await refusal("shares.save", { ...save, revision }))[0], "division-changed");
    await broam.change("shares.save", save as never);
    assert.equal((await budget("storefront"))!.share, 40);
  });

  test("a finished epic takes no estimate and no ready mark, and new work in its name leaves it finished", async () => {
    await running();
    await report("steer");
    assert.deepEqual((await estimate(CHECKOUT, 409)).error, { code: "epic-finished", message: "Checkout is finished, so it takes no estimate. A person can open it again on the Budget page." });
    assert.equal((await refusal("ready.add", { item: { kind: "owner", owner: CHECKOUT } }))[0], "not-found");
    await broam.thread("new");
    await label("new", CHECKOUT);
    await broam.work(MONDAY + DAY + HOUR, { new: 1 });
    assert.deepEqual([(await finished()).length, (await page()).planned], [1, []]);
  });

  test("an epic keeps what it covers while its product's budget is renamed and edited, and an undo of something else is not in its way", async () => {
    await broam.thread("pay", { project: "pay" });
    await broam.thread("docs", { project: "docs" });
    await running();
    await broam.change("budget.edit", { budget: CHECKOUT, name: "Checkout", covers: [project("pay")] });
    const other = randomUUID();
    await broam.work(MONDAY + DAY + HOUR, { pay: 1 });
    await report("steer");
    await broam.change("budget.add", { budget: { name: "Docs", product: null, share: 10, covers: [] } }, other);
    await undo(other);

    await broam.change("budget.edit", { budget: "storefront", name: "Shop", covers: [project("shop"), project("docs")] });
    const covered = async (): Promise<unknown> => (await page()).workspaces[0]!.projects.map(({ id, "covered-by": by }) => [id, by]).sort();
    assert.deepEqual((await covered() as [string, string][]).filter(([id]) => ["docs", "pay", "shop"].includes(id)), [["docs", "storefront"], ["pay", CHECKOUT], ["shop", "storefront"]]);
    // Undone, it has all of it again, and one that a person moved to the product stays there.
    const [{ change }] = (await finished()) as [FinishedEpic];
    await undo(change);
    assert.ok((await usedOf(CHECKOUT)) > 5.5);
    await broam.change("epic.finish", { epic: CHECKOUT });
    await broam.change("budget.edit", { budget: "storefront", name: "Shop", covers: [project("shop"), project("docs"), project("pay")] });
    assert.deepEqual((await covered() as [string, string][]).find(([id]) => id === "pay"), ["pay", "storefront"]);
    await undo((await finished())[0]!.change);
    assert.deepEqual([(await covered() as [string, string][]).find(([id]) => id === "pay"), (await budget(CHECKOUT))!.share], [["pay", "storefront"], 30]);
  });

  test("the end is undone with everything that was there, until a week after the last reset that was known, whatever happened to its threads", async () => {
    await running();
    await broam.change("shares.save", { changes: [{ target: { kind: "budget", budget: CHECKOUT }, pool: CLAUDE, share: 20 }] });
    await estimate();
    await broam.change("ready.add", { item: { kind: "owner", owner: CHECKOUT } });
    const before = await page();
    await report("steer");
    await broam.change("ready.add", { item: { kind: "owner", owner: "docs" } });
    await label("shop", CHECKOUT);
    // A week later, and nearly another one.
    broam.reset();
    for (const hours of [1, WEEK / HOUR - 2]) {
      broam.clock.now = MONDAY + WEEK + hours * HOUR;
      broam.read(5, broam.clock.now - MINUTE);
      await broam.broam.look();
    }
    const [{ change, "undo-until": until }] = (await finished()) as [FinishedEpic];
    assert.equal(until, at(MONDAY + 2 * WEEK));
    await undo(change);
    const after = await page();
    const mine = ({ division: { budgets } }: Overview): unknown => budgets.map(({ id, name, share, pools }) => [id, name, share, pools[0]!.share]);
    assert.deepEqual(mine(after), mine(before));
    assert.deepEqual([(await budget(CHECKOUT))!.estimate!.tasks, after.ready.map(({ item }) => item.kind === "owner" && item.owner), after.finished], [24, ["docs", CHECKOUT], []], "its mark comes last");
    assert.deepEqual(await refusal("change.undo", { undo: change }), ["cannot-undo", "This is put back already."]);
  });

  test("an undo right after a reset leaves the week that is over as it was, settled or not", async () => {
    await running();
    await broam.work(MONDAY + WEEK - INTERVAL, {});
    await report("steer");
    broam.reset();
    broam.clock.now = MONDAY + WEEK + 2 * MINUTE;
    assert.equal(broam.settled().length, 0);
    await undo((await finished())[0]!.change);
    broam.read(0, broam.clock.now);
    await broam.work(MONDAY + WEEK + 2 * HOUR, { steer: 1 });
    const [week] = broam.settled();
    assert.deepEqual([...new Set(week!.charges.map(({ owner }) => owner))].sort(), ["storefront", CHECKOUT]);
    assert.ok((await usedOf(CHECKOUT)) > 0.9 && (await usedOf("storefront")) === 0);
  });

  test("the end cannot be undone once its time is over, once its share is gone, or once a budget has opened the epic", async () => {
    await running();
    await report("steer");
    const [{ change }] = (await finished()) as [FinishedEpic];
    await broam.change("budget.add", { budget: { name: "Returns", product: "storefront", share: 25, covers: [] } });
    const revision = (await page()).division.revision;
    assert.deepEqual(await refusal("change.undo", { undo: change }), ["cannot-undo", "It does not fit any more. Something newer took what it would need."]);
    assert.deepEqual([(await page()).division.revision, (await finished()).length], [revision, 1], "nothing of it was put back");

    const opened = randomUUID();
    await broam.change("budget.add", { budget: { name: "Checkout", product: "storefront", owner: CHECKOUT, share: 5, covers: [] } }, opened);
    assert.deepEqual([await finished(), await refusal("change.undo", { undo: change })], [[], ["cannot-undo", "This epic was opened again since."]]);
    // Without that budget it is finished again, and as before.
    await undo(opened);
    assert.deepEqual((await finished()).map((one) => one.change), [change]);

    broam.reset();
    for (const weeks of [1, 2]) {
      broam.clock.now = MONDAY + weeks * WEEK + HOUR;
      broam.read(1, broam.clock.now - MINUTE);
      await broam.broam.look();
    }
    assert.deepEqual([await finished(), await refusal("change.undo", { undo: change })], [[], ["cannot-undo", "The time in which this can be put back is over."]]);
    assert.equal((await report("steer")).already, false, "its report is known for good");
    assert.equal((await estimate(CHECKOUT, 409)).error.code, "epic-finished");
  });

  test("a line on the page is taken away for one end alone", async () => {
    await running();
    await report("steer");
    const [{ change: first }] = (await finished()) as [FinishedEpic];
    await undo(first);
    const second = randomUUID();
    await broam.change("epic.finish", { epic: CHECKOUT }, second);
    assert.equal((await refusal("epic.dismiss", { finish: first }))[0], "not-found", "an old page takes away no newer one");
    assert.equal((await finished()).length, 1);
    assert.equal((await broam.change("epic.dismiss", { finish: second }))["undo-until"], null);
    assert.deepEqual([await finished(), await budget(CHECKOUT)], [[], undefined], "it stays finished");
    assert.equal((await refusal("epic.dismiss", { finish: second }))[0], "not-found");
  });
});
