import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text as readStream } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { Holding } from "./holding.ts";
import { PROVIDERS_OWN } from "./stand-ins/desk.ts";
import type { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const GATED = ["claude-code", "codex"] as const;

suite("when Broam cannot tell, a turn goes ahead", { concurrency: 6 }, () => {
  for (const agent of AGENTS) {
    test(`a decision that comes late stops nothing in ${agent}`, Holding.with(async (broam, desk) => {
      const { xolotl, box, said } = broam.serving;
      desk.open("late", agent);
      await desk.over("late", desk.send("late"));
      await broam.close();
      if (agent === "codex") await until(() => broam.isOnHold("late", agent));
      if (agent === "codex") xolotl.holds.age(16_000);
      if (agent === "antigravity") box.delay = 2300;
      else xolotl.holds.delay = 2300;
      const began = Date.now();
      const run = desk.send("late", { requests: [20, 20], tool: 1200 });
      await until(() => desk.run("late", run).hasWorked === true);
      const waited = Date.now() - began;
      assert.ok(waited > 1400 && waited < 4000, `the hook waited ${waited} ms`);
      [box.delay, xolotl.holds.delay] = [0, 0];
      // Something reports back to the turn, and its hook asks again.
      await desk.steer("late");
      assert.equal((await desk.over("late", run)).status, "completed");
      assert.deepEqual(await broam.heldNames(), []);
      assert.ok(said.some((text) => text.startsWith("Turns: A turn of the thread late went ahead: ")), said.join("\n"));
      // The one after it is decided in time.
      assert.equal((await desk.over("late", desk.send("late"))).failure?.class, "usage_limit");
    }));

    test(`going on in ${agent} begins one run, whatever is lost on the way`, Holding.with(async (broam, desk) => {
      await broam.close();
      desk.open("lost", agent);
      await desk.over("lost", desk.send("lost"));
      await broam.isHeld("lost");
      const { box } = broam.serving;
      box.loses = "message";
      await broam.open();
      await until(() => broam.serving.said.some((text) => /The thread lost does not go on yet/u.test(text)));
      box.loses = "answer";
      await until(() => desk.dispatched.length > 0, 12_000);
      await broam.serving.restart();
      box.loses = null;
      await until(() => desk.story("lost").at(-1) === "completed");
      await sleep(300);
      assert.deepEqual([desk.story("lost"), desk.commands.size], [["refused", "completed"], 1]);
      assert.deepEqual(await broam.heldNames(), []);
    }));
  }

  test("a hold of Claude Code that an older gateway takes up after the hook went is taken off before the turn's next request", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    desk.open("late", "claude-code");
    // An older (< 0.9.5) gateway whose clock is behind looks at the hold only once the hook went and the turn's first request is through. Broam's local deadline still takes it off before the turn's next request.
    let isSeen = false;
    holds.after = () => until(() => desk.run("late", run).hasWorked === true && (isSeen || holds.held.length === 0), 12_000);
    const run = desk.send("late", { requests: [20, 20], tool: until(() => isSeen && holds.held.length === 0, 20_000) });
    await until(() => holds.held.length > 0, 12_000);
    isSeen = true;
    assert.equal((await desk.over("late", run)).status, "completed");
    assert.deepEqual(holds.held, []);
    assert.deepEqual(await broam.heldNames(), []);
    assert.ok(broam.serving.said.some((text) => text.includes("went ahead: Xolotl did not take up its hold in time")), broam.serving.said.join("\n"));
  }, (serving) => {
    serving.xolotl.holds.legacy = true;
    serving.xolotl.holds.behind = 60_000;
  }));

  test("with 200 ms Xolotl reply transit, a dropped suggestion 40 ms before each hook still holds all three Claude Code turns while a timed-out hook's turn completes", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    const dropSuggestionBeforeHook = async (conv: string): Promise<void> => {
      const ac = new AbortController();
      void fetch(`${broam.serving.xolotl.url}/claude/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer xol_box", "x-claude-code-session-id": conv, "x-takes": "2000" },
        signal: ac.signal,
      }).catch(() => undefined);
      await sleep(40);
      ac.abort();
    };
    // Three fresh Claude Code conversations, each with a dropped suggestion ~40 ms before its hook under 200 ms Xolotl reply transit (from startup): all three must be refused (429).
    for (let i = 1; i <= 3; i++) {
      const id = `suggest-slow-${i}`;
      desk.open(id, "claude-code");
      await dropSuggestionBeforeHook(desk.conversation(id, "claude-code"));
      const run = desk.send(id);
      assert.equal((await desk.over(id, run)).failure?.class, "usage_limit", `turn ${i} must be refused`);
    }
    // Now delay the hold past the hook's 2 s wait so the turn begins: Xolotl must not stop the turn in its middle.
    desk.open("timed-out-slow", "claude-code");
    holds.after = () => until(() => desk.run("timed-out-slow", timedOut).hasWorked === true, 12_000);
    const timedOut = desk.send("timed-out-slow", { requests: [20, 20], tool: 400 });
    assert.equal((await desk.over("timed-out-slow", timedOut)).status, "completed");
    assert.deepEqual(broam.asked("timed-out-slow", "claude-code"), ["answered", "answered"]);
  }, (serving) => {
    serving.xolotl.holds.restart(-25_000);
    serving.xolotl.holds.answersAfter = 200;
  }));

  test("Xolotl 0.9.5 whose clock is 60 seconds behind rejects a late hold of Claude Code itself", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    desk.open("skewed", "claude-code");
    // The gateway's clock is 60 s behind, yet Broam translated wait_until_ms and asked_at_ms onto Xolotl's clock, so Xolotl rejects the delayed hold itself.
    holds.after = () => until(() => desk.run("skewed", run).hasWorked === true, 12_000);
    const run = desk.send("skewed", { requests: [20, 20], tool: 400 });
    assert.equal((await desk.over("skewed", run)).status, "completed");
    assert.deepEqual(holds.held, []);
    assert.deepEqual(await broam.heldNames(), []);
    assert.ok(broam.serving.said.some((text) => /went ahead: (Xolotl did not take up its hold in time|another turn of its conversation had begun)/u.test(text)), broam.serving.said.join("\n"));
  }, (serving) => serving.xolotl.holds.restart(60_000)));

  test("Xolotl loses a hold of Claude Code right after its hook went, and does not take it up again in the middle of the turn", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    desk.open("lost", "claude-code");
    // The answer to the hook takes its time, so that Xolotl can start again before the first request.
    holds.answersAfter = 300;
    const run = desk.send("lost", { requests: [20, 20], tool: 400 });
    await until(() => holds.held.length > 0);
    holds.age(16_000);
    holds.answersAfter = 0;
    await until(() => desk.run("lost", run).hasWorked === true);
    // Another conversation is put on hold meanwhile, and the whole set goes out again.
    desk.open("other", "claude-code");
    await desk.over("other", desk.send("other"));
    assert.equal((await desk.over("lost", run)).status, "completed");
  }));

  test("a budget that closes while Xolotl lets a conversation go keeps its thread held", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    desk.open("waits", "codex");
    await desk.over("waits", desk.send("waits"));
    await broam.isHeld("waits");
    holds.delay = 700;
    await broam.open();
    await until(() => holds.sets.length > 0);
    await sleep(200);
    await broam.close();
    holds.delay = 0;
    await until(() => broam.isOnHold("waits", "codex"), 12_000);
    await sleep(500);
    assert.deepEqual([desk.story("waits"), desk.dispatched], [["refused"], []]);
    assert.deepEqual(await broam.heldNames(), ["waits"]);
    await broam.open();
    await until(() => desk.story("waits").join() === "refused,completed");
  }));

  for (const agent of GATED) {
    for (const isRestarted of [false, true]) test(`T3 Code resumes a thread of ${agent} before Broam does${isRestarted ? ", after it started again" : ""}, and its queue follows`, Holding.with(async (broam, desk) => {
      const { box } = broam.serving;
      await broam.close();
      desk.open("first", agent);
      const held = desk.send("first");
      const queued = desk.send("first");
      await desk.over("first", held);
      await broam.isHeld("first");
      if (isRestarted) desk.restart("first");
      // Broam has the conversation let go, and what it sends then is lost.
      box.loses = "message";
      await broam.open();
      await until(() => !broam.isOnHold("first", agent));
      const resumed = desk.resumeItself("first");
      assert.equal((await desk.over("first", resumed)).status, "completed");
      // T3 Code lets it follow by itself, unless it started again meanwhile.
      if (isRestarted) assert.equal(desk.run("first", queued).status, "queued");
      box.loses = null;
      assert.equal((await desk.over("first", queued)).status, "completed");
      await sleep(300);
      assert.deepEqual([...desk.commands.keys()], isRestarted ? [`broam:queue:${resumed}`] : [], "nothing is sent for the run that was resumed");
      assert.deepEqual(desk.story("first"), ["refused", "completed", "completed"]);
      await broam.isHeld("first", false);
    }));

    test(`a limit of the provider's own is no refusal of Broam's in ${agent}, right after one that was`, Holding.with(async (broam, desk) => {
      await broam.close();
      desk.open("both", agent);
      const held = desk.send("both");
      const queued = desk.send("both", { isLimited: true });
      await desk.over("both", held);
      await broam.isHeld("both");
      await broam.open();
      assert.equal((await desk.over("both", queued)).failure?.class, "usage_limit");
      await sleep(6000);
      assert.deepEqual(desk.story("both"), ["refused", "completed", "refused"]);
      assert.deepEqual([...desk.commands.keys()], [`broam:resume:${held}`]);
      assert.deepEqual(await broam.heldNames(), []);
    }));
  }

  for (const [how, isLost] of [["the answer about the thread is on its way", false], ["the connection to T3 Code is gone", true]] as const) {
    test(`Broam sends nothing after a run when a person has gone on while ${how}`, Holding.with(async (broam, desk) => {
      const { box } = broam.serving;
      await broam.close();
      desk.open("person", "antigravity");
      const held = desk.send("person");
      await desk.over("person", held);
      await broam.isHeld("person");
      // T3 Code says how the thread stands, and a person goes on with it before that arrives.
      const [read, arrives] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let reads = 0;
      box.onRead = () => (++reads === 2 ? (read.resolve(), arrives.promise) : undefined);
      await broam.open();
      await read.promise;
      if (isLost) box.disconnect();
      await desk.over("person", desk.send("person"));
      if (!isLost) await sleep(50);
      arrives.resolve();
      await sleep(7000);
      assert.deepEqual([desk.story("person"), [...desk.commands.keys()]], [["refused", "completed"], []]);
      assert.deepEqual(await broam.heldNames(), []);
    }));

    test(`Broam lets no queue go when a person has gone on while ${how}`, Holding.with(async (broam, desk) => {
      const { box } = broam.serving;
      await broam.close();
      desk.open("person", "codex");
      const held = desk.send("person");
      desk.send("person");
      await desk.over("person", held);
      await broam.isHeld("person");
      desk.restart("person");
      const read = Promise.withResolvers<void>();
      const arrives = Promise.withResolvers<void>();
      await broam.serving.halt();
      broam.serving.xolotl.holds.age(16_000);
      const resumed = desk.resumeItself("person");
      await desk.over("person", resumed);
      await broam.serving.restart();
      await broam.isHeld("person");
      box.onRead = () => (read.resolve(), arrives.promise);
      await broam.open();
      await read.promise;
      if (isLost) box.disconnect();
      // What a person sends lets the queue go as well, and T3 Code runs both.
      const theirs = desk.send("person");
      await desk.over("person", theirs);
      await until(() => desk.story("person").join() === "refused,completed,completed,completed");
      if (!isLost) await sleep(50);
      arrives.resolve();
      box.onRead = () => undefined;
      await sleep(7000);
      assert.deepEqual([...desk.commands.keys()], []);
      await broam.isHeld("person", false);
    }));
  }

  for (const [how, does] of [["is closed", (box: T3CodeStandIn) => box.stop()], ["answers too late", (box: T3CodeStandIn) => void (box.readTakes = () => [0, 2150])]] as const) {
    test(`a held thread goes on at once although the computer of an older one ${how}`, Holding.with(async (broam, desk) => {
      const laptop = await broam.another("laptop");
      await broam.close();
      laptop.desk.open("older", "antigravity");
      await laptop.desk.over("older", laptop.desk.send("older"));
      await broam.isHeld("older");
      desk.open("healthy", "claude-code");
      await desk.over("healthy", desk.send("healthy"));
      await broam.isHeld("healthy");
      await does(laptop.box);
      await broam.open();
      await until(() => desk.story("healthy").at(-1) === "completed", 4000);
      if (how === "is closed") await laptop.box.start();
      laptop.box.readTakes = () => [0, 0];
      // The connection comes back, and then the next round.
      await until(() => laptop.desk.story("older").at(-1) === "completed", 15_000);
    }));
  }

  test("a held thread whose answers come too late keeps the next one waiting for three looks and no more", Holding.with(async (broam, desk) => {
    const { box } = broam.serving;
    await broam.close();
    for (const id of ["late", "next"]) {
      desk.open(id, "antigravity");
      await desk.over(id, desk.send(id));
      await broam.isHeld(id);
    }
    box.readTakes = (thread) => [0, thread === "late" ? 2150 : 0];
    await broam.open();
    await until(() => desk.story("next").at(-1) === "completed", 8000);
    assert.deepEqual(desk.story("late"), ["refused"]);
    box.readTakes = () => [0, 0];
    await until(() => desk.story("late").at(-1) === "completed", 12_000);
  }));

  test("T3 Code tries to resume an Antigravity thread, which needs a message, and Broam still goes on with it", Holding.with(async (broam, desk) => {
    await broam.close();
    desk.open("needs", "antigravity");
    await desk.over("needs", desk.send("needs"));
    await broam.isHeld("needs");
    const tried = desk.resumeItself("needs");
    assert.equal((await desk.over("needs", tried)).status, "failed");
    // It is no longer held while Broam has not looked at that one.
    await sleep(200);
    await broam.isHeld("needs");
    await broam.open();
    await until(() => desk.story("needs").at(-1) === "completed");
    assert.deepEqual([...desk.commands.keys()], [`broam:message:${tried}`]);
  }));

  for (const agent of GATED) {
    test(`the queue of a thread of ${agent} waits for the budget as well, when T3 Code started again and resumed the thread by itself`, Holding.with(async (broam, desk) => {
      const { holds } = broam.serving.xolotl;
      await broam.close();
      desk.open("queue", agent);
      const held = desk.send("queue");
      const queued = desk.send("queue");
      await desk.over("queue", held);
      await broam.isHeld("queue");
      await broam.serving.halt();
      holds.age(16_000);
      desk.restart("queue");
      assert.equal((await desk.over("queue", desk.resumeItself("queue"))).status, "completed");
      await broam.serving.restart();
      // The budget is still closed. What waits for it is on the page.
      await broam.isHeld("queue");
      await sleep(1000);
      assert.deepEqual([desk.dispatched, desk.run("queue", queued).status], [[], "queued"]);
      await broam.serving.restart();
      await broam.isHeld("queue");
      assert.deepEqual(desk.dispatched, []);
      await broam.open();
      await until(() => desk.story("queue").join() === "refused,completed,completed");
      assert.equal(desk.dispatched.length, 1);
      await broam.isHeld("queue", false);
    }));

    test(`a run of ${agent} that met its provider's limit behind one that was refused is left alone, however late T3 Code tells of both`, Holding.with(async (broam, desk) => {
      await broam.close();
      desk.open("after", agent);
      const held = desk.send("after");
      desk.send("after", { isLimited: true });
      broam.serving.box.listTakes = () => 1500;
      await desk.over("after", held);
      await broam.isHeld("after");
      await broam.open();
      await until(() => desk.story("after").length === 3);
      await sleep(7000);
      assert.deepEqual([desk.story("after"), [...desk.commands.keys()]], [["refused", "completed", "refused"], [`broam:resume:${held}`]]);
      assert.deepEqual(await broam.heldNames(), []);
    }));
  }

  test("a continuation that Codex begins without its hook and that is refused goes on, however late T3 Code tells of it", Holding.with(async (broam, desk) => {
    const { box, xolotl } = broam.serving;
    await broam.close();
    desk.open("retry", "codex");
    await desk.over("retry", desk.send("retry"));
    await broam.isHeld("retry");
    box.listTakes = () => 1500;
    const retry = desk.resume("retry");
    assert.equal((await desk.over("retry", retry)).failure?.class, "usage_limit");
    await broam.open();
    await until(() => xolotl.holds.held.length === 0);
    await until(() => desk.story("retry").join() === "refused,refused,completed", 10_000);
    assert.deepEqual([...desk.commands.keys()], [`broam:resume:${retry}`]);
  }));

  test("a turn that is let through in doubt while its conversation is still on hold is Broam's refusal", Holding.with(async (broam, desk) => {
    const { box } = broam.serving;
    await broam.close();
    desk.open("doubt", "claude-code");
    await desk.over("doubt", desk.send("doubt"));
    await broam.isHeld("doubt");
    box.delay = 2300;
    const run = desk.send("doubt");
    assert.equal((await desk.over("doubt", run)).failure?.class, "usage_limit");
    box.delay = 0;
    await broam.isHeld("doubt");
    await broam.open();
    await until(() => desk.story("doubt").join() === "refused,refused,completed");
    assert.deepEqual([...desk.commands.keys()], [`broam:resume:${run}`]);
  }));

  test("Broam ends after Xolotl had a hold and before it knows that, and is away for longer than the hold", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    desk.open("lost", "claude-code");
    holds.answersAfter = 4000;
    const run = desk.send("lost");
    await until(() => holds.held.length > 0);
    await broam.serving.halt();
    assert.equal((await desk.over("lost", run)).failure?.class, "usage_limit");
    // Sixteen seconds go by for the gateway.
    holds.age(16_000);
    [holds.answersAfter, holds.behind] = [0, -16_000];
    await broam.serving.restart();
    await broam.isHeld("lost");
    await broam.open();
    await until(() => desk.story("lost").join() === "refused,completed");
    assert.deepEqual([...desk.commands.keys()], [`broam:resume:${run}`]);
  }));

  test("Broam stops, and everything that it held is free 15 seconds later", Holding.with(async (broam, desk) => {
    const { xolotl } = broam.serving;
    desk.open("idle", "codex");
    await desk.over("idle", desk.send("idle"));
    await broam.close();
    for (const agent of GATED) desk.open(agent, agent);
    for (const agent of GATED) await desk.over(agent, desk.send(agent));
    await until(() => broam.isOnHold("idle", "codex"));
    await broam.serving.halt();
    xolotl.holds.age(2000);
    for (const id of [...GATED, "idle"]) assert.equal((await desk.over(id, desk.send(id))).failure?.class, "usage_limit", id);
    desk.open("new", "claude-code");
    assert.equal((await desk.over("new", desk.send("new"))).status, "completed", "nothing new is refused");
    xolotl.holds.age(14_000);
    for (const id of [...GATED, "idle"]) assert.equal((await desk.over(id, desk.send(id))).status, "completed", id);
    // Turns that began while it was away are left alone when it is back, and the next ones are decided.
    const long = desk.send("claude-code", { requests: [20, 20], tool: 1500 });
    await broam.serving.restart();
    await until(() => broam.isOnHold("idle", "codex"));
    await desk.steer("claude-code");
    assert.equal((await desk.over("claude-code", long)).status, "completed");
    assert.equal((await desk.over("claude-code", desk.send("claude-code"))).failure?.class, "usage_limit");
  }));

  test("a restart ends no hold and forgets no thread that is held", Holding.with(async (broam, desk) => {
    await broam.close();
    for (const agent of AGENTS) desk.open(agent, agent);
    for (const agent of AGENTS) await desk.over(agent, desk.send(agent));
    await until(async () => (await broam.heldNames()).length === 3);
    // Nobody knows when a budget without a share opens, and 0.2 says a day from now for that.
    const held = async (): Promise<unknown> => (await broam.held()).map(({ reopens: _, ...one }) => one);
    const before = await held();
    await broam.serving.restart();
    await until(async () => (await broam.heldNames()).length === 3);
    assert.deepEqual(await held(), before);
    assert.ok(GATED.every((agent) => broam.isOnHold(agent, agent)));
    await broam.open();
    await until(() => AGENTS.every((agent) => desk.story(agent).join() === "refused,completed"));
  }));

  test("T3 Code does not answer", Holding.with(async (broam, desk) => {
    desk.open("one", "claude-code");
    await desk.over("one", desk.send("one"));
    await broam.close();
    broam.serving.box.delay = 5000;
    const run = desk.send("one");
    assert.equal((await desk.over("one", run)).status, "completed");
    assert.ok(broam.serving.said.some((text) => /The turn|A turn of the thread one went ahead: T3 Code did not say which run it was/u.test(text)), broam.serving.said.join("\n"));
  }));

  test("Xolotl does not answer, and nothing is held until it does", Holding.with(async (broam, desk) => {
    const { xolotl, said } = broam.serving;
    desk.open("idle", "codex");
    await desk.over("idle", desk.send("idle"));
    await broam.close();
    await until(() => broam.isOnHold("idle", "codex"));
    xolotl.isSilent = true;
    xolotl.holds.age(15_000);
    for (const [id, agent] of [["idle", "codex"], ["new", "claude-code"]] as const) {
      if (id === "new") desk.open(id, agent);
      assert.equal((await desk.over(id, desk.send(id))).status, "completed", id);
    }
    await until(() => said.some((text) => text.startsWith("Holds: No conversation is on hold.")));
    xolotl.isSilent = false;
    await until(() => broam.isOnHold("idle", "codex"), 12_000);
    assert.equal(broam.isOnHold("new", "claude-code"), false);
    assert.deepEqual(await broam.heldNames(), []);
  }));

  test("a limit of the provider's own is tried once more where a hold can have been the reason, and then left alone", Holding.with(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    for (const agent of GATED) desk.limited.add(agent);
    // The hold comes when the hook has let the turn go, which meets its provider before that.
    holds.takes = () => [1600, 0];
    const runs = GATED.map((agent) => (desk.open(agent, agent), desk.send(agent)));
    for (const [index, agent] of GATED.entries()) assert.equal((await desk.over(agent, runs[index]!)).failure?.message, PROVIDERS_OWN);
    for (const agent of GATED) await broam.isHeld(agent);
    holds.takes = () => [0, 0];
    await broam.open();
    for (const agent of GATED) await until(() => desk.story(agent).length === 2);
    await sleep(7000);
    assert.deepEqual(GATED.map((agent) => desk.story(agent).join()), GATED.map(() => "refused,refused"));
    assert.deepEqual([[...desk.commands.keys()].sort(), await broam.heldNames()], [runs.map((run) => `broam:resume:${run}`).sort(), []]);
  }));

  test("Broam knows its own refusal, and leaves the provider's alone", Holding.with(async (broam, desk) => {
    for (const agent of GATED) desk.open(agent, agent);
    for (const agent of GATED) await desk.over(agent, desk.send(agent));
    desk.open("limited", "codex");
    await desk.over("limited", desk.send("limited", { isLimited: true }));
    desk.open("also", "claude-code");
    await desk.over("also", desk.send("also", { isLimited: true }));
    await broam.close();
    for (const agent of GATED) await desk.over(agent, desk.send(agent));
    // These begin while Broam is away, and no hook reaches it.
    await broam.serving.halt();
    const refused = [];
    for (const agent of GATED) refused.push(desk.send(agent));
    for (const [index, agent] of GATED.entries()) assert.equal((await desk.over(agent, refused[index]!)).failure?.class, "usage_limit");
    await broam.serving.restart();
    await until(async () => (await broam.heldNames()).length === 2);
    await broam.open();
    await until(() => GATED.every((agent) => desk.story(agent).at(-1) === "completed"));
    assert.deepEqual(desk.dispatched.map(({ manualContinuationOfRunId }) => manualContinuationOfRunId).sort(), refused.sort());
    assert.deepEqual([desk.story("limited"), desk.story("also")], [["refused"], ["refused"]]);
  }));

  test("a Codex turn that compacted before its hook goes on", Holding.with(async (broam, desk) => {
    desk.open("compacts", "codex");
    await desk.over("compacts", desk.send("compacts"));
    broam.serving.xolotl.holds.delay = 400;
    await broam.close();
    // The conversation is not on hold yet when the turn begins.
    const run = desk.send("compacts", { compacts: true });
    await sleep(150);
    broam.serving.xolotl.holds.delay = 0;
    const { status } = await desk.over("compacts", run);
    assert.equal(status, "completed");
    await until(() => broam.isOnHold("compacts", "codex"));
    assert.deepEqual(await broam.heldNames(), []);
  }));

  test("a Codex conversation that T3 Code knows late is held, and one that it does not know is let through", Holding.with(async (broam, desk) => {
    await broam.close();
    desk.learnsLate = 700;
    desk.open("new", "codex");
    const run = desk.send("new");
    assert.equal((await desk.over("new", run)).failure?.class, "usage_limit");
    const fork = { "coding-agent": "codex", conversation: randomUUID(), model: "gpt-6.2-sol", "waits-for": 2000 };
    const began = Date.now();
    assert.deepEqual(await broam.serving.automation("POST", "/v1/turns", fork), { action: "begin" });
    assert.ok(Date.now() - began < 1000);
  }));

  test("a thread that was archived does not go on, and its conversation is free", Holding.with(async (broam, desk) => {
    await broam.close();
    desk.open("gone", "codex");
    await desk.over("gone", desk.send("gone"));
    await broam.isHeld("gone");
    desk.archive("gone");
    await broam.isHeld("gone", false);
    await until(() => !broam.isOnHold("gone", "codex"));
    await broam.open();
    await sleep(300);
    assert.deepEqual(desk.dispatched, []);
  }));

  test("a continuation that T3 Code refuses is followed by one message, and by nothing when that is refused too", Holding.with(async (broam, desk) => {
    const { box } = broam.serving;
    await broam.close();
    for (const id of ["message", "nothing"]) {
      desk.open(id, "claude-code");
      await desk.over(id, desk.send(id));
      await broam.isHeld(id);
    }
    const take = box.onDispatch;
    const sent: string[] = [];
    box.onDispatch = (one) => {
      sent.push(one.commandId.split(":")[1]!);
      return one.manualContinuationOfRunId !== undefined || one.threadId === "nothing" ? "This thread can no longer be resumed from that run." : take(one);
    };
    await broam.open();
    await until(() => desk.story("message").at(-1) === "completed");
    await until(() => broam.serving.said.some((text) => /T3 Code does not go on with the thread nothing/u.test(text)));
    await sleep(5500);
    assert.deepEqual(sent, ["resume", "message", "resume", "message"]);
  }));
});

suite("when Broam's wall clock steps during a hook read", () => {
  test("a 10-second backward wall-clock step during T3 Code's read does not move asked_at_ms or wait_until_ms into Xolotl's future", Holding.with(async (broam, desk) => {
    const { box, xolotl: { holds } } = broam.serving;
    const realDateNow = Date.now;
    let wallShift = 0;
    Date.now = () => realDateNow() + wallShift;
    try {
      await broam.close();
      // 1. A timely hook still holds cleanly even when Broam's wall clock steps 10 s back during T3 Code's read (proving HTTP arrival is monotonic).
      desk.open("wall-step-held", "claude-code");
      box.onRead = async (thread) => {
        if (thread === "wall-step-held") wallShift = -10_000;
      };
      const heldRun = desk.send("wall-step-held");
      assert.equal((await desk.over("wall-step-held", heldRun)).failure?.class, "usage_limit");

      // 2. Reviewer's exact probe: step Broam 10 s back during T3 Code's read and deliver the hold after the hook's 2 s and first request -> both requests get 200.
      wallShift = 0;
      desk.open("wall-step", "claude-code");
      box.onRead = async (thread) => {
        if (thread === "wall-step") wallShift = -10_000;
      };
      holds.after = () => until(() => desk.run("wall-step", run).hasWorked === true, 12_000);
      const run = desk.send("wall-step", { requests: [20, 20], tool: 400 });
      assert.equal((await desk.over("wall-step", run)).status, "completed");
      assert.deepEqual(broam.asked("wall-step", "claude-code"), ["answered", "answered"]);
      assert.equal(broam.isOnHold("wall-step", "claude-code"), false);

      // 3. Round 2 r5093777885 probe: Codex compacts before its hook, hook arrives, Broam's wall clock steps -10 s during T3 Code's read while the first sighting arrives late -> quiet_since_ms stays before compaction, Xolotl returns busy, and all turn requests get 200.
      wallShift = 0;
      holds.after = () => Promise.resolve();
      box.onRead = () => undefined;
      await broam.open();
      desk.open("codex-compacts-step", "codex");
      const warm = desk.send("codex-compacts-step", { requests: [20], tool: 300 });
      await until(() => desk.run("codex-compacts-step", warm).hasWorked === true);
      await broam.close();
      // Delay T3 Code's list notifications so Turn 2's first sighting arrives ONLY after the -10 s wall step during box.onRead,
      // and give the hook an 80 ms startup gap after compaction so a shifted arrival-time quiet_since_ms lands well after compaction.
      box.listTakes = () => 260;
      await desk.over("codex-compacts-step", warm);
      desk.startsFor = 80;
      box.onRead = async (thread) => {
        if (thread === "codex-compacts-step") {
          wallShift = -10_000;
          await sleep(320);
        }
      };
      const codexRun = desk.send("codex-compacts-step", { compacts: true, requests: [20, 20], tool: 250 });
      assert.equal((await desk.over("codex-compacts-step", codexRun)).status, "completed");
      assert.deepEqual(broam.asked("codex-compacts-step", "codex"), ["answered", "answered", "answered", "answered"]);
      assert.equal(broam.isOnHold("codex-compacts-step", "codex"), false);
      desk.startsFor = 0;
      box.listTakes = () => 0;
    } finally {
      Date.now = realDateNow;
    }
  }, (serving) => serving.xolotl.holds.restart(-25_000)));
});

suite("when a proxy spoils a hook answer after Broam has acted", () => {
  test("round 2 r5093779127: real broam-hook waits out its 2 s on 502 after forwarding to Broam, so a delayed hold never stops a Claude Code turn mid-turn", Holding.withCommand(async (broam, desk) => {
    const { holds } = broam.serving.xolotl;
    await broam.close();
    const proxy = createServer(async (req, res) => {
      const body = await readStream(req);
      const beforeSets = holds.sets.length;
      const upstream = fetch(`${broam.serving.broam.url}${req.url}`, {
        method: req.method ?? "POST",
        headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(req.headers.authorization === undefined ? {} : { authorization: req.headers.authorization }) },
        body,
      });
      upstream.catch(() => undefined);
      // Wait until Broam has forwarded the hold request to Xolotl, then immediately fail the hook with 502.
      await until(() => holds.sets.length > beforeSets, 3000);
      res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      desk.asksElsewhere.set("claude-code", proxyUrl);
      // Delay Xolotl applying the hold by 300 ms: if broam-hook exited early on 502, request 1 would land at ~70 ms (< asked_at_ms = 500 ms -> 200) and request 2 would hit the hold (429 mid-turn!).
      holds.after = () => sleep(300);
      desk.open("proxy-502", "claude-code");
      const began = performance.now();
      const run = desk.send("proxy-502", { requests: [20, 20], tool: 400 });
      const done = await desk.over("proxy-502", run);
      const elapsed = performance.now() - began;
      // The real hook waited out its 2 s despite the early 502, so request 1 met the hold cleanly (429) and never ran mid-turn.
      assert.ok(elapsed >= 1900, `expected hook to wait out 2 s on 502, elapsed ${elapsed} ms`);
      assert.equal(done.failure?.class, "usage_limit");
      assert.equal(done.hasWorked, undefined);
      assert.deepEqual(broam.asked("proxy-502", "claude-code"), ["refused"]);
    } finally {
      desk.asksElsewhere.delete("claude-code");
      proxy.closeAllConnections();
      proxy.close();
      await once(proxy, "close");
    }
  }));
});

suite("when a T3 Code connection is lost during a hook", () => {
  test("a held turn stays held after one lost connection, for both a known Claude thread and an unidentified Codex thread", Holding.with(async (broam, desk) => {
    const { box, said } = broam.serving;
    await broam.close();

    // 1. Known Claude Code thread: one lost connection retries and holds the turn.
    desk.open("known-claude", "claude-code");
    let claudeHits = 0;
    let claudeBeginHits = 0;
    box.listTakes = () => 200;
    box.onHttp = (req) => {
      if (req.url === "/api/orchestration/threads/known-claude/bounded") {
        claudeHits++;
        if (claudeHits === 1) {
          req.socket.resetAndDestroy();
          return true;
        }
      }
      return false;
    };
    desk.onAfterHook = (moment) => {
      if (moment === "begin") claudeBeginHits = claudeHits;
    };
    try {
      said.length = 0;
      const claudeRun = await desk.over("known-claude", desk.send("known-claude"));
      assert.equal(claudeRun.failure?.class, "usage_limit");
      assert.equal(claudeRun.hasWorked, undefined);
      assert.equal(claudeBeginHits, 2);
      assert.equal(said.some((text) => text.includes("went ahead")), false, said.join("\n"));
    } finally {
      box.listTakes = () => 0;
      desk.onAfterHook = undefined;
      box.onHttp = undefined;
    }

    // 2. Unidentified Codex thread: one lost connection retries and holds the turn.
    desk.open("fresh-codex", "codex");
    let codexHits = 0;
    box.onHttp = (req) => {
      if (req.url === "/api/orchestration/threads/fresh-codex/bounded") {
        codexHits++;
        if (codexHits === 1) {
          req.socket.resetAndDestroy();
          return true;
        }
      }
      return false;
    };
    try {
      said.length = 0;
      const codexRun = await desk.over("fresh-codex", desk.send("fresh-codex"));
      assert.equal(codexRun.failure?.class, "usage_limit");
      assert.equal(codexRun.hasWorked, undefined);
      assert.ok(codexHits >= 2);
      assert.equal(said.some((text) => text.includes("went ahead")), false, said.join("\n"));
    } finally {
      box.onHttp = undefined;
    }
  }));

  test("two lost connections in a row let the turn begin and log why, for both a known Claude thread and an unidentified Codex thread", Holding.with(async (broam, desk) => {
    const { box, said } = broam.serving;
    await broam.close();

    // 1. Known Claude thread: two lost connections in a row fail open and log why.
    desk.open("two-reset-claude", "claude-code");
    let claudeAttempts = 0;
    let claudeBeginAttempts = 0;
    box.listTakes = () => 200;
    box.onHttp = (req) => {
      if (req.url === "/api/orchestration/threads/two-reset-claude/bounded") {
        claudeAttempts++;
        req.socket.resetAndDestroy();
        return true;
      }
      return false;
    };
    desk.onAfterHook = (moment) => {
      if (moment === "begin") claudeBeginAttempts = claudeAttempts;
    };
    try {
      said.length = 0;
      const done = await desk.over("two-reset-claude", desk.send("two-reset-claude"));
      assert.equal(done.status, "completed");
      assert.equal(claudeBeginAttempts, 2, "must try once more and stop after two resets");
      assert.ok(said.some((text) => /Turns: A turn of the thread two-reset-claude went ahead: T3 Code did not say which run it was/u.test(text)), said.join("\n"));
    } finally {
      box.listTakes = () => 0;
      desk.onAfterHook = undefined;
      box.onHttp = undefined;
    }

    // 2. Unidentified Codex thread: two lost connections in a row fail open and log why (never silent).
    desk.open("two-reset-codex", "codex");
    let codexAttempts = 0;
    let codexBeginAttempts = 0;
    box.onHttp = (req) => {
      if (req.url === "/api/orchestration/threads/two-reset-codex/bounded") {
        codexAttempts++;
        req.socket.resetAndDestroy();
        return true;
      }
      return false;
    };
    desk.onAfterHook = (moment) => {
      if (moment === "begin") codexBeginAttempts = codexAttempts;
    };
    try {
      said.length = 0;
      const done = await desk.over("two-reset-codex", desk.send("two-reset-codex"));
      assert.equal(done.status, "completed");
      assert.ok(codexBeginAttempts >= 2, `expected at least 2 attempts (initial + 1 retry), got ${codexBeginAttempts}`);
      assert.ok(said.some((text) => /Turns: A turn went ahead: T3 Code did not say which run it was/u.test(text)), said.join("\n"));
    } finally {
      desk.onAfterHook = undefined;
      box.onHttp = undefined;
    }
  }));

  test("keeps the hook deadline across the first attempt and its retry when T3 Code stalls", Holding.with(async (broam, desk) => {
    const { box, said } = broam.serving;
    await broam.close();
    desk.open("deadline-claude", "claude-code");

    // Attempt 1 stalls 900 ms then resets; attempt 2 stalls 1200 ms. Neither alone exceeds the 1500 ms hook budget,
    // but together they exceed it so the retry must abort within the same deadline.
    let attempts = 0;
    let beginAttempts = 0;
    let beginElapsed = 0;
    box.listTakes = () => 2500;
    box.onHttp = async (req) => {
      if (req.url !== "/api/orchestration/threads/deadline-claude/bounded") return false;
      attempts++;
      if (attempts === 1) {
        await sleep(900);
        if (!req.socket.destroyed) req.socket.resetAndDestroy();
        return true;
      }
      if (attempts === 2) await sleep(1200);
      return false;
    };
    const began = performance.now();
    desk.onAfterHook = (moment) => {
      if (moment === "begin") {
        beginAttempts = attempts;
        beginElapsed = performance.now() - began;
      }
    };
    try {
      said.length = 0;
      const done = await desk.over("deadline-claude", desk.send("deadline-claude"));
      assert.equal(done.status, "completed");
      assert.equal(beginAttempts, 2);
      assert.ok(beginElapsed < 2000, `expected hook deadline to be kept across retry, begin took ${Math.round(beginElapsed)} ms`);
      assert.ok(said.some((text) => /Turns: A turn of the thread deadline-claude went ahead:/u.test(text)), said.join("\n"));
    } finally {
      box.listTakes = () => 0;
      desk.onAfterHook = undefined;
      box.onHttp = undefined;
    }
  }));
});
