import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { ReadyEvent } from "../src/interface/v0-2/gate-events.generated.ts";
import type { AdmittedStart, Budget, EpicFinished, ErrorAnswer, StartAnswer, StartRequest } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { until } from "./until.ts";

const CLAUDE = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const CODEX = { "provider-instance": "codex", model: "gpt-6.2-sol" } as const;
const CHECKOUT = "storefront/checkout-epic";
/** US dollars that one percent of Claude's week takes. */
const TAKES = 4;

/** The first four days of Claude's week, in which a thread of nobody's used 20% of it. */
function fourDays({ xolotl: { reads, log }, clock, box }: Serving): void {
  const { now } = clock;
  const { resetsAt, ...window } = reads.shift()!.windows[0]!;
  const began = resetsAt! - WEEK;
  const hours = 80;
  const used = (hour: number): number => Math.floor((20 * hour) / hours);
  reads.unshift(...Array.from({ length: hours + 1 }, (_, hour) => ({ at: began + hour * HOUR + MINUTE, provider: "claude", windows: [{ ...window, used: used(hour), resetsAt }] })));
  reads.push({ at: now - 30, provider: "claude", windows: [{ ...window, used: 20, resetsAt }] });
  for (let hour = 0; hour < hours; hour++) log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: (20 / hours) * TAKES });
  box.setThread({ id: "old", project: "docs", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
}

suite("a week in which an epic ends", () => {
  let nats: NatsStandIn;
  test("its agent finishes it just before a reset, while its threads run, are held and wait, and a person undoes that the next morning", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const tool = Promise.withResolvers<void>();
    const [storefront, checkout] = ["storefront", CHECKOUT].map((id) => async (): Promise<Budget | undefined> => (await serving.person("budgets", {})).division.budgets.find((one) => one.id === id)) as [() => Promise<Budget | undefined>, () => Promise<Budget | undefined>];
    const claudeOf = (budget: Budget | undefined) => budget!.pools.find(({ pool }) => pool === "claude/7d")!.own;
    /** Lets time pass, in which threads use something of Claude's week. */
    const later = async (seconds: Seconds, uses: Record<string, number> = {}): Promise<void> => {
      const last = serving.xolotl.reads.findLast(({ provider }) => provider === "claude")!;
      const [window] = last.windows;
      const isNew = window!.resetsAt! <= serving.clock.now + seconds;
      for (const [thread, percent] of Object.entries(uses)) serving.xolotl.log.push({ at: serving.clock.now, client: "agents/build-box", session: sessionDigest("claude-code", desk.conversation(thread)), price: percent * TAKES });
      const more = Object.values(uses).reduce((sum, percent) => sum + percent, 0);
      serving.clockOffset += seconds;
      serving.xolotl.reads.push({ at: serving.clock.now - 30, provider: "claude", windows: [{ ...window!, used: (isNew ? 0 : window!.used) + more, resetsAt: window!.resetsAt! + (isNew ? WEEK : 0) }] });
      await serving.broam.look();
    };
    const label = (thread: string): Promise<unknown> => serving.automation("PUT", "/v1/threads/{thread}/label", { owner: CHECKOUT, "work-type": "building" }, { thread });
    const start = <Answer = StartAnswer>(id: string, rest: Partial<StartRequest>, status = 200): Promise<Answer> => serving.automation<Answer>("POST", "/v1/starts", { "request-id": id, owner: CHECKOUT, "work-type": "building", models: [CODEX], ...rest }, {}, status);
    const poll = <Answer = StartAnswer>({ start: id }: StartAnswer, status = 200): Promise<Answer> => serving.automation<Answer>("GET", "/v1/starts/{start}", undefined, { start: id }, status, serving.token, "?wait=50");

    try {
    // An epic that shows nothing on Codex.
    await broam.shareOn(null, 30);
    await serving.change("budget.add", { budget: { name: "Checkout", product: "storefront", owner: CHECKOUT, share: 4, exceptions: [{ pool: "codex/7d", share: 0 }], covers: [] } });
    const epicId = serving.budgetId(CHECKOUT);
    for (const name of ["steer", "build"]) desk.open(name, "claude-code");
    desk.open("review", "codex");
    await until(async () => (await serving.person("threads", { threads: ["steer", "build", "review"].map((thread) => ({ workspace: serving.box.id, thread })) })).threads.length === 3);
    for (const name of ["steer", "build", "review"]) await label(name);
    // Whose a conversation is follows from a turn of its thread.
    for (const name of ["steer", "build"]) assert.equal((await desk.over(name, desk.send(name))).status, "completed");
    // It takes a loan of what others leave.
    await later(INTERVAL, { steer: 3 });
    await later(2 * INTERVAL, { steer: 3 });
    const borrowed = claudeOf(await checkout());
    assert.ok(borrowed.loan !== null && borrowed.loan.borrowed > 1 && borrowed.share === 4, JSON.stringify(borrowed));

    // Then everybody keeps their share, so it is closed, and a person has it use what the week would leave over.
    for (const budget of ["unassigned", "storefront"]) await serving.change("lending.save", { budget, lends: false });
    await serving.automation("PUT", "/v1/owners/{product}/{epic}/estimate", { name: "Checkout", tasks: 24, "finished-tasks": 24, work: [{ provider: "claude", "work-type": "building", usd: 40, "finished-usd": 40 }] }, { product: "storefront", epic: "checkout-epic" }, 204);
    await later(DAY);
    await later(DAY);
    await later(DAY - 40 * MINUTE);
    assert.equal(claudeOf(await checkout()).state, "closed");
    await serving.change("ready.add", { item: { kind: "owner", owner: CHECKOUT } });
    await until(() => nats.stream.some(({ event }) => event.type === "broam.ready.released"));
    const { "launch-id": launch } = nats.stream.find(({ event }) => event.type === "broam.ready.released")!.event as ReadyEvent;

    // One thread runs on what was released, one is held, one start may begin, and two wait, one of them for the ready work.
    const run = desk.send("build", { requests: [20, 20], tool: tool.promise });
    await until(() => desk.run("build", run).hasWorked === true);
    // What a week would leave over is open to everybody now, so only Codex's short limit holds anything.
    await broam.fillShort("codex", true);
    await desk.over("review", desk.send("review"));
    await broam.isHeld("review");
    const admitted = await start<AdmittedStart>("task-23", { models: [CLAUDE] });
    const [waits, launched] = [await start("task-24", {}), await start("ready-1", { "launch-id": launch })];
    assert.deepEqual([admitted.status, waits.status, launched.status], ["admitted", "waiting", "waiting"]);
    const [goesOn, isOver] = [poll(waits), poll<ErrorAnswer>(launched, 409)];

    const before = await serving.overview();
    const answer = await serving.automation<EpicFinished>("POST", "/v1/owners/{product}/{epic}/finish", { "report-id": "checkout-done", thread: "steer" }, { product: "storefront", epic: "checkout-epic" });
    assert.deepEqual([answer.returned!.share, answer.returned!.exceptions.map(({ pool, share }) => [pool.id, share]), answer["counts-in"].name, answer.running, answer.waiting], [4, [["codex/7d", 0]], "Storefront", 1, 2]);

    // Nothing was stopped, and what waited goes on for the product once that has reset.
    await broam.fillShort("codex", false);
    assert.deepEqual([(await goesOn).status, (await isOver).error.code], ["admitted", "launch-over"]);
    await until(() => desk.story("review").at(-1) === "completed");
    assert.equal(desk.run("build", run).status, "running");
    assert.deepEqual(await start("task-23", { models: [CLAUDE] }), { ...admitted, budget: { id: "storefront", name: "Storefront" } }, "the same start, which counts in the product's budget now");
    const [after, own] = [await serving.overview(), claudeOf(await storefront())];
    assert.deepEqual([after.ready, after.planned, after.finished.length, await checkout()], [[], [], 1, undefined]);
    const [had, epic] = ["storefront", CHECKOUT].map((id) => claudeOf(before.division.budgets.find((one) => one.id === id)).used) as [number, number];
    assert.ok(epic > 5 && Math.abs(own.used - had - epic) < 0.2 && own.share === 30, JSON.stringify([own, had, epic]));
    assert.equal((await serving.person("thread", { thread: { workspace: serving.box.id, thread: "build" } })).release, null);

    // Its gates are gone for whoever follows them.
    await until(() => !nats.consumerState().has(epicId));
    assert.equal(nats.stream.filter(({ event }) => event.type === "broam.gate.removed" && "budget" in event && event.budget === epicId).length, 1);

    // The run ends in the new week, and another works there overnight. That is the product's until the morning.
    await later(30 * MINUTE);
    tool.resolve();
    assert.equal((await desk.over("build", run)).status, "completed");
    await later(20 * MINUTE);
    await later(2 * INTERVAL, { build: 2 });
    await later(8 * HOUR);
    const settled = serving.settled();
    assert.equal(settled.length, 1);
    assert.deepEqual([...new Set(settled[0]!.charges.map(({ owner }) => owner))].sort(), ["storefront", CHECKOUT], "a week that is over says whose it was");
    assert.ok(claudeOf(await storefront()).used > 1.8);

    const [{ change }] = (await serving.overview()).finished as unknown as [{ readonly change: string }];
    await serving.change("change.undo", { undo: change });
    const [again, morning] = [await checkout(), await serving.overview()];
    const sharesOf = (budget: Budget | undefined): unknown => [budget!.name, budget!.share, budget!.pools.map(({ pool, share }) => [pool, share]), budget!.estimate!.tasks];
    assert.deepEqual(sharesOf(again), sharesOf(before.division.budgets.find(({ id }) => id === CHECKOUT)));
    assert.ok(claudeOf(again).used > 1.8 && claudeOf(await storefront()).used < 0.2, "in the new week its use is its own again");
    // What it used in the last seven days is its own again too, which is more than its share.
    await until(() => nats.consumerState().get(epicId) === "closed");
    assert.deepEqual([morning.ready.map(({ name }) => name), morning.finished], [["Checkout"], []]);
    assert.deepEqual(serving.settled(), settled, "and the week that is over stays as it was");
    assert.equal((await serving.automation<ErrorAnswer>("POST", "/v1/owners/{product}/{epic}/finish", { "report-id": "checkout-done-2", thread: "steer" }, { product: "storefront", epic: "checkout-epic" }, 409)).error.code, "epic-kept-open");
    assert.deepEqual(serving.said, []);
    } finally {
      // What still works ends, also when something else went wrong.
      tool.resolve();
    }
  }, (serving) => {
    nats = new NatsStandIn();
    [serving.events, serving.eventRetryMs] = [nats, 20];
    // The weeks of the others are next to nothing beside Claude's.
    serving.learnsAs = 0.1;
    fourDays(serving);
  }));
});
