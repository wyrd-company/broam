import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { ReadyEvent } from "../src/interface/v0-2/gate-events.generated.ts";
import type { AdmittedStart, ErrorAnswer, ReadyItem, StartAnswer, StartRequest } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { assertGateEvent } from "./definition-v0-2.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import type { Agent, Desk } from "./stand-ins/desk.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { until } from "./until.ts";

const CLAUDE = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const CODEX = { "provider-instance": "codex", model: "gpt-6.2-sol" } as const;
const OWNER = { kind: "owner", owner: "storefront" } as const;

/** Four days in which a thread of nobody's used 30% of Claude's week, so that more than a third of it would be left over. */
const fourDays = ({ xolotl: { reads, log }, clock, box }: Serving): void => {
  const { now } = clock;
  const { resetsAt, ...window } = reads.shift()!.windows[0]!;
  const began = resetsAt! - WEEK;
  const read = (at: Seconds, percent: number): (typeof reads)[number] => ({ at, provider: "claude", windows: [{ ...window, used: percent, resetsAt }] });
  const hours = Math.floor((now - began) / HOUR) - 1;
  reads.unshift(...Array.from({ length: hours }, (_, hour) => read(began + hour * HOUR + MINUTE, Math.floor((30 * hour) / hours))));
  reads.push(read(now - 30, 30));
  for (let hour = 0; hour < hours; hour++) log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: 1 });
  box.setThread({ id: "old", project: "docs", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
};

suite("ready work, from a person's mark to the work that a workspace begins", () => {
  let nats: NatsStandIn;
  const withNats = (work: (broam: Holding, desk: Desk) => Promise<void>, there: "there" | "away" | "not set" = "there"): (() => Promise<void>) =>
    Holding.with(async (broam, desk) => {
      const { serving } = broam;
      await until(async () => (await serving.broam.look(), (await serving.person("budgets", {})).division.pools[0]!.forecast !== null));
      // Its budget is used up, so that nothing of it may begin.
      await broam.close();
      await work(broam, desk);
    }, (serving) => {
      nats = new NatsStandIn();
      nats.isSilent = there === "away";
      [serving.eventRetryMs, serving.catchUpMs] = [20, 1500];
      if (there !== "not set") serving.events = nats;
      fourDays(serving);
    });
  const events = (): ReadyEvent[] => nats.stream.flatMap(({ event }) => (event.type === "broam.ready.released" ? [event as ReadyEvent] : []));
  const items = async ({ serving }: Holding): Promise<readonly ReadyItem[]> => (await serving.person("budgets", {})).ready;
  const later = async ({ serving }: Holding, seconds: Seconds): Promise<void> => {
    serving.clockOffset += seconds;
    // What the provider was read as is as old as before.
    const last = serving.xolotl.reads.findLast(({ provider }) => provider === "claude")!;
    serving.xolotl.reads.push({ ...last, at: serving.clock.now - 30 });
    await serving.broam.look();
  };
  /** What a workspace's handler asks when it has an event. */
  const asks = ({ "launch-id": launch, owner, item }: ReadyEvent, request = launch): StartRequest => ({ "request-id": request, "launch-id": launch, owner, "work-type": "building", models: [CODEX, CLAUDE], ...(item.kind === "workflow" ? { workflow: item.workflow } : {}) });
  const start = <Answer = AdmittedStart>({ serving }: Holding, body: StartRequest, status = 200, token = serving.token): Promise<Answer> => serving.automation<Answer>("POST", "/v1/starts", body, {}, status, token);
  /** Has T3 Code begin what a start allows. */
  const begin = async (desk: Desk, { "thread-id": thread, "message-id": message }: AdmittedStart, script = {}): Promise<string> => {
    desk.open(thread, "claude-code");
    return desk.send(thread, { messageId: message, ...script });
  };

  test("an announced reset releases ready work before the promotion ends, leaving the reserve whole", withNats(async (broam, desk) => {
    const { serving } = broam;
    const pool = "claude/7d";
    const at = (hours: number) => new Date((serving.clock.now + hours * HOUR) * 1000).toISOString();
    // All the measured pace belongs to Unassigned. Storefront has no share and can start only on a release.
    await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] });
    await serving.change("promotion.save", { pools: [pool], promotion: { factor: 4, until: at(4) } });
    await serving.change("ready.add", { item: OWNER, providers: ["claude"] });
    await serving.broam.look();
    const before = (await serving.person("budgets", {})).division;
    assert.equal(before.pools[0]!["above-reserve"], 0);
    assert.deepEqual(events(), []);
    await serving.change("reset.expect", { resets: [{ pool, at: at(2) }] });
    await until(() => events().length === 1);
    const after = (await serving.person("budgets", {})).division;
    assert.deepEqual(after.reserve, before.reserve);
    assert.ok(after.pools[0]!["above-reserve"]! > 2);
    const answer = await start(broam, asks(events()[0]!));
    assert.equal(answer.status, "admitted");
    const run = await begin(desk, answer, { requests: [10] });
    assert.equal((await desk.over(answer["thread-id"], run)).status, "completed");
  }));

  test("an owner's work is begun once by an event that comes twice, goes on past its budget, and is launched anew once that is done", withNats(async (broam, desk) => {
    const { serving } = broam;
    const id = randomUUID();
    const { item } = await serving.change("ready.add", { item: OWNER }, id);
    assert.deepEqual(await serving.change("ready.add", { item: OWNER }, id).then((one) => one.item), item, "the same press gives the same");
    assert.equal((await serving.asked("ready.add", { "change-id": randomUUID(), item: OWNER })).refused!.code, "ready-already");
    await until(() => events().length === 1);
    const [event] = events();
    assertGateEvent(event!);
    assert.deepEqual([event!.owner, event!.item], ["storefront", { kind: "owner" }]);
    assert.deepEqual((await items(broam)).map(({ name, state, release }) => [name, state, release!.pool, release!.amount, release!.used]), [["Storefront", "released", "claude/7d", 2, 0]]);

    // Codex has nothing that would be left over by what is known, so it is passed over.
    const [one, again] = [await start(broam, asks(event!)), await start(broam, asks(event!))];
    assert.deepEqual([one.status, one.model, again], ["admitted", CLAUDE, one]);
    const run = await begin(desk, one, { requests: [20, 20], tool: 3000 });
    await until(() => desk.run(one["thread-id"], run).hasWorked === true);
    await until(async () => (await items(broam))[0]!.state === "running");
    assert.equal((await serving.person("thread", { thread: { workspace: serving.box.id, thread: one["thread-id"] } })).release!.amount, 2);
    // What it starts itself is its owner's work too, and is set aside of what was released. After four of half a percent nothing is left of it.
    const own = (name: string): Promise<StartAnswer> => start<StartAnswer>(broam, { "request-id": name, owner: "storefront", "work-type": "building", models: [CLAUDE] });
    const answers = [];
    for (const name of ["task-1", "task-2", "task-3", "task-4", "task-5"]) answers.push((await own(name)).status);
    assert.deepEqual(answers, ["admitted", "admitted", "admitted", "waiting", "waiting"]);
    assert.equal((await desk.over(one["thread-id"], run)).status, "completed");
    assert.deepEqual(events().length, 1);
    assert.equal((await start<ErrorAnswer>(broam, asks(event!, "again"), 409)).error.code, "launch-over");

    // Ten minutes later nothing of it runs any more. More would still be left over, so the next launch follows, also after a restart.
    await serving.restart();
    await until(() => serving.box.isFollowed);
    await later(broam, MINUTE);
    await later(broam, 10 * MINUTE + 5);
    await until(() => events().length === 2);
    assert.notEqual(events()[1]!["launch-id"], event!["launch-id"]);
    const removal = randomUUID();
    await serving.change("ready.remove", { item }, removal);
    assert.deepEqual(await items(broam), []);
    assert.equal((await start<ErrorAnswer>(broam, asks(events()[1]!), 409)).error.code, "launch-over");
    await serving.change("change.undo", { undo: removal });
    assert.equal((await start(broam, asks(events()[1]!))).status, "admitted");
    assert.deepEqual(serving.said, []);
  }));

  test("a workflow begins in its own workspace alone, after a silent Broam, a refused command and an allowance that ended too soon, and is topped up while it runs", withNats(async (broam, desk) => {
    const { serving } = broam;
    const other = await broam.another("docs-box");
    await broam.close();
    const named = await start<StartAnswer>(broam, { "request-id": "first", owner: "storefront", "work-type": "building", workflow: "accessibility-pass", models: [CLAUDE] }, 200, other.token);
    assert.equal(named.status, "waiting");
    await serving.automation("DELETE", "/v1/starts/{start}", undefined, { start: named.start }, 204, other.token);
    await until(async () => (await serving.overview()).workflows.length === 1);
    assert.equal((await serving.asked("ready.add", { "change-id": randomUUID(), item: { kind: "workflow", workspace: serving.box.id, workflow: "accessibility-pass" } })).refused!.code, "not-found");
    await serving.change("ready.add", { item: { kind: "workflow", workspace: other.box.id, workflow: "accessibility-pass" }, providers: ["claude"] });
    await until(() => events().length === 1);
    const [event] = events();
    assert.deepEqual(event!.item, { kind: "workflow", workflow: "accessibility-pass", workspace: { id: other.box.id, name: "docs-box" } });
    // The workspace without the workflow takes nothing.
    assert.equal((await start<ErrorAnswer>(broam, asks(event!), 422)).error.code, "launch-mismatch");

    // Broam does not answer the other one, so its handler gives up. The item is released again after an hour, with the same launch.
    const { url } = serving.broam;
    await serving.halt();
    await assert.rejects(fetch(`${url}/v1/starts`, { method: "POST", body: JSON.stringify(asks(event!)) }));
    await serving.restart();
    await until(() => serving.box.isFollowed && other.box.isFollowed);
    await later(broam, 10 * MINUTE + 5);
    await until(async () => (await items(broam))[0]!.state === "not-picked-up");
    await later(broam, 50 * MINUTE);
    await until(() => events().length === 2);
    assert.deepEqual([events()[1]!["launch-id"], events()[1]!.id === event!.id], [event!["launch-id"], false]);

    const refused = await start(broam, asks(event!), 200, other.token);
    assert.deepEqual(await start(broam, asks(event!, `${event!["launch-id"]}-2`), 200, other.token), refused, "as long as that one can begin, there is no second");
    await serving.automation("DELETE", "/v1/starts/{start}", undefined, { start: refused.start }, 204, other.token);
    const again = await start(broam, asks(event!, `${event!["launch-id"]}-2`), 200, other.token);
    assert.equal(new Set([refused, again].map((one) => one["thread-id"])).size, 2, "T3 Code refused the first for good, so this one has IDs of its own");
    // What was released ends before the work begins, so its first turn is held like any other, and the next release has it go on.
    await later(broam, 10 * MINUTE + 5);
    const thread = again["thread-id"];
    const first = await begin(other.desk, again);
    assert.equal((await other.desk.over(thread, first)).failure?.class, "usage_limit");
    other.desk.onDispatchedScript = () => ({ requests: [20, 20], tool: 1200 });
    await later(broam, 50 * MINUTE);
    await until(async () => (await serving.person("thread", { thread: { workspace: other.box.id, thread } })).continued?.text === "It is ready work, and some of Claude's week would be left over");
    await until(() => other.desk.story(thread).at(-1) === "completed");
    assert.deepEqual([other.desk.story(thread), events().length], [["refused", "completed"], 2]);

    // It works on, and what it used is all that it was given.
    const run = other.desk.send(thread, { requests: [20, 20], tool: 3000 });
    await until(() => other.desk.run(thread, run).hasWorked === true);
    serving.xolotl.log.push({ at: serving.clock.now, client: "agents/docs-box", session: sessionDigest("claude-code", other.desk.conversation(thread)), price: 25 });
    await later(broam, INTERVAL + 30);
    // A new release is seen to be used at the look after the one that made it.
    await until(async () => (await items(broam))[0]!.state === "running");
    const [topped] = await items(broam);
    assert.deepEqual([topped!.state, topped!.release!.used, events().length], ["running", 0, 2]);
    assert.equal((await other.desk.over(thread, run)).status, "completed");
    await later(broam, MINUTE);
    await later(broam, 10 * MINUTE + 5);
    await until(async () => (await items(broam)).length === 0);
    await later(broam, 2 * HOUR);
    assert.equal(events().length, 2, "its work is done");
    assert.deepEqual(serving.said, []);
  }));

  test("a release has as many held threads go on as it can pay for, in the order in which they were held", withNats(async (broam, desk) => {
    const { serving } = broam;
    const names = ["one", "two", "three", "four", "five", "six"];
    for (const name of names) {
      desk.open(name, "claude-code");
      assert.equal((await desk.over(name, desk.send(name))).failure?.class, "usage_limit");
      await broam.isHeld(name);
    }
    await serving.change("ready.add", { item: OWNER });
    // Two points for work of half a point each.
    await until(() => names.filter((name) => desk.story(name).at(-1) === "completed").length === 4, 15_000);
    await sleep(6000);
    assert.deepEqual(names.map((name) => desk.story(name).at(-1)), ["completed", "completed", "completed", "completed", "refused", "refused"]);
    assert.deepEqual([events().length, serving.said], [0, []]);
  }));

  test("work whose workspace stops answering is launched nowhere else, also after a restart, until a person removes the workspace", withNats(async (broam) => {
    const { serving } = broam;
    const other = await broam.another("docs-box");
    await broam.close();
    await serving.change("ready.add", { item: OWNER });
    await until(() => events().length === 1);
    const one = await start(broam, asks(events()[0]!), 200, other.token);
    const tool = Promise.withResolvers<void>();
    const run = await begin(other.desk, one, { requests: [20, 20], tool: tool.promise });
    await until(async () => (await items(broam))[0]!.state === "running");
    assert.equal(other.desk.run(one["thread-id"], run).status, "running");

    // Its server goes, and the run may go on there.
    await other.box.stop();
    const waits = async (): Promise<unknown> => (await items(broam))[0]!["waits-for"];
    await until(async () => (await serving.broam.look(), (await waits()) !== null));
    assert.deepEqual(await waits(), { kind: "workspace", id: other.box.id, name: "docs-box" });
    await later(broam, 25 * MINUTE);
    await serving.restart();
    await until(async () => (await serving.broam.look(), (await waits()) !== null));
    await later(broam, 2 * HOUR);
    assert.equal(events().length, 1);

    await serving.change("workspace.remove", { workspace: other.box.id });
    await later(broam, 11 * MINUTE);
    await until(() => events().length === 2);
    assert.notEqual(events()[1]!["launch-id"], events()[0]!["launch-id"]);
    // What still works there ends before the test does.
    await other.box.start();
    tool.resolve();
    await other.desk.settle();
  }));

  /** Has this workspace be admitted for an owner's work, and stop with its workflow before the thread begins. A day later the work is offered again. */
  const leaves = async (broam: Holding): Promise<{ readonly first: AdmittedStart; readonly other: Awaited<ReturnType<Holding["another"]>>; readonly again: ReadyEvent }> => {
    const other = await broam.another("docs-box");
    await broam.close();
    await broam.serving.change("ready.add", { item: OWNER });
    await until(() => events().length === 1);
    const first = await start(broam, asks(events()[0]!));
    await broam.serving.box.stop();
    await later(broam, 10 * MINUTE + 5);
    await later(broam, 50 * MINUTE);
    await until(() => events().length === 2);
    assert.equal((await start<ErrorAnswer>(broam, asks(events()[1]!), 409, other.token)).error.code, "launch-taken", "it can still come back");
    await later(broam, 10 * MINUTE + 5);
    await later(broam, DAY - HOUR);
    await until(() => events().length === 3);
    assert.equal(events()[2]!["launch-id"], events()[0]!["launch-id"]);
    return { first, other, again: events()[2]! };
  };
  const returns = async ({ serving: { box } }: Holding): Promise<void> => {
    await box.start();
    await until(() => box.isFollowed, 20_000);
  };

  /** The same, and another workspace gets the work. Then it is back, and there is room for everything. */
  const comesBack = async (broam: Holding): Promise<{ readonly first: AdmittedStart; readonly second: AdmittedStart; readonly other: Awaited<ReturnType<Holding["another"]>>; readonly again: ReadyEvent }> => {
    const { first, other, again } = await leaves(broam);
    const second = await start(broam, asks(again), 200, other.token);
    assert.equal(second.status, "admitted");
    await returns(broam);
    await broam.open();
    return { first, second, other, again };
  };
  const giveBack = ({ serving }: Holding, one: AdmittedStart, token: string): Promise<void> => serving.automation("DELETE", "/v1/starts/{start}", undefined, { start: one.start }, 204, token);
  const sends = (desk: Desk, first: AdmittedStart, agent: Agent = "claude-code"): string => {
    desk.open(first["thread-id"], agent);
    return desk.send(first["thread-id"], { messageId: first["message-id"], requests: [20, 20] });
  };

  for (const agent of ["claude-code", "codex", "antigravity"] as const satisfies readonly Agent[]) {
    test(`work whose workspace went away before it began goes to another a day later, and the thread that ${agent} begins late is refused`, withNats(async (broam, desk) => {
      const { serving } = broam;
      const { first, second, other, again } = await comesBack(broam);
      assert.notEqual(second["message-id"], first["message-id"]);
      const thread = first["thread-id"];
      // Everything is looked at once more before its first request, and nothing blocks it by then but this.
      desk.onAfterHook = async (moment) => void (moment === "begin" && (await serving.broam.look()));
      const late = await desk.over(thread, sends(desk, first, agent));
      assert.equal(late.failure?.class, "usage_limit");
      // Codex says no more than that a limit was hit.
      if (agent !== "codex") assert.match(late.failure.message + (desk.said.get(late.id) ?? ""), /This ready work went to the workspace docs-box/u);
      assert.equal((await start<ErrorAnswer>(broam, asks(again), 409)).error.code, "launch-taken");

      // Neither Broam nor T3 Code goes on with it, and the work begins once.
      const canResume = agent !== "antigravity";
      if (canResume) await desk.over(thread, desk.resumeItself(thread));
      await sleep(6000);
      assert.deepEqual([desk.story(thread), await broam.heldNames()], [canResume ? ["refused", "refused"] : ["refused"], []]);
      const run = await begin(other.desk, second, { requests: [20, 20] });
      assert.equal((await other.desk.over(second["thread-id"], run)).status, "completed");
      assert.equal((await start<ErrorAnswer>(broam, asks(again), 409)).error.code, "launch-over");

      // What a person writes there is a turn like any other.
      assert.equal((await desk.over(thread, desk.send(thread, { requests: [20] }))).status, "completed");
    }));
  }

  test("a late thread is refused also when Broam starts again before its first request", withNats(async (broam, desk) => {
    const { serving } = broam;
    const { first } = await comesBack(broam);
    desk.onAfterHook = async (moment) => {
      if (moment !== "begin") return;
      desk.onAfterHook = undefined;
      await serving.restart();
      await until(() => serving.box.isFollowed);
      await serving.broam.look();
    };
    assert.equal((await desk.over(first["thread-id"], sends(desk, first))).failure?.class, "usage_limit");
    await sleep(6000);
    assert.deepEqual([desk.story(first["thread-id"]), await broam.heldNames()], [["refused"], []]);
  }));

  test("a late thread is refused also when Broam finds it under way as it connects to T3 Code, before its hook asks", withNats(async (broam, desk) => {
    const { serving } = broam;
    const { first } = await comesBack(broam);
    desk.onBeforeHook = async (moment) => {
      if (moment !== "begin") return;
      desk.onBeforeHook = undefined;
      await serving.restart();
      await until(() => serving.box.isFollowed);
      await serving.broam.look();
      await sleep(200);
    };
    assert.equal((await desk.over(first["thread-id"], sends(desk, first))).failure?.class, "usage_limit");
  }));

  for (const isRefused of [true, false]) test(`work that the second workspace gives back is offered again, ${isRefused ? "also after the late thread was refused" : "and a thread that begins only then is refused all the same"}`, withNats(async (broam, desk) => {
    const { serving } = broam;
    const { first, second, other, again } = await comesBack(broam);
    const isLate = async (): Promise<void> => void assert.equal((await desk.over(first["thread-id"], sends(desk, first))).failure?.class, "usage_limit");
    if (isRefused) await isLate();
    await giveBack(broam, second, other.token);
    if (!isRefused) await isLate();
    // T3 Code shows everything anew.
    await serving.restart();
    await until(() => serving.box.isFollowed && other.box.isFollowed);
    await serving.broam.look();
    await sleep(200);

    // The one that lost it can have it again, with other IDs, because T3 Code would not run the old command twice.
    await later(broam, HOUR + 10 * MINUTE + 5);
    await until(() => events().length === 4);
    assert.equal(events()[3]!["launch-id"], again["launch-id"]);
    const third = await start(broam, asks(events()[3]!));
    assert.deepEqual([third.status, third["request-id"], third["message-id"] === first["message-id"]], ["admitted", again["launch-id"], false]);
    assert.deepEqual(await start(broam, asks(events()[3]!)), third);
    const run = await begin(desk, third, { requests: [20, 20] });
    assert.equal((await desk.over(third["thread-id"], run)).status, "completed");
    assert.equal((await start<ErrorAnswer>(broam, asks(again), 409, other.token)).error.code, "launch-over");
  }));

  test("a thread that begins late is the one that counts while no other workspace has got its work", withNats(async (broam, desk) => {
    const { first, other, again } = await leaves(broam);
    await returns(broam);
    const run = await begin(desk, first, { requests: [20, 20] });
    assert.equal((await desk.over(first["thread-id"], run)).status, "completed", "it may use what was released");
    assert.equal((await start<ErrorAnswer>(broam, asks(again), 409, other.token)).error.code, "launch-over");
  }));

  const says = async (broam: Holding): Promise<unknown[]> => [(await broam.serving.person("budgets", {}))["events-stopped"], ...(await items(broam)).map((one) => [one.state, one["waits-for"]])];
  test("without NATS work that is held goes on, and it says that nothing can be launched once none is", withNats(async (broam, desk) => {
    desk.open("held", "claude-code");
    assert.equal((await desk.over("held", desk.send("held"))).failure?.class, "usage_limit");
    await broam.isHeld("held");
    const tool = Promise.withResolvers<void>();
    desk.onDispatchedScript = () => ({ requests: [20, 20], tool: tool.promise });
    await broam.serving.change("ready.add", { item: OWNER });
    await until(async () => (await items(broam))[0]!.state === "running");
    assert.deepEqual(await says(broam), [{ since: null }, ["running", null]]);
    tool.resolve();
    await until(() => desk.story("held").at(-1) === "completed");
    await until(async () => (await items(broam))[0]!["waits-for"] !== null);
    await later(broam, MINUTE);
    await later(broam, 10 * MINUTE + 5);
    assert.deepEqual(await says(broam), [{ since: null }, ["next", { kind: "events", since: null }]]);
  }, "not set"));

  test("while NATS is away it says since when, and is launched as soon as that is back", withNats(async (broam) => {
    const { serving } = broam;
    await serving.change("ready.add", { item: OWNER });
    await serving.broam.look();
    await later(broam, 5 * MINUTE);
    const [stopped, item] = await says(broam) as [{ since: string }, unknown];
    assert.ok(Date.parse(stopped.since) <= (serving.clock.now - 5 * MINUTE) * 1000, "it counts from the start");
    assert.deepEqual(item, ["next", { kind: "events", since: stopped.since }]);
    nats.isSilent = false;
    await until(() => events().length === 1);
    assert.deepEqual(await says(broam), [null, ["released", null]]);
  }, "away"));
});
