import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";

import type { Division, GateList, NewBudget, Slice } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

suite("budgets that lend each other, as people and agents meet it", () => {
  const serving = (work: (broam: Serving) => Promise<void>) => async (): Promise<void> => {
    const broam = await Serving.start();
    try {
      await work(broam);
    } finally {
      await broam.stop();
    }
  };
  const own = ({ budgets }: Division, id: string): Slice => budgets.find((budget) => budget.id === id)!.pools[0]!.own;
  const division = async (broam: Serving): Promise<Division> => (await broam.person("budgets", {})).division;
  /** Two budgets that cover a project each. Storefront passes its 20% in the middle of the week. */
  const twoBudgets = async (broam: Serving): Promise<void> => {
    await broam.thread("one");
    await broam.thread("two", { project: "docs" });
    const add = (name: string, share: number, project: string): Promise<unknown> => broam.change("budget.add", { budget: { name, product: null, share, covers: [{ kind: "project", workspace: broam.box.id, project }] } satisfies NewBudget });
    await add("Storefront", 20, "shop");
    await add("Docs", 30, "docs");
  };

  test("a budget goes on past its share, the page says from whom and until when, and a lender that needs its share ends it", serving(async (broam) => {
    await twoBudgets(broam);
    await broam.work(MONDAY + 3.5 * DAY, { one: 0.24, two: 0.1 });
    // Storefront used 20 and Docs 8. Docs has 22 left and Unassigned 40, and half of that is lent.
    await broam.work(MONDAY + 3.5 * DAY + 6 * HOUR, { one: 1, two: 0.1 });
    const page = await division(broam);
    const { state, loan, used, forecast, reasons } = own(page, "storefront");
    assert.deepEqual([state, reasons], ["open", []]);
    assert.ok(loan!.borrowed > 4 && Math.round((used - 20) * 10) === Math.round(loan!.borrowed * 10), JSON.stringify(loan));
    assert.deepEqual(loan!.from.map(({ budget }) => budget).sort(), ["docs", "unassigned"]);
    assert.equal(Math.round(loan!.from.reduce((sum, { lent }) => sum + lent, 0) * 10), Math.round(loan!.borrowed * 10));
    assert.deepEqual(loan!.from.map(({ budget, lent }) => own(page, budget).lent - lent), [0, 0]);
    assert.ok(loan!["open-now"] > 20 && loan!["by-the-reset"] >= loan!["open-now"], JSON.stringify(loan));
    // It lands beyond its share, and nobody else's forecast changes for it.
    assert.ok(forecast! > 40 && own(page, "docs").forecast! < 22, `${forecast}`);
    assert.ok(page.pools[0]!.forecast! <= 90);

    // Docs wakes up, and Unassigned is set to keep its share.
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    await broam.work(MONDAY + 4 * DAY, { one: 0, two: 1.5 });
    const after = await division(broam);
    assert.deepEqual([own(after, "storefront").state, own(after, "storefront").loan!["open-now"], own(after, "docs").state], ["closed", 0, "open"]);
    const { gates } = await broam.automation<GateList>("GET", "/v1/gates");
    const [gate] = gates;
    assert.deepEqual(gate!.reasons.map(({ text }) => text), ["Storefront has used its 20% rolling share"]);
    // By then what it used on the first day, and so its loan, is more than seven days ago.
    assert.ok(gate!.reopens!.about && Date.parse(gate!.reopens!.at) / 1000 > MONDAY + WEEK + DAY && Date.parse(gate!.reopens!.at) / 1000 < MONDAY + WEEK + 2 * DAY, JSON.stringify(gate!.reopens));

    // It lends again, and then enough comes together before the week ends.
    await broam.change("lending.save", { budget: "unassigned", lends: true });
    assert.equal(own(await division(broam), "storefront").state, "open");
  }));

  test("a person has a budget keep its share, Unassigned too, and puts that back", serving(async (broam) => {
    await twoBudgets(broam);
    await broam.work(MONDAY + 4 * DAY, { one: 0.23, two: 0.1 });
    const open = async (): Promise<readonly [string, boolean[]]> => {
      const page = await division(broam);
      return [own(page, "storefront").state, page.budgets.map(({ lends }) => lends)];
    };
    const before = await division(broam);
    assert.deepEqual(await open(), ["open", [true, true, true]]);
    const [first, second] = [randomUUID(), randomUUID()];
    const answer = await broam.change("lending.save", { budget: "docs", lends: false }, first);
    assert.equal(answer["undo-until"], "2027-03-05T09:10:00Z");
    assert.deepEqual(answer.division, await division(broam));
    await broam.change("lending.save", { budget: "unassigned", lends: false }, second);
    assert.deepEqual(await open(), ["closed", [true, false, false]]);
    // The same press again changes nothing, also when a newer one came in between.
    await broam.change("lending.save", { budget: "docs", lends: false }, first);
    await broam.change("change.undo", { undo: second });
    assert.deepEqual(await open(), ["open", [true, false, true]]);
    await broam.change("change.undo", { undo: first });
    assert.deepEqual(await division(broam), { ...before, revision: before.revision + 4 });

    const { refused } = await broam.asked("lending.save", { "change-id": randomUUID(), revision: (await broam.person("budgets", {})).division.revision, budget: "gone", lends: false });
    assert.equal(refused!.code, "not-found");
    // Whoever saved it last has it so, also when it was so already.
    const cannotUndo = { code: "cannot-undo", message: "Something newer changed the same." };
    const again = randomUUID();
    await broam.change("lending.save", { budget: "docs", lends: true }, again);
    await broam.change("lending.save", { budget: "docs", lends: true });
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: again })).refused, cannotUndo);
    // A budget that is made anew with the name of one that is gone lends like any other.
    await broam.change("lending.save", { budget: "docs", lends: false });
    await broam.change("budget.remove", { budget: "docs" });
    const add = randomUUID();
    await broam.change("budget.add", { budget: { name: "Docs", product: null, share: 30, covers: [] } }, add);
    assert.deepEqual((await open())[1], [true, true, true]);
    await broam.change("lending.save", { budget: "docs", lends: false });
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: add })).refused, cannotUndo);
  }));

  test("a share that would keep a new budget open is offered also when it could borrow, and a restart changes nothing about a loan", serving(async (broam) => {
    await broam.thread("one");
    await broam.work(MONDAY + 4 * DAY, { one: 0.25 });
    const budget = { name: "Storefront", product: null, share: 20, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget;
    const preview = await broam.person("budget.preview", { budget });
    assert.equal(own(preview.division, "storefront").state, "open");
    assert.deepEqual([preview.closes, preview.offers.length], [[], 1]);
    await broam.change("budget.add", { budget });
    await broam.work(MONDAY + 4 * DAY + HOUR, { one: 1 });
    const before = await division(broam);
    assert.ok(own(before, "storefront").loan!.from.length === 1);
    await broam.restart();
    assert.deepEqual(await division(broam), before);
  }));

  test("of many turns that a server shows at once, only those have a part of a loan that find something of it left", serving(async (broam) => {
    await twoBudgets(broam);
    await broam.work(MONDAY + 3.5 * DAY, { one: 0.24, two: 0.1 });
    await broam.work(MONDAY + 3.5 * DAY + 6 * HOUR, { one: 1, two: 0.1 });
    const open = own(await division(broam), "storefront").loan!["open-now"];
    // They began while Broam was stopped, and each is expected to use half a percent.
    await broam.halt();
    const turns = Math.ceil(open / 0.5) + 10;
    for (let index = 0; index < turns; index++) {
      const [at, model] = [broam.clock.now * 1000, { instance: "claudeAgent", model: "claude-opus-5-6" }];
      broam.box.threads.set(`turn-${index}`, { id: `turn-${index}`, project: "shop", model, runs: [{ id: `run-${index}`, status: "running", askedAt: at, startedAt: at, endedAt: null, model, conversation: `turn-${index}`, message: `message-${index}` }] });
    }
    await broam.restart();
    await until(async () => (await broam.person("threads", { threads: [{ workspace: broam.box.id, thread: `turn-${turns - 1}` }] })).threads.length === 1);
    await broam.halt();
    const store = broam.turns();
    const claims = store.claims().map(({ usd }) => usd! / 10);
    store.close();
    // The page rounds what is open to a tenth.
    assert.ok(claims.every((part) => Math.abs(part - 0.5) < 0.01) && claims.length >= Math.ceil((open - 0.05) / 0.5) && claims.length <= Math.ceil((open + 0.05) / 0.5), `${claims.length} of ${turns} turns share ${open}%: ${claims}`);
  }));

  /** Four days in which a thread of the workspace used 30% of Claude's week. */
  const fourDays = (serving: Serving): void => {
    const { xolotl: { reads, log }, clock, box } = serving;
    // The weeks of the others are next to nothing beside Claude's.
    serving.learnsAs = 0.1;
    const { now } = clock;
    const { resetsAt, ...window } = reads.shift()!.windows[0]!;
    const began = resetsAt! - WEEK;
    const read = (at: Seconds, percent: number): (typeof reads)[number] => ({ at, provider: "claude", windows: [{ ...window, used: percent, resetsAt }] });
    const hours = Math.floor((now - began) / HOUR) - 1;
    reads.unshift(...Array.from({ length: hours }, (_, hour) => read(began + hour * HOUR + MINUTE, Math.floor((30 * hour) / hours))));
    reads.push(read(now - 30, 30));
    for (let hour = 0; hour < hours; hour++) log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: 1 });
    box.setThread({ id: "old", project: "shop", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
  };

  test("a turn on a loan begins and sets its room aside, one that finds none is held, and goes on when enough is lent again", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const storefront = async (): Promise<Slice> => own((await serving.person("budgets", {})).division, "storefront");
    await until(async () => (await serving.broam.look(), (await storefront()).used > 28));
    // It has used 5 points more than its share, and Unassigned lends half of its 65.
    await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 25 }] });
    const before = await storefront();
    assert.equal(before.state, "open", JSON.stringify(before));

    desk.open("first", "claude-code");
    const run = desk.send("first", { requests: [20, 20], tool: 1500 });
    await until(() => desk.run("first", run).hasWorked === true);
    const during = await storefront();
    assert.equal(Math.round((before.loan!["open-now"] - during.loan!["open-now"]) * 10), 5, "half a percent is set aside for it");
    await desk.over("first", run);

    await serving.change("lending.save", { budget: "unassigned", lends: false });
    desk.open("second", "claude-code");
    const held = desk.send("second");
    assert.equal((await desk.over("second", held)).failure?.class, "usage_limit");
    await broam.isHeld("second");
    assert.deepEqual((await broam.held()).map(({ state, reasons, reopens }) => [state, reasons.map(({ text }) => text), reopens!.about]), [["waiting", ["Storefront has used its 25% rolling share"], true]]);
    await serving.change("lending.save", { budget: "unassigned", lends: true });
    await until(() => desk.story("second").at(-1) === "completed");
    assert.deepEqual([desk.story("second"), serving.said], [["refused", "completed"], []]);
  }, fourDays));
});
