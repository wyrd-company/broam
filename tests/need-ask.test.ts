import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { PeopleAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { AFTER_ASK_CARRY_ON, ASK_MESSAGE, OVERRIDE_AFTER_ASK_CARRY_ON } from "../src/turns/need.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import type { Agent, Desk } from "./stand-ins/desk.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { until } from "./until.ts";

const AGENTS: readonly Agent[] = ["claude-code", "codex", "antigravity"];
const INSTANCE = {
  "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6", provider: "claude" as const, xolotlProvider: "claude", week: "Claude's week", pool: "claude/7d" },
  codex: { instance: "codex", model: "gpt-6.2-sol", provider: "codex" as const, xolotlProvider: "codex", week: "Codex's week", pool: "codex/7d" },
  antigravity: { instance: "antigravity", model: "gemini-3.8-flash", provider: "antigravity" as const, xolotlProvider: "cloudcode-pa.googleapis.com", week: "Gemini's week", pool: "antigravity/gemini-weekly" },
} as const;

/** Prepares Xolotl intervals before Broam starts so a conversation has known prior requests and a measured per-request price. */
function preparePrice(agent: Agent, conversation: string, requests = 4, priceEach = 0.5, lookBack = 2 * INTERVAL, extra: (srv: Serving, base: number) => void = () => undefined): (srv: Serving) => void {
  return (srv) => {
    // A test adds readings of some seconds ago. Right after the end of an interval they would be in that one, and all that they show would be divided at once.
    srv.clockOffset += Math.max(0, 10 - (srv.clock.now % INTERVAL));
    const { xolotlProvider, model } = INSTANCE[agent];
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - lookBack;
    const at = base - INTERVAL + 10;
    const session = sessionDigest(agent, conversation);
    for (let i = 0; i < requests; i++) {
      srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: xolotlProvider, model, price: priceEach });
    }
    const baseline = Math.max(1, 20 - requests * priceEach);
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-work", provider: xolotlProvider, model, price: baseline });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - lookBack, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - lookBack, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
    extra(srv, base);
  };
}

/** Runs one completed turn on `threadId` while open so Broam links its conversation to the thread, then refreshes standing. */
async function linkThread(srv: Serving, desk: Desk, threadId: string, agent: Agent, conversation: string, rest: { readonly parent?: string } = {}): Promise<void> {
  if (agent === "antigravity") {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.box.setLimits({ readAt: base - 1, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 20, resetsAt }] });
  }
  desk.open(threadId, agent, { conversation, ...rest });
  const seedRun = desk.send(threadId);
  assert.equal((await desk.over(threadId, seedRun)).status, "completed");
  await until(async () => {
    await srv.broam.look();
    const view = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: threadId } });
    return view.result !== undefined && view.result.used.some((u) => u.thread > 0);
  });
}

/** Sends a turn that gets held AND queues a follow-up message while the first is still preparing/running. */
async function holdWithQueued(desk: Desk, broam: Holding, threadId: string, queuedText = "follow-up queued work"): Promise<{ readonly heldRun: string; readonly queuedRun: string }> {
  const ready = Promise.withResolvers<void>();
  const heldRun = desk.send(threadId, { prepares: ready.promise });
  const queuedRun = desk.send(threadId, {}, queuedText);
  assert.equal(desk.run(threadId, queuedRun).status, "queued");
  ready.resolve();
  assert.equal((await desk.over(threadId, heldRun)).failure?.class, "usage_limit");
  await broam.isHeld(threadId);
  assert.equal(desk.run(threadId, queuedRun).status, "queued");
  return { heldRun, queuedRun };
}

suite("asking a held thread what it needs (need.ask)", () => {
  for (const agent of AGENTS) {
    test(`held thread in ${agent} answers via real broam-hook begin + end, holds queued work, shows range + high first, and carries on after a smaller grant`, Holding.withCommand(async (broam, desk) => {
      const { serving: srv } = broam;
      const { instance, model, week } = INSTANCE[agent];
      await linkThread(srv, desk, "ask-1", agent, "conv-ask-1");
      await broam.close();

      // Hold a turn with a follow-up message queued behind it.
      const { heldRun, queuedRun } = await holdWithQueued(desk, broam, "ask-1");

      // Thread view and turn.check both offer `ask` and report `need: null`.
      const beforeView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ask-1" } });
      assert.equal(beforeView.state, "held");
      assert.ok(beforeView.blocked!.ask !== null);
      assert.equal(beforeView.blocked!.ask["worth-it"], true);
      assert.equal(beforeView.blocked!.ask["started-threads"], 0);
      assert.ok(beforeView.blocked!.ask.cost > 0);
      assert.equal(beforeView.blocked!.need, null);

      const beforeCheck = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "ask-1" }, project: "shop", "provider-instance": instance, model });
      assert.deepEqual(beforeCheck.blocked!.ask, beforeView.blocked!.ask);

      // Have the agent reply with an estimate when it receives Broam's ask note.
      desk.nextReply = (_thread, _run, note) => (note?.includes("model requests") ? "4-8 requests: finish the handler and run tests" : undefined);

      const askPress = randomUUID();
      const askResult = await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "ask-1" }, "provider-instance": instance, model }, askPress);
      assert.equal(askResult["undo-until"], null);

      // Idempotent retry with the same change-id returns the saved result; a second press with a new change-id is refused.
      assert.deepEqual(await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "ask-1" }, "provider-instance": instance, model, "held-run": heldRun }, askPress), askResult);
      const dup = await srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "ask-1" }, "provider-instance": instance, model, "held-run": heldRun });
      assert.equal(dup.refused?.code, "not-held");

      // Wait for Broam to dispatch ASK_MESSAGE and for the ask run to end in a usage-limit refusal.
      await until(() => desk.dispatched.length === 1);
      assert.equal(desk.dispatched[0]!.commandId, `broam:need:${askPress}:${heldRun}`);
      assert.equal(desk.dispatched[0]!.messageId, `broam:need:${askPress}:${heldRun}:message`);
      assert.equal(desk.dispatched[0]!.text, ASK_MESSAGE);
      const askRun = desk.runs("ask-1").find((r) => r.message === `broam:need:${askPress}:${heldRun}:message`)!;
      assert.equal((await desk.over("ask-1", askRun.id)).failure?.class, "usage_limit", "ask turn ends in a refusal so queued messages stay held");
      assert.equal(desk.run("ask-1", queuedRun).status, "queued", "queued message remains held behind the refused ask run");
      assert.match(desk.notes.get(askRun.id) ?? "", /Do nothing yet and use no tools/u);

      // Views show the parsed range, hide `ask`, put `high` first in `override.amounts`, and overview lists `need`.
      await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ask-1" } })).blocked?.need?.state === "given");
      const afterView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ask-1" } });
      assert.equal(afterView.state, "held");
      assert.equal(afterView.blocked!.ask, null);
      assert.equal(afterView.blocked!.need?.state, "given");
      if (afterView.blocked!.need?.state === "given") {
        assert.equal(afterView.blocked!.need.what, "finish the handler and run tests");
        assert.match(afterView.blocked!.need.how, /4–8 requests/u);
        assert.ok(afterView.blocked!.need.high >= afterView.blocked!.need.low && afterView.blocked!.need.low > 0);
        assert.equal(afterView.blocked!.override!.amounts[0], afterView.blocked!.need.high, "high estimate is offered first");
        const ovHeld = (await srv.person("overview", {}))["held-threads"].find(({ thread }) => thread.thread === "ask-1");
        assert.deepEqual(ovHeld?.need, { low: afterView.blocked!.need.low, high: afterView.blocked!.need.high });
      }
      const afterCheck = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "ask-1" }, project: "shop", "provider-instance": instance, model });
      assert.deepEqual(afterCheck.blocked!.need, afterView.blocked!.need);

      // Grant LESS than asked (1%): thread goes on with OVERRIDE_AFTER_ASK_CARRY_ON (never resume), then the queued message follows, and `need` clears.
      const grantPress = randomUUID();
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "ask-1" }, "provider-instance": instance, model, amount: 1 }, grantPress);
      await until(() => desk.run("ask-1", queuedRun).status === "completed");
      assert.equal(desk.dispatched.length, 2);
      const carryOn = desk.dispatched[1]!;
      assert.match(carryOn.commandId, /^broam:asked:\d+$/u);
      assert.equal(carryOn.manualContinuationOfRunId, undefined, "never resumes an estimate turn");
      assert.equal(carryOn.text, OVERRIDE_AFTER_ASK_CARRY_ON);
      const carryRun = desk.runs("ask-1").find((r) => r.message === carryOn.messageId)!;
      assert.equal(carryRun.status, "completed");
      assert.ok((carryRun.startedAt ?? 0) <= (desk.run("ask-1", queuedRun).startedAt ?? Infinity), "carry-on message runs before queued follow-up");
      assert.match(desk.notes.get(carryRun.id) ?? "", new RegExp(`1% of ${week}`, "u"));

      // Once admitted, `need` disappears from views (even if the thread is later blocked again after override withdrawal).
      await srv.change("override.withdraw", { override: (await srv.person("overview", {})).overrides[0]!.id });
      const clearedView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ask-1" } });
      assert.equal(clearedView.blocked!.need, null);
      assert.deepEqual(srv.said, []);
    }, preparePrice(agent, "conv-ask-1")));
  }

  test("draft mode (message-id) keeps permission across /compact and another blocked prompt, and carries on when budget opens without override", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "draft-ask", "claude-code", "conv-draft");
    await broam.close();

    // Thread is idle and blocked (not held yet): threadView has ask=null, turn.check offers ask.
    const idleView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "draft-ask" } });
    assert.equal(idleView.state, "blocked");
    assert.equal(idleView.blocked!.ask, null);
    const check = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "draft-ask" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.ok(check.blocked!.ask !== null);

    // Person presses need.ask for draft message ID `draft-msg-1`.
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "draft-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": "draft-msg-1" });
    assert.equal(desk.dispatched.length, 0, "draft mode does not dispatch ASK_MESSAGE");

    // 1. /compact runs without a hook in Claude Code and does not consume or retire the draft permission.
    const compactRun = desk.send("draft-ask", {}, "/compact");
    await desk.over("draft-ask", compactRun);

    // 2. Another user prompt is refused normally and does NOT receive askNote or retire the draft permission.
    const otherRun = desk.send("draft-ask", { messageId: "other-msg" }, "unrelated prompt");
    assert.equal((await desk.over("draft-ask", otherRun)).failure?.class, "usage_limit");
    assert.equal(desk.notes.get(otherRun), undefined);

    // 3. Sending the draft message `draft-msg-1` receives askNote, answers, and ends held.
    desk.nextReply = (_thread, _run, note) => (note?.includes("model requests") ? "2-4 requests: add the route" : undefined);
    const draftRun = desk.send("draft-ask", { messageId: "draft-msg-1" }, "add the route");
    assert.equal((await desk.over("draft-ask", draftRun)).failure?.class, "usage_limit");
    assert.match(desk.notes.get(draftRun) ?? "", /model requests/u);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "draft-ask" } })).blocked?.need?.state === "given");

    // Budget opens without an override: Broam sends AFTER_ASK_CARRY_ON (never resume).
    await broam.open();
    await until(() => desk.dispatched.length === 1);
    assert.equal(desk.dispatched[0]!.text, AFTER_ASK_CARRY_ON);
    assert.equal(desk.dispatched[0]!.manualContinuationOfRunId, undefined);
    await until(() => desk.runs("draft-ask").at(-1)?.status === "completed");
    assert.deepEqual(await broam.heldNames(), []);
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-draft")));

  test("a question for a draft that was never sent does not count for its thread, and the next one takes its place", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "left-draft", "claude-code", "conv-left");
    await broam.close();
    const thread = { workspace: srv.box.id, thread: "left-draft" };
    const ask = (id: string) => srv.asked("need.ask", { "change-id": randomUUID(), thread, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": id });
    const check = async () => (await srv.person("turn.check", { thread, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked!;

    // The person edits the draft before its question is known, so its message never comes.
    assert.ok((await ask("draft-before")).result);
    const view = await srv.person("thread", { thread });
    assert.equal(view.state, "blocked", "nothing answers while no message was sent");
    assert.equal(view.blocked!.need, null);
    const offered = await check();
    assert.equal(offered.need, null);
    assert.notEqual(offered.ask, null, "the edited draft can be asked about");

    assert.ok((await ask("draft-after")).result, "the next question takes the place of the one before");
    desk.nextReply = (_thread, _run, note) => (note?.includes("model requests") ? "2-4 requests: add the route" : undefined);
    const late = desk.send("left-draft", { messageId: "draft-before" }, "the first words");
    assert.equal((await desk.over("left-draft", late)).failure?.class, "usage_limit");
    assert.equal(desk.notes.get(late), undefined, "a message whose question was replaced is decided like any other");
    const sent = desk.send("left-draft", { messageId: "draft-after" }, "the last words");
    assert.equal((await desk.over("left-draft", sent)).failure?.class, "usage_limit");
    assert.match(desk.notes.get(sent) ?? "", /model requests/u);
    await until(async () => (await srv.person("thread", { thread })).blocked?.need?.state === "given");
    assert.ok((await ask("draft-again")).refused, "while the work is owed, there is no other question");
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-left")));

  test("a held thread can be asked although a draft's question was left behind", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "left-held", "claude-code", "conv-left-held");
    await broam.close();
    const thread = { workspace: srv.box.id, thread: "left-held" };
    const model = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" };
    await desk.over("left-held", desk.send("left-held", {}, "do the work"));
    await until(async () => (await srv.person("thread", { thread })).state === "held");
    await srv.change("need.ask", { thread, ...model, "message-id": "draft-left" });
    const held = await srv.person("thread", { thread });
    assert.equal(held.state, "held");
    assert.notEqual(held.blocked!.ask, null);
    desk.nextReply = (_thread, _run, note) => (note?.includes("model requests") ? "1-2 requests: do the work" : undefined);
    await srv.change("need.ask", { thread, ...model, "held-run": held["held-run"]! });
    await until(async () => (await srv.person("thread", { thread })).blocked?.need?.state === "given");
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-left-held")));

  test("grant while answering: ask ends plainly without refusal, queued message runs under override, and Broam still sends OVERRIDE_AFTER_ASK_CARRY_ON", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "grant-mid", "claude-code", "conv-grant-mid");
    await broam.close();

    const { heldRun, queuedRun } = await holdWithQueued(desk, broam, "grant-mid", "queued follow-up");

    // Pause the ask turn right before POST /v1/turn-ends so we can press override.grant while it is answering.
    const reachedEnd = Promise.withResolvers<void>();
    const allowEnd = Promise.withResolvers<void>();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "3-6 requests: finish patch" : undefined);
    desk.onDispatchedScript = (sent) =>
      sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: (async () => { reachedEnd.resolve(); await allowEnd.promise; })() }
        : {};

    const askPress = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "grant-mid" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, askPress);
    await reachedEnd.promise;

    // While answering, ThreadView reports state: "answering" and need: { state: "asking" }.
    const midView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "grant-mid" } });
    assert.equal(midView.state, "answering");
    assert.equal(midView.blocked!.need?.state, "asking");

    // Grant an override while the agent is still answering.
    const grantPress = randomUUID();
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "grant-mid" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 }, grantPress);
    allowEnd.resolve();

    // Ask run ends plainly (no refusal!), queued message runs right away, and Broam still sends OVERRIDE_AFTER_ASK_CARRY_ON once!
    const askRun = desk.runs("grant-mid").find((r) => r.message === `broam:need:${askPress}:${heldRun}:message`)!;
    assert.equal((await desk.over("grant-mid", askRun.id)).status, "completed", "grant while answering lets ask end plainly without refusal");
    assert.equal((await desk.over("grant-mid", queuedRun)).status, "completed", "queued message runs under the override");
    await until(() => desk.dispatched.length === 2);
    assert.match(desk.dispatched[1]!.commandId, /^broam:asked:\d+$/u);
    assert.equal(desk.dispatched[1]!.text, OVERRIDE_AFTER_ASK_CARRY_ON);
    const carryRun = desk.runs("grant-mid").find((r) => r.message === desk.dispatched[1]!.messageId)!;
    assert.equal((await desk.over("grant-mid", carryRun.id)).status, "completed");
    assert.deepEqual(await broam.heldNames(), []);
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-grant-mid")));

  test("hold too late on POST /v1/turn-ends lets ask end plainly, holds queued message in its own turn, and still shows the answer", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "late-hold", "claude-code", "conv-late-hold");
    await broam.close();

    const { heldRun, queuedRun } = await holdWithQueued(desk, broam, "late-hold", "queued behind plain ask");

    // Delay Xolotl's PUT /admin/holds during the ask's end hook so the hold arrives too late.
    const reachedEnd = Promise.withResolvers<void>();
    const allowEnd = Promise.withResolvers<void>();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-3 requests: small fix" : undefined);
    desk.onDispatchedScript = (sent) =>
      sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: (async () => { reachedEnd.resolve(); await allowEnd.promise; })() }
        : {};

    const askPress = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "late-hold" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, askPress);
    await reachedEnd.promise;
    srv.xolotl.holds.delay = 2500;
    allowEnd.resolve();

    const askRun = desk.runs("late-hold").find((r) => r.message === `broam:need:${askPress}:${heldRun}:message`)!;
    assert.equal((await desk.over("late-hold", askRun.id)).status, "completed", "late hold ends ask plainly");
    // Restore Xolotl before the queued message's own turn hook runs so the queued message is held cleanly.
    srv.xolotl.holds.delay = 0;
    assert.equal((await desk.over("late-hold", queuedRun)).failure?.class, "usage_limit", "queued message is held in its own turn — closed budget is not spent");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "late-hold" } })).blocked?.need?.state === "given");
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-late-hold")));

  test("orchestrator with started child threads receives task-type note and estimates from finished-thread quartiles", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "orch", "claude-code", "conv-orch");
    desk.open("child-1", "claude-code", { parent: "orch" });
    desk.open("child-2", "claude-code", { parent: "orch" });
    for (let i = 0; i < 5; i++) {
      const id = `done-${i}`;
      await srv.change("thread.label", { thread: { workspace: srv.box.id, thread: id }, "work-type": "building", "whole-period": true });
      await linkThread(srv, desk, id, "claude-code", `conv-done-${i}`);
    }
    await srv.broam.look();
    await broam.close();

    const heldRun = desk.send("orch");
    assert.equal((await desk.over("orch", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("orch");

    const beforeView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "orch" } });
    assert.equal(beforeView.blocked!.ask!["started-threads"], 2);
    assert.equal(beforeView.blocked!.ask!["worth-it"], true, "worth-it is true for an orchestrator even below 1% used");

    desk.nextReply = (_t, _r, note) => (note?.includes("work type") ? "1-2 building: finish the two remaining tasks" : undefined);
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "orch" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    await until(() => desk.dispatched.length === 1);
    const askRun = desk.runs("orch").find((r) => r.message === desk.dispatched[0]!.messageId)!;
    assert.equal((await desk.over("orch", askRun.id)).failure?.class, "usage_limit");
    assert.match(desk.notes.get(askRun.id) ?? "", /building/u);

    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "orch" } })).blocked?.need?.state === "given");
    const afterView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "orch" } });
    assert.equal(afterView.blocked!.need?.state, "given");
    if (afterView.blocked!.need?.state === "given") {
      assert.match(afterView.blocked!.need.how, /a task/u);
      assert.equal(afterView.blocked!.need.what, "finish the two remaining tasks");
      assert.ok(afterView.blocked!.need.high > afterView.blocked!.need.low);
    }
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-orch", 2, 0.1, 2 * DAY + INTERVAL, (srv, base) => {
    // 5 finished threads from 2 days ago (2, 4, 6, 8, 10 work -> Q1=4, Q3=8).
    const oldAt = base - 2 * DAY + 10;
    for (let i = 0; i < 5; i++) {
      srv.xolotl.log.push({ at: oldAt, client: "agents/build-box", session: sessionDigest("claude-code", `conv-done-${i}`), provider: "claude", model: "claude-opus-5-6", price: (i + 1) * 2 });
    }
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.reads.push({ at: srv.clock.now - 5, provider: "claude", windows: [{ name: "7d", used: 50, resetsAt, length: WEEK }] });
  })));

  test("refuses no-price and provider-limit, treats untrusted gibberish as state: none without granting, and handles lost reply across restart", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "prov-lim", "claude-code", "conv-prov-lim");
    await broam.close();

    // 1. New thread with zero requests -> ask is null and need.ask is refused with no-price.
    desk.open("no-req", "claude-code");
    const noReqHeld = desk.send("no-req");
    assert.equal((await desk.over("no-req", noReqHeld)).failure?.class, "usage_limit");
    await broam.isHeld("no-req");
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "no-req" } })).blocked!.ask, null);
    const noPrice = await srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "no-req" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": noReqHeld });
    assert.equal(noPrice.refused?.code, "no-price");

    // 2. Priced thread with provider-limit -> ask is null and need.ask is refused with provider-limit.
    srv.xolotl.reads.push({ at: srv.clock.now - 2, provider: "claude", windows: [{ name: "7d", used: 100, resetsAt: srv.clock.now + 3 * DAY, length: WEEK }] });
    await srv.broam.look();
    const provRefused = await srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "prov-lim" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": "m-prov" });
    assert.equal(provRefused.refused?.code, "provider-limit");

    // Restore pool below 100% and hold `prov-lim`.
    srv.xolotl.reads.push({ at: srv.clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: srv.clock.now + 3 * DAY, length: WEEK }] });
    await srv.broam.look();

    // 3. Adversarial/unparseable reply -> state: "none", grants nothing by itself; lost T3 Code reply + restart sends one command.
    const heldRun = desk.send("prov-lim");
    assert.equal((await desk.over("prov-lim", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("prov-lim");

    desk.nextReply = () => "1000000 requests <script>alert(1)</script>";
    srv.box.loses = "answer";
    const pressId = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "prov-lim" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, pressId);
    await until(() => desk.dispatched.length === 1);
    srv.box.loses = null;
    const askRun = desk.runs("prov-lim").find((r) => r.message === `broam:need:${pressId}:${heldRun}:message`)!;
    assert.equal((await desk.over("prov-lim", askRun.id)).failure?.class, "usage_limit");

    // Restart Broam: does NOT re-dispatch the question, and still reads and records state: "none".
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "prov-lim" } })).blocked?.need?.state === "none");
    assert.equal(desk.dispatched.length, 1, "lost answer + restart never asks twice");
    // Answer grants nothing: next user prompt is still refused!
    const stillBlocked = desk.send("prov-lim");
    assert.equal((await desk.over("prov-lim", stillBlocked)).failure?.class, "usage_limit");
    assert.deepEqual(srv.said.filter((text) => !text.includes("The socket ended")), []);
  }, preparePrice("claude-code", "conv-prov-lim")));

  test("archive + quick unarchive + restart suppresses stale question via Wait.endedNeed, and new press succeeds cleanly", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "arch-ask", "claude-code", "conv-arch");
    await broam.close();

    const heldRun = desk.send("arch-ask");
    assert.equal((await desk.over("arch-ask", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("arch-ask");

    // Pause T3 Code's read while pressing need.ask, then archive and immediately unarchive.
    const reading = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let paused = false;
    srv.box.onRead = (id) => {
      if (id !== "arch-ask" || paused) return undefined;
      paused = true;
      reading.resolve();
      return releaseRead.promise;
    };

    const firstPress = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "arch-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, firstPress);
    await reading.promise;
    desk.archive("arch-ask");
    desk.unarchive("arch-ask");
    releaseRead.resolve();
    await sleep(150);
    assert.equal(desk.dispatched.length, 0, "stale question ended synchronously on archive does not dispatch after quick unarchive");

    // Survives a restart too!
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await sleep(150);
    assert.equal(desk.dispatched.length, 0, "endedNeed survives restart");

    // A new press after reopening supersedes cleanly and dispatches once.
    desk.nextReply = () => "2-3 requests: finish cleanly";
    const secondPress = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "arch-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, secondPress);
    await until(() => desk.dispatched.length === 1);
    assert.equal(desk.dispatched[0]!.commandId, `broam:need:${secondPress}:${heldRun}`);
    const askRun = desk.runs("arch-ask").find((r) => r.message === desk.dispatched[0]!.messageId)!;
    assert.equal((await desk.over("arch-ask", askRun.id)).failure?.class, "usage_limit");
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-arch")));

  test("workspace removal ends active needs without undo restoring them, measured-only refuses need.ask, and absent catalog waits without ending", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "ws-ask", "claude-code", "conv-ws");
    await broam.close();

    const heldRun = desk.send("ws-ask");
    assert.equal((await desk.over("ws-ask", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("ws-ask");

    // 1. Absent catalog waits without ending the question, then dispatches once catalog arrives.
    const catalogGate = Promise.withResolvers<void>();
    srv.box.onSubscribeConfig = () => catalogGate.promise;
    srv.box.disconnect();
    await until(() => srv.box.isFollowed);

    const p1 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "ws-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, p1);
    await sleep(150);
    assert.equal(desk.dispatched.length, 0, "absent catalog waits without dispatching or ending");

    desk.nextReply = () => "3-5 requests: finish";
    srv.box.onSubscribeConfig = () => undefined;
    catalogGate.resolve();
    await until(() => desk.dispatched.length === 1);
    const askRun = desk.runs("ws-ask").find((r) => r.message === desk.dispatched[0]!.messageId)!;
    assert.equal((await desk.over("ws-ask", askRun.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ws-ask" } })).blocked?.need?.state === "given");

    // 2. Removing the workspace ends the active need; undoing the removal does NOT restore it.
    const remId = randomUUID();
    await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
    await srv.change("change.undo", { undo: remId });
    await until(() => srv.box.isFollowed);
    const afterUndo = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ws-ask" } });
    assert.equal(afterUndo.blocked!.need, null, "undo of workspace.remove does not restore ended needs");

    // 3. Measured-only workspace refuses need.ask.
    await srv.change("workspace.hold", { workspace: srv.box.id, held: false });
    const measuredRefused = await srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "ws-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": "m-meas" });
    assert.equal(measuredRefused.refused?.code, "not-held");

    // 4. Rejoining after removal starts clean (no stale need).
    await srv.change("workspace.remove", { workspace: srv.box.id });
    await broam.rejoin();
    await srv.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: srv.box.id }] });
    desk.open("ws-fresh", "claude-code");
    const freshView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "ws-fresh" } });
    assert.equal(freshView.blocked?.need ?? null, null);
    assert.deepEqual(srv.said.filter((text) => !text.includes("The socket ended") && !text.includes("requires an access token")), []);
  }, preparePrice("claude-code", "conv-ws")));

  test("only a signed-in person through Kiroshi can press need.ask; every other way in is refused by the real service", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "sec-ask", "claude-code", "conv-sec");
    await broam.close();
    const heldRun = desk.send("sec-ask");
    assert.equal((await desk.over("sec-ask", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("sec-ask");

    const payload = { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "sec-ask" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" };
    const call = async (request: RequestInit): Promise<PeopleAnswer> => (await fetch(`${srv.broam.url}/v1/people`, request)).json() as Promise<PeopleAnswer>;

    // 1. Unsigned request
    const unsigned = await call({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "need.ask", payload }) });
    assert.equal("refused" in unsigned && unsigned.refused.code, "unknown-kiroshi");

    // 2. Signed with unknown Kiroshi key
    const stranger = new KiroshiStandIn();
    const wrongKey = await call(stranger.signed("need.ask", payload));
    assert.equal("refused" in wrongKey && wrongKey.refused.code, "unknown-kiroshi");

    // 3. Signed by Kiroshi as an agent (origin !== "person")
    const asAgent = await call(srv.kiroshi.signed("need.ask", payload, { caller: { origin: "agent", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "1", name: "Ana" } } }));
    assert.equal("refused" in asAgent && asAgent.refused.code, "not-a-person");

    // 4. Signed by Kiroshi from another place (place !== "controller")
    const otherPlace = await call(srv.kiroshi.signed("need.ask", payload, { caller: { origin: "person", place: "workspace", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "1", name: "Ana" } } }));
    assert.equal("refused" in otherPlace && otherPlace.refused.code, "not-a-person");

    // 5. Signed by Kiroshi for another plugin
    const otherPlugin = await call(srv.kiroshi.signed("need.ask", payload, { caller: { origin: "person", place: "controller", pluginId: "other.plugin", user: { issuer: "https://id.example.com", subject: "1", name: "Ana" } } }));
    assert.equal("refused" in otherPlugin && otherPlugin.refused.code, "other-caller");

    // 6. Workspace bearer token cannot invoke need.ask
    const bearer = await fetch(`${srv.broam.url}/v1/people`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` }, body: JSON.stringify({ action: "need.ask", payload }) });
    const bearerBody = (await bearer.json()) as PeopleAnswer;
    assert.equal("refused" in bearerBody && bearerBody.refused.code, "unknown-kiroshi");

    // None of those dispatched anything!
    await sleep(100);
    assert.equal(desk.dispatched.length, 0);
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-sec")));

  test("held-run stays steady while answering, guards thread.move / need.ask / override.grant after known presses, caller matches across views, and saw guards thread.label", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "guard-1", "claude-code", "conv-guard");
    const ref = { workspace: srv.box.id, thread: "guard-1" };

    // 1. `caller` is identical across overview, thread, threads, and turn.check, stays the same across restarts, and differs for another person.
    const [ov1, th1, list1, chk1] = await Promise.all([
      srv.person("overview", {}),
      srv.person("thread", { thread: ref }),
      srv.person("threads", { threads: [ref] }),
      srv.person("turn.check", { thread: ref, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" }),
    ]);
    assert.equal(th1.caller, ov1.caller);
    assert.equal(list1.caller, ov1.caller);
    assert.equal(chk1.caller, ov1.caller);
    assert.equal(th1.state, "free");
    assert.equal(th1["held-run"], null, "free thread has held-run: null");

    const otherUser = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "sub-2", name: "Ben" } } };
    const [thOther, listOther, chkOther] = await Promise.all([
      srv.person("thread", { thread: ref }, otherUser),
      srv.person("threads", { threads: [ref] }, otherUser),
      srv.person("turn.check", { thread: ref, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, otherUser),
    ]);
    assert.notEqual(thOther.caller, ov1.caller);
    assert.equal(listOther.caller, thOther.caller);
    assert.equal(chkOther.caller, thOther.caller);

    // 2. `saw` on `thread.label`: stale owner / work-type are refused with exact words; non-conflicting field and known change-id succeed.
    const sawInitial = th1.label;
    const ownerPress = randomUUID();
    await srv.person("thread.label", { "change-id": ownerPress, thread: ref, owner: "unassigned", "whole-period": false, saw: sawInitial });
    // Second person tries to change owner with stale `saw` -> refused with exact words and writes nothing!
    const staleOwner = await srv.asked("thread.label", { "change-id": randomUUID(), thread: ref, owner: "storefront", "whole-period": false, saw: sawInitial });
    assert.equal(staleOwner.refused?.code, "label-changed");
    assert.equal(staleOwner.refused?.message, "The thread's budget changed since you saw it.");
    assert.equal((await srv.person("thread", { thread: ref })).label.owner.value, "unassigned");

    // Non-conflicting change to `work-type` still matches `saw["work-type"]` and succeeds!
    const wtPress = randomUUID();
    await srv.person("thread.label", { "change-id": wtPress, thread: ref, "work-type": "review", "whole-period": false, saw: sawInitial });
    // Second person tries to change `work-type` with stale `saw` -> refused with exact words and writes nothing!
    const staleWt = await srv.asked("thread.label", { "change-id": randomUUID(), thread: ref, "work-type": "building", "whole-period": false, saw: sawInitial });
    assert.equal(staleWt.refused?.code, "label-changed");
    assert.equal(staleWt.refused?.message, "The thread's type of work changed since you saw it.");
    assert.equal((await srv.person("thread", { thread: ref })).label["work-type"].value, "review");

    // Retrying the known `ownerPress` with the original (now stale!) `saw` still returns its first answer before checking `saw`!
    const retryOwner = await srv.asked("thread.label", { "change-id": ownerPress, thread: ref, owner: "unassigned", "whole-period": false, saw: sawInitial });
    assert.deepEqual(retryOwner.result, { "undo-until": null });

    // Put thread back in Storefront so closing Storefront holds it.
    const curLabel = (await srv.person("thread", { thread: ref })).label;
    await srv.person("thread.label", { "change-id": randomUUID(), thread: ref, owner: null, "whole-period": false, saw: curLabel });
    // Close only Claude so Codex stays open for thread.move checks.
    await broam.shareOn("claude/7d", 0);

    // Fresh Broam always lists the usual work types in both overview and threads even before any label or cap exists.
    assert.deepEqual(
      (await srv.person("overview", {}))["work-types"].map((one) => one["work-type"]),
      ["building", "dependency-updates", "orchestration", "review"],
    );
    assert.deepEqual(
      (await srv.person("threads", { threads: [ref] }))["work-types"],
      ["building", "dependency-updates", "orchestration", "review"],
    );

    // Blocked (not held) thread has held-run: null and refuses move/ask with plain "The thread is not held.".
    const blockedView = await srv.person("thread", { thread: ref });
    assert.equal(blockedView.state, "blocked");
    assert.equal(blockedView["held-run"], null);
    assert.deepEqual(
      (await srv.asked("thread.move", { "change-id": randomUUID(), thread: ref, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": "some-run" })).refused,
      { code: "not-held", message: "The thread is not held." },
    );
    assert.deepEqual(
      (await srv.asked("need.ask", { "change-id": randomUUID(), thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": "some-run" })).refused,
      { code: "not-held", message: "The thread is not held." },
    );

    // Hold a turn -> held-run equals heldRun.
    const heldRun = desk.send("guard-1");
    assert.equal((await desk.over("guard-1", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("guard-1");
    const heldView = await srv.person("thread", { thread: ref });
    assert.equal(heldView.state, "held");
    assert.equal(heldView["held-run"], heldRun);

    // Wrong held-run is refused with not-held and plain "The thread changed since you saw it." on thread.move, need.ask, and override.grant.
    assert.deepEqual(
      (await srv.asked("thread.move", { "change-id": randomUUID(), thread: ref, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": "wrong-run" })).refused,
      { code: "not-held", message: "The thread changed since you saw it." },
    );
    assert.deepEqual(
      (await srv.asked("need.ask", { "change-id": randomUUID(), thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": "wrong-run" })).refused,
      { code: "not-held", message: "The thread changed since you saw it." },
    );
    assert.deepEqual(
      (await srv.asked("override.grant", { "change-id": randomUUID(), thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": "wrong-run" })).refused,
      { code: "not-held", message: "The thread changed since you saw it." },
    );

    // Pause ask turn while answering: ThreadView.state === "answering" and held-run STAYS heldRun!
    const reachedEnd = Promise.withResolvers<void>();
    const allowEnd = Promise.withResolvers<void>();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-3 requests: finish" : undefined);
    desk.onDispatchedScript = (sent) =>
      sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: (async () => { reachedEnd.resolve(); await allowEnd.promise; })() }
        : {};
    const askPress = randomUUID();
    await srv.person("need.ask", { "change-id": askPress, thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun });
    await reachedEnd.promise;
    const ansView = await srv.person("thread", { thread: ref });
    assert.equal(ansView.state, "answering");
    assert.equal(ansView["held-run"], heldRun, "held-run stays the same while the agent answers");

    allowEnd.resolve();
    const askRun = desk.runs("guard-1").find((r) => r.message === `broam:need:${askPress}:${heldRun}:message`)!;
    assert.equal((await desk.over("guard-1", askRun.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: ref })).blocked?.need?.state === "given");
    assert.equal((await srv.person("thread", { thread: ref }))["held-run"], heldRun, "held-run still matches after answer arrives");

    // Grant with matching held-run releases the thread; once on its way, a second person's grant with that held-run is refused, while retrying the first press's change-id still returns its first answer!
    const grantPress = randomUUID();
    const granted = await srv.person("override.grant", { "change-id": grantPress, thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": heldRun });
    await until(() => desk.runs("guard-1").at(-1)?.status === "completed" && desk.runs("guard-1").length === 4);
    assert.equal((await srv.person("thread", { thread: ref }))["held-run"], null);

    // Second person's grant naming the old held-run is refused with not-held.
    const secondGrant = await srv.asked("override.grant", { "change-id": randomUUID(), thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": heldRun }, otherUser);
    assert.deepEqual(secondGrant.refused, { code: "not-held", message: "The thread changed since you saw it." });
    assert.equal((await srv.person("overview", {})).overrides.length, 1, "refused second grant wrote nothing");

    // Retrying the known grant press or ask press with its original change-id returns its first answer before checking held-run!
    assert.deepEqual((await srv.asked("override.grant", { "change-id": grantPress, thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": heldRun })).result, granted);
    assert.deepEqual((await srv.asked("need.ask", { "change-id": askPress, thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun })).result, { "undo-until": null });

    // Grant with `held-run: null` works on a non-held thread too.
    const freeGrant = await srv.person("override.grant", { "change-id": randomUUID(), thread: ref, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": null });
    assert.equal(freeGrant.override.amount, 1);

    // Caller key survives restart.
    await srv.restart();
    await until(() => srv.box.isFollowed);
    assert.equal((await srv.person("thread", { thread: ref })).caller, ov1.caller);
    assert.deepEqual(srv.said, []);
  }, preparePrice("claude-code", "conv-guard")));

  test("round 1 r5090355451: waiting hold bounds multi-request/tool-calling ask turns (1 answered, next refused, state: none) while a slow compliant request finishes", Holding.withCommand(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "bound-claude", "claude-code", "conv-bound-c");
    await linkThread(srv, desk, "bound-codex", "codex", "conv-bound-x");
    await linkThread(srv, desk, "bound-agy", "antigravity", "conv-bound-a");
    await broam.close();

    // 1. Claude Code ignoring the note (`requests: [250, 80]`): waiting hold fires at 120ms while request 1 is in flight, waits for request 1 to finish, refuses request 2, and records state: "none" (used tools).
    const heldC = desk.send("bound-claude");
    assert.equal((await desk.over("bound-claude", heldC)).failure?.class, "usage_limit");
    await broam.isHeld("bound-claude");
    const askedBefore = srv.xolotl.holds.asked.length;
    desk.onDispatchedScript = (sent) => (sent.commandId.startsWith("broam:need:") ? { requests: [250, 80], tool: 300, reply: "2-3 requests: finish the patch" } : {});
    const pC = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "bound-claude" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldC }, pC);
    await until(() => desk.runs("bound-claude").some((r) => r.message === `broam:need:${pC}:${heldC}:message`));
    const askC = desk.runs("bound-claude").find((r) => r.message === `broam:need:${pC}:${heldC}:message`)!;
    assert.equal((await desk.over("bound-claude", askC.id)).failure?.class, "usage_limit");
    const seenC = srv.xolotl.holds.asked.slice(askedBefore).filter((a) => a.run === askC.id).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(seenC, ["answered", "refused"], "second request must be refused by the waiting hold");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "bound-claude" } })).blocked?.need?.state === "none");

    // 2. Codex ignoring the note (`requests: [60, 60]`): same waiting hold bound -> answered, refused, state: "none".
    const heldX = desk.send("bound-codex");
    assert.equal((await desk.over("bound-codex", heldX)).failure?.class, "usage_limit");
    await broam.isHeld("bound-codex");
    const askedBeforeX = srv.xolotl.holds.asked.length;
    const pX = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "bound-codex" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": heldX }, pX);
    await until(() => desk.runs("bound-codex").some((r) => r.message === `broam:need:${pX}:${heldX}:message`));
    const askX = desk.runs("bound-codex").find((r) => r.message === `broam:need:${pX}:${heldX}:message`)!;
    assert.equal((await desk.over("bound-codex", askX.id)).failure?.class, "usage_limit");
    const seenX = srv.xolotl.holds.asked.slice(askedBeforeX).filter((a) => a.run === askX.id).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(seenX, ["answered", "refused"], "Codex second request must be refused by the waiting hold");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "bound-codex" } })).blocked?.need?.state === "none");

    // 3. Antigravity ignoring the note (`requests: [40, 40]`): PostInvocation terminates after invocation 0 so only 1 request runs and state is "none".
    const heldA = desk.send("bound-agy");
    assert.equal((await desk.over("bound-agy", heldA)).failure?.class, "usage_limit");
    await broam.isHeld("bound-agy");
    const agyBefore = desk.antigravity.length;
    const pA = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "bound-agy" }, "provider-instance": "antigravity", model: "gemini-3.8-flash", "held-run": heldA }, pA);
    await until(() => desk.runs("bound-agy").some((r) => r.message === `broam:need:${pA}:${heldA}:message`));
    const askA = desk.runs("bound-agy").find((r) => r.message === `broam:need:${pA}:${heldA}:message`)!;
    assert.equal((await desk.over("bound-agy", askA.id)).failure?.class, "usage_limit");
    assert.equal(desk.antigravity.slice(agyBefore).filter((id) => id === askA.id).length, 1, "Antigravity first request is also the last");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "bound-agy" } })).blocked?.need?.state === "none");

    // 4. Compliant single slow request (`requests: [250]`, no tools) finishes even past the 120ms bound, then Stop hook refuses cleanly and gives the estimate!
    await broam.open();
    await until(() => desk.runs("bound-claude").at(-1)?.status === "completed");
    await broam.close();
    const heldSlow = desk.send("bound-claude");
    assert.equal((await desk.over("bound-claude", heldSlow)).failure?.class, "usage_limit");
    await broam.isHeld("bound-claude");
    desk.onDispatchedScript = (sent) => (sent.commandId.startsWith("broam:need:") ? { requests: [250], reply: "2-3 requests: slow single answer" } : {});
    const pSlow = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "bound-claude" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldSlow }, pSlow);
    await until(() => desk.runs("bound-claude").some((r) => r.message === `broam:need:${pSlow}:${heldSlow}:message`));
    const askSlow = desk.runs("bound-claude").find((r) => r.message === `broam:need:${pSlow}:${heldSlow}:message`)!;
    assert.equal((await desk.over("bound-claude", askSlow.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "bound-claude" } })).blocked?.need?.state === "given");
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    srv.askHoldAfter = 120;
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const [agent, conv] of [["claude-code", "conv-bound-c"], ["codex", "conv-bound-x"], ["antigravity", "conv-bound-a"]] as const) {
      const { xolotlProvider, model } = INSTANCE[agent];
      const session = sessionDigest(agent, conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: xolotlProvider, model, price: 0.5 });
      srv.xolotl.log.push({ at, client: "agents/other", session: `other-${agent}`, provider: xolotlProvider, model, price: 18 });
    }
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 1 r5090355727 + r5090355966 + r5090356899: carry-on obeys ordinary budgets, stays owed across queued refusal, and moves after answer without resuming", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "r2-close", "claude-code", "conv-r2-close");
    await linkThread(srv, desk, "r3-queue", "claude-code", "conv-r3-queue");
    await linkThread(srv, desk, "r7-move", "claude-code", "conv-r7-move");
    await broam.close();

    // --- r5090355727: post-answer carry-on paused in onBeforeDispatch while budget closes is REFUSED at its hook ---
    const h2 = desk.send("r2-close");
    assert.equal((await desk.over("r2-close", h2)).failure?.class, "usage_limit");
    await broam.isHeld("r2-close");
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: carry on check" : undefined);
    const p2 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-close" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h2 }, p2);
    await until(() => desk.runs("r2-close").some((r) => r.message === `broam:need:${p2}:${h2}:message`));
    const ask2 = desk.runs("r2-close").find((r) => r.message === `broam:need:${p2}:${h2}:message`)!;
    assert.equal((await desk.over("r2-close", ask2.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r2-close" } })).blocked?.need?.state === "given");

    const pausedCarry = Promise.withResolvers<void>();
    const sawCarryDispatch = Promise.withResolvers<void>();
    srv.box.onBeforeDispatch = (sent) => {
      if (sent.threadId === "r2-close" && sent.text === AFTER_ASK_CARRY_ON) {
        sawCarryDispatch.resolve();
        return pausedCarry.promise;
      }
      return undefined;
    };
    await broam.open();
    await sawCarryDispatch.promise;
    await broam.close();
    const chkClosed = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "r2-close" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.ok(chkClosed.blocked !== null, "budget is closed before carry-on dispatches");
    srv.box.onBeforeDispatch = () => undefined;
    pausedCarry.resolve();

    await until(() => desk.runs("r2-close").some((r) => /^broam:asked:\d+:message$/u.test(r.message)));
    const carry2 = desk.runs("r2-close").find((r) => /^broam:asked:\d+:message$/u.test(r.message))!;
    const carry2Done = await desk.over("r2-close", carry2.id);
    assert.equal(carry2Done.failure?.class, "usage_limit", "carry-on must be refused when budget closed before hook");
    assert.notEqual(carry2Done.hasWorked, true, "refused carry-on must not spend closed budget");

    // --- r5090355966: plain-ended ask + queued message refused -> opening budget still sends AFTER_ASK_CARRY_ON, NOT Continue on queued run ---
    const { heldRun: h3, queuedRun: q3 } = await holdWithQueued(desk, broam, "r3-queue", "queued behind plain ask");
    const p3 = randomUUID();
    srv.xolotl.holds.delay = 2500;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-queue" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h3 }, p3);
    await until(() => desk.runs("r3-queue").some((r) => r.message === `broam:need:${p3}:${h3}:message`));
    const ask3 = desk.runs("r3-queue").find((r) => r.message === `broam:need:${p3}:${h3}:message`)!;
    assert.equal((await desk.over("r3-queue", ask3.id)).status, "completed");
    srv.xolotl.holds.delay = 0;
    assert.equal((await desk.over("r3-queue", q3)).failure?.class, "usage_limit");
    await broam.isHeld("r3-queue");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r3-queue" } })).blocked?.need?.state === "given");

    const dispatchesBeforeOpen = desk.dispatched.length;
    await broam.open();
    await until(() => desk.dispatched.slice(dispatchesBeforeOpen).some((d) => d.threadId === "r3-queue"));
    const sent3 = desk.dispatched.slice(dispatchesBeforeOpen).find((d) => d.threadId === "r3-queue")!;
    assert.equal(sent3.text, AFTER_ASK_CARRY_ON, "owed original work must be sent as AFTER_ASK_CARRY_ON after queued refusal");
    assert.equal(sent3.manualContinuationOfRunId, undefined, "must NOT natively resume the queued run");
    await until(() => desk.runs("r3-queue").at(-1)?.status === "completed");

    // --- r5090356899: move after an answer sends AFTER_ASK_CARRY_ON as a message to Codex, NEVER resuming the ask run ---
    // Close Claude only while leaving Codex open (10%).
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 0 }, { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 10 }] });
    const h7 = desk.send("r7-move");
    assert.equal((await desk.over("r7-move", h7)).failure?.class, "usage_limit");
    await broam.isHeld("r7-move");
    const p7 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-move" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h7 }, p7);
    await until(() => desk.runs("r7-move").some((r) => r.message === `broam:need:${p7}:${h7}:message`));
    const ask7 = desk.runs("r7-move").find((r) => r.message === `broam:need:${p7}:${h7}:message`)!;
    assert.equal((await desk.over("r7-move", ask7.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r7-move" } })).blocked?.need?.state === "given");

    const moveView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r7-move" } });
    assert.equal(moveView["held-run"], h7);
    assert.equal(moveView.blocked!["another-provider"]?.["provider-instance"], "codex");
    const dispatchesBeforeMove = desk.dispatched.length;
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r7-move" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": h7 });
    await until(() => desk.dispatched.slice(dispatchesBeforeMove).some((d) => d.threadId === "r7-move"));
    const sentMove = desk.dispatched.slice(dispatchesBeforeMove).find((d) => d.threadId === "r7-move")!;
    assert.equal(sentMove.text, AFTER_ASK_CARRY_ON, "move after answer must send AFTER_ASK_CARRY_ON");
    assert.equal(sentMove.manualContinuationOfRunId, undefined, "move after answer must NEVER natively resume the ask run");
    assert.deepEqual(sentMove.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
    await until(() => desk.runs("r7-move").at(-1)?.status === "completed");
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r2-close", "conv-r3-queue", "conv-r7-move"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 1 r5090356207 + r5090356501 + r5090356705: undispatched need retires on newer refusal, concurrent grants while answering add up, and draft retirement survives failed worker write across restart", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "r4-obs", "claude-code", "conv-r4");
    await linkThread(srv, desk, "r5-conc", "claude-code", "conv-r5");
    await linkThread(srv, desk, "r6-draft", "claude-code", "conv-r6");
    await broam.close();

    // --- r5090356207: undispatched held-thread ask retires when a newer refusal replaces its held run ---
    const h4a = desk.send("r4-obs");
    assert.equal((await desk.over("r4-obs", h4a)).failure?.class, "usage_limit");
    await broam.isHeld("r4-obs");

    const releaseRead = Promise.withResolvers<void>();
    let pausedOnce = false;
    srv.box.onRead = (id) => {
      if (id === "r4-obs" && !pausedOnce) {
        pausedOnce = true;
        return releaseRead.promise;
      }
      return undefined;
    };
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r4-obs" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h4a });
    await until(() => pausedOnce);

    // Send a different message while the ask's first read is paused -> refused as h4b!
    const h4b = desk.send("r4-obs");
    assert.equal((await desk.over("r4-obs", h4b)).failure?.class, "usage_limit");
    releaseRead.resolve();
    srv.box.onRead = () => undefined;
    await sleep(80);

    const r4View = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r4-obs" } });
    assert.equal(r4View.state, "held", "stale undispatched ask must not keep state answering");
    assert.equal(r4View["held-run"], h4b, "held-run comes from the present wait (h4b), not obsolete h4a");
    assert.equal(r4View.blocked?.need, null, "obsolete undispatched need is retired");
    const staleGrant = await srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r4-obs" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": h4a });
    assert.deepEqual(staleGrant.refused, { code: "not-held", message: "The thread changed since you saw it." });
    assert.equal(desk.dispatched.filter((d) => d.threadId === "r4-obs").length, 0, "obsolete ask was never dispatched");
    // Because the obsolete undispatched question was genuinely retired, a fresh need.ask for h4b succeeds and dispatches!
    const freshPress = randomUUID();
    const freshAsk = await srv.asked("need.ask", { "change-id": freshPress, thread: { workspace: srv.box.id, thread: "r4-obs" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h4b });
    assert.equal(freshAsk.refused, undefined, "fresh need.ask for the new held-run must succeed once the obsolete ask was retired");
    await until(() => desk.dispatched.some((d) => d.threadId === "r4-obs" && d.commandId === `broam:need:${freshPress}:${h4b}`));

    // --- r5090356501: two concurrent grants naming the same held-run while answering BOTH succeed and add up ---
    const h5 = desk.send("r5-conc");
    assert.equal((await desk.over("r5-conc", h5)).failure?.class, "usage_limit");
    await broam.isHeld("r5-conc");
    const reachedEnd5 = Promise.withResolvers<void>();
    const allowEnd5 = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) => (sent.threadId === "r5-conc" && sent.commandId.startsWith("broam:need:") ? { beforeEnd: (async () => { reachedEnd5.resolve(); await allowEnd5.promise; })(), reply: "2-3 requests: work" } : {});
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r5-conc" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h5 });
    await reachedEnd5.promise;

    const userA = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-a", name: "Ana" } } };
    const userB = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-b", name: "Ben" } } };
    const [gA, gB] = await Promise.all([
      srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r5-conc" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": h5 }, userA),
      srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r5-conc" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": h5 }, userB),
    ]);
    assert.ok(gA.result !== undefined && gB.result !== undefined, "both concurrent grants while answering must succeed");
    const r5Ovs = (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === "r5-conc");
    assert.equal(r5Ovs.length, 2);
    assert.equal(r5Ovs.reduce((sum, o) => sum + (typeof o.amount === "number" ? o.amount : 0), 0), 3, "amounts add up to 3%");

    allowEnd5.resolve();
    await until(() => desk.runs("r5-conc").some((r) => /^broam:asked:\d+:message$/u.test(r.message) && r.status === "completed"));
    const lateGrant = await srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r5-conc" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": h5 }, userA);
    assert.deepEqual(lateGrant.refused, { code: "not-held", message: "The thread changed since you saw it." });

    // --- r5090356705: draft archived + restart stays retired via TurnStore question row ---
    const draftMsgId = `draft-fail-${randomUUID()}`;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r6-draft" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": draftMsgId });
    desk.archive("r6-draft");
    await sleep(60);
    await srv.halt();
    desk.unarchive("r6-draft");
    await srv.restart();
    await until(() => srv.box.isFollowed);

    const r6Before = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r6-draft" } });
    assert.equal(r6Before.state, "blocked", "retired draft must not show answering after restart");
    assert.equal(r6Before.blocked?.need, null);
    const r6Run = desk.send("r6-draft", { messageId: draftMsgId });
    assert.equal((await desk.over("r6-draft", r6Run)).failure?.class, "usage_limit", "retired draft message must be refused normally");
    assert.equal(desk.notes.get(r6Run), undefined, "retired draft must NOT receive estimate note");
    // A brand-new draft press after unarchive succeeds cleanly (supersedes stale row in broam.db).
    const freshDraft = await srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r6-draft" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": `fresh-${randomUUID()}` });
    assert.ok(freshDraft.result !== undefined);
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r4", "conv-r5", "conv-r6"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("ThreadView.continued shows reason while Broam's continued run is in progress (also after restart), clears when ended, and is null for person Continue/message or move", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "cont-open", "claude-code", "conv-cont-open");
    await linkThread(srv, desk, "cont-reset", "claude-code", "conv-cont-reset");
    await linkThread(srv, desk, "cont-ov", "claude-code", "conv-cont-ov");
    await linkThread(srv, desk, "cont-person", "claude-code", "conv-cont-person");
    await linkThread(srv, desk, "cont-move", "claude-code", "conv-cont-move");
    await broam.close();

    // 1. Budget opened -> "Storefront opened on Claude", survives restart while running, clears when ended!
    const hOpen = desk.send("cont-open");
    assert.equal((await desk.over("cont-open", hOpen)).failure?.class, "usage_limit");
    await broam.isHeld("cont-open");
    const holdOpenRun = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) => (sent.threadId === "cont-open" ? { tool: holdOpenRun.promise } : {});
    await broam.open();
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-open" } })).continued !== null);
    const vOpen = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-open" } });
    assert.equal(vOpen.running, true);
    assert.equal(vOpen.continued?.text, "Storefront opened on Claude");
    const atBeforeRestart = vOpen.continued!.at;

    // Restart Broam while the continued run is STILL in progress -> `continued` survives!
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-open" } })).continued !== null);
    const vOpenRestart = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-open" } });
    assert.equal(vOpenRestart.continued?.text, "Storefront opened on Claude");
    assert.equal(vOpenRestart.continued?.at, atBeforeRestart);

    // Once the continued run ends -> `continued` becomes null!
    holdOpenRun.resolve();
    await until(() => desk.runs("cont-open").at(-1)?.status === "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-open" } })).continued === null);

    // 2. Override granted -> "An override was granted" while running, null when ended!
    await broam.close();
    const hOv = desk.send("cont-ov");
    assert.equal((await desk.over("cont-ov", hOv)).failure?.class, "usage_limit");
    await broam.isHeld("cont-ov");
    const holdOvRun = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) => (sent.threadId === "cont-ov" ? { tool: holdOvRun.promise } : {});
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "cont-ov" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": hOv });
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-ov" } })).continued !== null);
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-ov" } })).continued?.text, "An override was granted");
    holdOvRun.resolve();
    await until(() => desk.runs("cont-ov").at(-1)?.status === "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-ov" } })).continued === null);

    // 3. Provider move -> `continued` is null while the moved run is in progress!
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 0 }, { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 10 }] });
    const hMove = desk.send("cont-move");
    assert.equal((await desk.over("cont-move", hMove)).failure?.class, "usage_limit");
    await broam.isHeld("cont-move");
    const holdMoveRun = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) => (sent.threadId === "cont-move" ? { tool: holdMoveRun.promise } : {});
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "cont-move" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": hMove });
    await until(() => desk.runs("cont-move").some((r) => r.status === "running" && r.model.instance === "codex"));
    await sleep(60);
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-move" } })).continued, null, "a move must not show as continued");
    holdMoveRun.resolve();
    await until(() => desk.runs("cont-move").at(-1)?.status === "completed");

    // 4. Person's own message while held -> `continued` is null!
    await broam.close();
    const hPerson = desk.send("cont-person");
    assert.equal((await desk.over("cont-person", hPerson)).failure?.class, "usage_limit");
    await broam.isHeld("cont-person");
    // Open budget, pausing Broam's initial read briefly while a person sends their own message first so no dispatch aborts.
    const releasePersonRead = Promise.withResolvers<void>();
    srv.box.onRead = (id) => (id === "cont-person" ? releasePersonRead.promise : undefined);
    await broam.open();
    const holdPersonRun = Promise.withResolvers<void>();
    const pRun = desk.send("cont-person", { tool: holdPersonRun.promise });
    await until(() => desk.run("cont-person", pRun).status === "running");
    srv.box.onRead = () => undefined;
    releasePersonRead.resolve();
    await sleep(60);
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-person" } })).continued, null, "a person's own message is not Broam's continuation");
    holdPersonRun.resolve();
    await desk.over("cont-person", pRun);

    // 5. Week reset -> "Claude's week reset" while running, null when ended!
    // Storefront already spent ~4% in the current week, so setting its share to 3% closes it cleanly without zeroing share;
    // pushing the next week's reading (`used: 0`) is then what opens it.
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 3 }] });
    await srv.broam.look();
    const hReset = desk.send("cont-reset");
    assert.equal((await desk.over("cont-reset", hReset)).failure?.class, "usage_limit");
    await broam.isHeld("cont-reset");
    await sleep(1100);
    const holdResetRun = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) => (sent.threadId === "cont-reset" ? { tool: holdResetRun.promise } : {});
    const newStart = srv.clock.now;
    srv.xolotl.reads.push({ at: newStart, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: newStart + WEEK, length: WEEK }] });
    await srv.broam.look();
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-reset" } })).continued !== null);
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-reset" } })).continued?.text, "Claude's week reset");
    holdResetRun.resolve();
    await until(() => desk.runs("cont-reset").at(-1)?.status === "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "cont-reset" } })).continued === null);
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-cont-open", "conv-cont-reset", "conv-cont-ov", "conv-cont-person", "conv-cont-move"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.2 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 16 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 10 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 2 r5091026620 + r5091045568: repeated begin hook touches neither hold nor timer, and 200ms polling bound never delays another closed conversation's hook", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "r2-long", "claude-code", "conv-r2-long");
    await linkThread(srv, desk, "r2-bystander", "claude-code", "conv-r2-bystander");
    await linkThread(srv, desk, "r2-repeat", "claude-code", "conv-r2-repeat");
    await broam.close();

    // --- r5091045568: polling hold (quietSince: now, waitsUntil: null every 200ms) never blocks Holds.send for another conversation ---
    const hLong = desk.send("r2-long");
    assert.equal((await desk.over("r2-long", hLong)).failure?.class, "usage_limit");
    await broam.isHeld("r2-long");

    const pLong = randomUUID();
    const longReqStarted = Promise.withResolvers<void>();
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r2-long" && sent.commandId.startsWith("broam:need:")
        ? {
            requests: [1800, 80],
            tool: 350,
            reply: "2-3 requests: long in-flight",
          }
        : {};
    const askedBeforeLong = srv.xolotl.holds.asked.length;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-long" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hLong }, pLong);
    await until(() => desk.runs("r2-long").some((r) => r.message === `broam:need:${pLong}:${hLong}:message` && r.status === "running"));
    const askLong = desk.runs("r2-long").find((r) => r.message === `broam:need:${pLong}:${hLong}:message`)!;
    // Wait past askHoldAfter (80ms) while request 1 (1800ms) is still in flight and Broam is polling every 200ms.
    await sleep(300);
    longReqStarted.resolve();
    const t0 = Date.now();
    const bystanderRun = desk.send("r2-bystander");
    const bystanderDone = await desk.over("r2-bystander", bystanderRun);
    const bystanderElapsed = Date.now() - t0;
    assert.equal(bystanderDone.failure?.class, "usage_limit", "unrelated closed conversation MUST be refused while estimate request is in flight");
    assert.notEqual(bystanderDone.hasWorked, true, "unrelated closed conversation must NOT slip through with hasWorked: true");
    assert.ok(bystanderElapsed < 1200, `bystander hook should not wait behind estimate request (took ${bystanderElapsed}ms)`);

    // Thread A's request 1 finishes and request 2 is cut off by the 200ms poll during the 350ms tool gap.
    assert.equal((await desk.over("r2-long", askLong.id)).failure?.class, "usage_limit");
    const seenLong = srv.xolotl.holds.asked.slice(askedBeforeLong).filter((a) => a.run === askLong.id).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(seenLong, ["answered", "refused"]);

    // --- r5091026620: repeated begin hook for the running ask turn gets the same note and touches neither standing hold nor timer ---
    const hRep = desk.send("r2-repeat");
    assert.equal((await desk.over("r2-repeat", hRep)).failure?.class, "usage_limit");
    await broam.isHeld("r2-repeat");
    const releaseTool = Promise.withResolvers<void>();
    const pRep = randomUUID();
    const askedBeforeRep = srv.xolotl.holds.asked.length;
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r2-repeat" && sent.commandId.startsWith("broam:need:")
        ? { requests: [40, 80], tool: releaseTool.promise, reply: "2-3 requests: repeat hook" }
        : {};
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-repeat" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hRep }, pRep);
    await until(() => desk.runs("r2-repeat").some((r) => r.message === `broam:need:${pRep}:${hRep}:message`));
    const askRep = desk.runs("r2-repeat").find((r) => r.message === `broam:need:${pRep}:${hRep}:message`)!;
    // Wait until the 200ms poll places the hold on r2-repeat during its paused tool step.
    await until(() => broam.isOnHold("r2-repeat", "claude-code"));
    // Fire a repeated begin hook (steer) for the exact same running ask turn!
    await desk.steer("r2-repeat");
    assert.equal(broam.isOnHold("r2-repeat", "claude-code"), true, "repeated begin hook must NOT remove the standing hold");
    releaseTool.resolve();
    assert.equal((await desk.over("r2-repeat", askRep.id)).failure?.class, "usage_limit");
    const seenRep = srv.xolotl.holds.asked.slice(askedBeforeRep).filter((a) => a.run === askRep.id).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(seenRep, ["answered", "refused"], "request 2 must still be refused after repeated begin hook");
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    srv.askHoldAfter = 80;
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r2-long", "conv-r2-bystander", "conv-r2-repeat"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 2 r5091027033 + r5091027781 + r5091035735 + r5091045965: broam:asked ID never gets #isOwn after refused queued run, grants count while queued run runs, lost worker history keeps owed, and newer refused person message ends owed", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await linkThread(srv, desk, "r2-asked-id", "claude-code", "conv-r2-asked-id");
    await linkThread(srv, desk, "r2-grant-q2", "claude-code", "conv-r2-grant-q2");
    await linkThread(srv, desk, "r2-lost-hist", "claude-code", "conv-r2-lost-hist");
    await linkThread(srv, desk, "r2-new-refused", "claude-code", "conv-r2-new-refused");
    await broam.close();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: finish work" : undefined);

    // --- r5091027033: carry-on after a REFUSED queued run uses broam:asked:<number> and is refused when budget closes before hook ---
    const { heldRun: hA, queuedRun: qA } = await holdWithQueued(desk, broam, "r2-asked-id", "queued before ask");
    const pA = randomUUID();
    srv.xolotl.holds.delay = 2500;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-asked-id" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hA }, pA);
    await until(() => desk.runs("r2-asked-id").some((r) => r.message === `broam:need:${pA}:${hA}:message`));
    const askA = desk.runs("r2-asked-id").find((r) => r.message === `broam:need:${pA}:${hA}:message`)!;
    assert.equal((await desk.over("r2-asked-id", askA.id)).status, "completed");
    srv.xolotl.holds.delay = 0;
    assert.equal((await desk.over("r2-asked-id", qA)).failure?.class, "usage_limit", "pre-existing queued run is refused behind plain-ended ask");
    await broam.isHeld("r2-asked-id");

    // Pause carry-on dispatch, close budget before carry-on's hook asks, then release: broam:asked:<n> gets NO #isOwn exemption even after refused qA!
    const sawCarryA = Promise.withResolvers<void>();
    const releaseCarryA = Promise.withResolvers<void>();
    srv.box.onBeforeDispatch = (sent) => {
      if (sent.threadId === "r2-asked-id" && sent.commandId.startsWith("broam:asked:")) {
        sawCarryA.resolve();
        return releaseCarryA.promise;
      }
      return undefined;
    };
    await broam.open();
    await sawCarryA.promise;
    await broam.close();
    srv.box.onBeforeDispatch = () => undefined;
    releaseCarryA.resolve();
    await until(() => desk.runs("r2-asked-id").some((r) => /^broam:asked:\d+:message$/u.test(r.message)));
    const carryA = desk.runs("r2-asked-id").find((r) => /^broam:asked:\d+:message$/u.test(r.message))!;
    const carryADone = await desk.over("r2-asked-id", carryA.id);
    assert.equal(carryADone.failure?.class, "usage_limit", "broam:asked carry-on MUST be refused when budget closed before hook, even after a refused queued run");
    assert.notEqual(carryADone.hasWorked, true);

    // --- r5091027781: grant naming same held-run counts while a pre-existing queued message runs in between ---
    const qRunning = Promise.withResolvers<void>();
    const releaseQ = Promise.withResolvers<void>();
    const hB2 = desk.send("r2-grant-q2");
    const qB2 = desk.send("r2-grant-q2", { tool: (async () => { qRunning.resolve(); await releaseQ.promise; })() });
    assert.equal(desk.run("r2-grant-q2", qB2).status, "queued");
    assert.equal((await desk.over("r2-grant-q2", hB2)).failure?.class, "usage_limit");
    await broam.isHeld("r2-grant-q2");
    const askB2Paused = Promise.withResolvers<void>();
    const releaseAskB2 = Promise.withResolvers<void>();
    const pB2 = randomUUID();
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r2-grant-q2" && sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: (async () => { askB2Paused.resolve(); await releaseAskB2.promise; })(), reply: "2-3 requests: work" }
        : {};
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-grant-q2" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hB2 }, pB2);
    await askB2Paused.promise;
    // Grant 1% while answering -> ask ends plainly, then pre-existing queued qB2 starts running and pauses in tool!
    const userA = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-a", name: "Ana" } } };
    const userB = { caller: { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "user-b", name: "Ben" } } };
    await srv.person("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r2-grant-q2" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": hB2 }, userA);
    releaseAskB2.resolve();
    await qRunning.promise;
    await until(async () => {
      const tv = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r2-grant-q2" } });
      return tv.running && tv.state !== "answering";
    });
    // While qB2 is actively running in between (before carry-on has begun), row is still `owed` so a second grant naming hB2 counts and adds up!
    const g2DuringQ = await srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r2-grant-q2" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2, "held-run": hB2 }, userB);
    assert.ok(g2DuringQ.result !== undefined, "grant naming held-run MUST count while pre-existing queued run is running before carry-on");
    const ovsB2 = (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === "r2-grant-q2");
    assert.equal(ovsB2.reduce((sum, o) => sum + (typeof o.amount === "number" ? o.amount : 0), 0), 3);
    releaseQ.resolve();
    await until(() => desk.runs("r2-grant-q2").some((r) => /^broam:asked:\d+:message$/u.test(r.message) && r.status === "completed"));
    const g3AfterCarry = await srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r2-grant-q2" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": hB2 }, userA);
    assert.deepEqual(g3AfterCarry.refused, { code: "not-held", message: "The thread changed since you saw it." });
    desk.onDispatchedScript = undefined;

    // --- r5091035735: lost markNeedRun & recordNeedAnswer + restart + queued refusal keeps `owed` intact ---
    const { heldRun: hC, queuedRun: qC } = await holdWithQueued(desk, broam, "r2-lost-hist", "queued behind ask");
    const pC = randomUUID();
    srv.xolotl.holds.delay = 2500;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-lost-hist" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hC }, pC);
    await until(() => desk.runs("r2-lost-hist").some((r) => r.message === `broam:need:${pC}:${hC}:message`));
    const askC = desk.runs("r2-lost-hist").find((r) => r.message === `broam:need:${pC}:${hC}:message`)!;
    assert.equal((await desk.over("r2-lost-hist", askC.id)).status, "completed");
    srv.xolotl.holds.delay = 0;
    assert.equal((await desk.over("r2-lost-hist", qC)).failure?.class, "usage_limit");
    // Simulate completely lost worker history writes (`ask_run`, `ask_began_at`, `answered_at`, `answer` all NULL) across restart!
    await broam.isHeld("r2-lost-hist");
    await srv.halt();
    srv.simulateLostNeedHistory(srv.box.id, "r2-lost-hist");
    await srv.restart();
    await broam.isHeld("r2-lost-hist");
    const lostView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r2-lost-hist" } });
    assert.equal(lostView.state, "held", "lost worker history must not revert thread to answering");
    assert.equal(lostView["held-run"], hC, "TurnStore question row preserves held-run despite lost worker history");
    const beforeOpenC = desk.dispatched.length;
    await broam.open();
    await until(() => desk.dispatched.slice(beforeOpenC).some((d) => d.threadId === "r2-lost-hist" && d.commandId.startsWith("broam:asked:")));
    const sentC = desk.dispatched.slice(beforeOpenC).find((d) => d.threadId === "r2-lost-hist")!;
    assert.equal(sentC.text, AFTER_ASK_CARRY_ON, "owed carry-on still fires after lost worker history + queued refusal + restart");
    await until(() => desk.runs("r2-lost-hist").every((r) => r.endedAt !== null));
    await broam.close();

    // --- r5091045965: a brand-new person message sent after the question began ends `owed`, EVEN WHEN REFUSED ---
    const hD = desk.send("r2-new-refused");
    assert.equal((await desk.over("r2-new-refused", hD)).failure?.class, "usage_limit");
    await broam.isHeld("r2-new-refused");
    const pD = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r2-new-refused" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hD }, pD);
    await until(() => desk.runs("r2-new-refused").some((r) => r.message === `broam:need:${pD}:${hD}:message`));
    const askD = desk.runs("r2-new-refused").find((r) => r.message === `broam:need:${pD}:${hD}:message`)!;
    assert.equal((await desk.over("r2-new-refused", askD.id)).failure?.class, "usage_limit");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r2-new-refused" } })).blocked?.need?.state === "given");

    // While budget is still CLOSED, person sends a brand-new message -> refused at hook, AND ends `owed`!
    const newPersonMsg = desk.send("r2-new-refused");
    assert.equal((await desk.over("r2-new-refused", newPersonMsg)).failure?.class, "usage_limit");
    const afterNewRefused = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r2-new-refused" } });
    assert.equal(afterNewRefused["held-run"], newPersonMsg, "held-run advances to the person's new refused message");
    assert.equal(afterNewRefused.blocked?.need, null, "refused new person message ends owed question");

    const beforeOpenD = desk.dispatched.length;
    await broam.open();
    await until(() => desk.dispatched.slice(beforeOpenD).some((d) => d.threadId === "r2-new-refused"));
    const sentD = desk.dispatched.slice(beforeOpenD).find((d) => d.threadId === "r2-new-refused")!;
    assert.ok(!sentD.commandId.startsWith("broam:asked:"), "must NOT send obsolete post-ask carry-on after a newer refused person message");
    assert.notEqual(sentD.text, AFTER_ASK_CARRY_ON);
    assert.equal(sentD.manualContinuationOfRunId, newPersonMsg, "resumes the person's newer refused message directly");
    await until(() => desk.runs("r2-new-refused").every((r) => r.endedAt !== null));
    assert.deepEqual(srv.said, []);
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r2-asked-id", "conv-r2-grant-q", "conv-r2-grant-q2", "conv-r2-lost-hist", "conv-r2-new-refused"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 2 r5091045766: reserve pays 100% of a solo question interval (even with multiple requests) and time-proportional share of a mixed interval", async () => {
    const { Store } = await import("../src/store/store.ts");
    const { TurnStore } = await import("../src/store/turn-store.ts");
    const { Budgets } = await import("../src/budgets/budgets.ts");
    const { Labels } = await import("../src/labels/labels.ts");
    const { Counting } = await import("../src/budgets/counting.ts");
    const { Pools } = await import("../src/pools/pools.ts");
    const { purposesOf } = await import("../src/workspaces/whose.ts");
    const { MONDAY } = await import("./told.ts");

    const store = new Store(null);
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    let now = MONDAY + 2 * INTERVAL;
    store.join({ workspace: "env-1", name: "box", address: "http://box", clients: ["c1"], token: "t1", session: "{}" }, MONDAY);
    store.saveProjects([{ workspace: "env-1", id: "shop", name: "Shop" }]);
    store.saveThreads([
      { workspace: "env-1", id: "t-solo", project: "shop", title: "Solo", parent: null, group: null, latestRun: "r-solo", latestRunAt: MONDAY },
      { workspace: "env-1", id: "t-mixed", project: "shop", title: "Mixed", parent: null, group: null, latestRun: "r-mixed", latestRunAt: MONDAY },
      { workspace: "env-1", id: "t-boundary", project: "shop", title: "Boundary", parent: null, group: null, latestRun: "r-b", latestRunAt: MONDAY },
      { workspace: "env-1", id: "t-inv", project: "shop", title: "Invariant", parent: null, group: null, latestRun: "r-inv", latestRunAt: MONDAY },
    ]);
    store.saveSessions("env-1", "t-solo", "r-solo", ["s-solo"], MONDAY);
    store.saveSessions("env-1", "t-mixed", "r-mixed", ["s-mixed"], MONDAY);
    store.saveSessions("env-1", "t-boundary", "r-b", ["s-boundary"], MONDAY);
    store.beginAccount("claude", "acc-1", MONDAY);
    const resetsAt = MONDAY + WEEK;
    const limit = { provider: "claude" as const, account: "acc-1", window: "7d", length: WEEK };
    store.recordReadings([{ ...limit, at: MONDAY - 10, used: 0, resetsAt }], true, MONDAY - 10);
    store.recordReadings([{ ...limit, at: MONDAY + INTERVAL - 10, used: 20, resetsAt }], true, MONDAY + INTERVAL - 10);
    store.recordReadings([{ ...limit, at: MONDAY + 2 * INTERVAL - 10, used: 40, resetsAt }], true, MONDAY + 2 * INTERVAL - 10);
    store.setState("started-at", MONDAY);
    store.setState("intervals-from", MONDAY);
    store.setState("intervals-to", MONDAY + 2 * INTERVAL);
    store.addChange({ id: "c-lim", action: "shares.save", at: MONDAY, by, setsLimit: true, answer: {}, replaced: null });

    const turnStore = new TurnStore(null);

    // Interval 1 (`MONDAY`): t-solo has ONLY an ask run (20s) with 4 requests totaling 20% -> reserve pays ALL 20%!
    const soloPress = store.addNeed({ changeId: "p-solo", workspace: "env-1", thread: "t-solo", heldRun: "h1", messageId: "m-solo", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: MONDAY + 10, by })!;
    store.markNeedRun(soloPress.number, "ask-solo", MONDAY + 10);
    store.recordNeedAnswer(soloPress.number, "ask-solo", MONDAY + 10, MONDAY + 30, { kind: "none" });
    turnStore.recordRunBegan("env-1", "t-solo", "ask-solo", MONDAY + 10, { provider: "claude", kind: "asked", needNumber: soloPress.number, needAdmittedAt: MONDAY + 10, beganMs: (MONDAY + 10) * 1000 });
    turnStore.recordRunEnded("env-1", "t-solo", "ask-solo", MONDAY + 30, (MONDAY + 30) * 1000);
    store.recordInterval({
      start: MONDAY,
      usage: [{ account: "acc-1", client: "c1", session: "s-solo", provider: "claude", model: "claude-opus-5-6", requests: 4, tokens: 4000, price: 200, unpricedTokens: 0 }],
    });

    // Interval 2 (`MONDAY + INTERVAL`): t-mixed has an ordinary admitted run (60s) AND an ask run (20s) totaling 20% -> reserve pays 20 / (20 + 60) = 25% of 20% = 5%!
    const t2 = MONDAY + INTERVAL;
    const mixedPress = store.addNeed({ changeId: "p-mixed", workspace: "env-1", thread: "t-mixed", heldRun: "h2", messageId: "m-mixed", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: t2 + 10, by })!;
    store.markNeedRun(mixedPress.number, "ask-mixed", t2 + 10);
    store.recordNeedAnswer(mixedPress.number, "ask-mixed", t2 + 10, t2 + 30, { kind: "none" });
    turnStore.recordRunBegan("env-1", "t-mixed", "ask-mixed", t2 + 10, { provider: "claude", kind: "asked", needNumber: mixedPress.number, needAdmittedAt: t2 + 10, beganMs: (t2 + 10) * 1000 });
    turnStore.recordRunEnded("env-1", "t-mixed", "ask-mixed", t2 + 30, (t2 + 30) * 1000);
    turnStore.recordRunBegan("env-1", "t-mixed", "ord-mixed", t2 + 40, { provider: "claude", kind: "ordinary", beganMs: (t2 + 40) * 1000 });
    turnStore.recordRunEnded("env-1", "t-mixed", "ord-mixed", t2 + 100, (t2 + 100) * 1000);
    store.recordInterval({
      start: t2,
      usage: [{ account: "acc-1", client: "c1", session: "s-mixed", provider: "claude", model: "claude-opus-5-6", requests: 4, tokens: 4000, price: 200, unpricedTokens: 0 }],
    });

    // Interval 3 (`MONDAY + 2 * INTERVAL`): r5092040667 — ask run ended 1 ms before boundary, answeredAt recorded 2 s after boundary, ordinary run lasts 4 s in new interval -> reserve pays 0!
    const t3 = MONDAY + 2 * INTERVAL;
    store.recordReadings([{ ...limit, at: t3 + INTERVAL - 10, used: 60, resetsAt }], true, t3 + INTERVAL - 10);
    store.setState("intervals-to", t3 + INTERVAL);
    now = t3 + INTERVAL;
    const bPress = store.addNeed({ changeId: "p-boundary", workspace: "env-1", thread: "t-boundary", heldRun: "h3", messageId: "m-boundary", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: t3 - 10, by })!;
    store.markNeedRun(bPress.number, "ask-boundary", t3 - 10);
    store.recordNeedAnswer(bPress.number, "ask-boundary", t3 - 10, t3 + 2, { kind: "none" });
    turnStore.recordRunBegan("env-1", "t-boundary", "ask-boundary", t3 - 10, { provider: "claude", kind: "asked", needNumber: bPress.number, needAdmittedAt: t3 - 10, beganMs: (t3 - 10) * 1000 });
    turnStore.recordRunEnded("env-1", "t-boundary", "ask-boundary", t3 + 2, t3 * 1000 - 1);
    turnStore.recordRunBegan("env-1", "t-boundary", "ord-t3", t3, { provider: "claude", kind: "ordinary", beganMs: t3 * 1000 + 100 });
    turnStore.recordRunEnded("env-1", "t-boundary", "ord-t3", t3 + 5, t3 * 1000 + 4100);
    store.recordInterval({
      start: t3,
      usage: [{ account: "acc-1", client: "c1", session: "s-boundary", provider: "claude", model: "claude-opus-5-6", requests: 2, tokens: 2000, price: 200, unpricedTokens: 0 }],
    });

    const budgets = new Budgets(store);
    const labels = new Labels(store, () => budgets.now().covers, () => now);
    const counting = new Counting(store, { budgets, held: () => [], runSpans: () => turnStore.runSpans() });
    const pools = new Pools(store, { intervals: async () => ({ next: now, intervals: [] }), accounts: async () => [] }, [], purposesOf(store, labels), counting, () => now);
    pools.pass();

    const paid = store.paidBack(limit).filter(({ kind }) => kind === "need");
    const paidSolo = paid.find(({ interval }) => interval === MONDAY);
    const paidMixed = paid.find(({ interval }) => interval === t2);
    const paidBoundary = paid.find(({ interval }) => interval === t3);
    assert.ok(paidSolo !== undefined && Math.abs(paidSolo.percent - 20) < 0.05, `solo interval must pay all 20% from reserve (got ${paidSolo?.percent})`);
    assert.ok(paidMixed !== undefined && Math.abs(paidMixed.percent - 5) < 0.05, `mixed interval must pay time-proportional 5% from reserve (got ${paidMixed?.percent})`);
    assert.equal(paidBoundary, undefined, `r5092040667: interval after ended ask span must pay 0 from reserve (got ${paidBoundary?.percent})`);

    // Interval invariance through full Counting/Pools pass (including Round 6 r5093405326): counting t4 right at
    // t4 + INTERVAL BEFORE markNeedRun, recordNeedAnswer, or late span ends arrive produces the exact same paidBack
    // and counted records as recounting t4 later once markNeedRun, recordNeedAnswer, and late ends/begins arrive!
    const t4 = MONDAY + 3 * INTERVAL;
    store.saveSessions("env-1", "t-inv", "r-inv", ["s-inv"], t4);
    store.recordReadings([{ ...limit, at: t4 + INTERVAL - 10, used: 80, resetsAt }], true, t4 + INTERVAL - 10);
    store.setState("intervals-to", t4 + INTERVAL);
    now = t4 + INTERVAL;
    const invPress = store.addNeed({ changeId: "p-inv", workspace: "env-1", thread: "t-inv", heldRun: "h4", messageId: "m-inv", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: t4 + 10, by })!;
    // Intentionally hold store.markNeedRun and store.recordNeedAnswer until AFTER the first count!
    turnStore.recordRunBegan("env-1", "t-inv", "ask-inv", t4 + 10, { provider: "claude", kind: "asked", needNumber: invPress.number, needAdmittedAt: t4 + 10, beganMs: (t4 + 10) * 1000 });
    turnStore.recordRunBegan("env-1", "t-inv", "ord-inv", t4 + 60, { provider: "claude", kind: "ordinary", beganMs: (t4 + 60) * 1000 });
    store.recordInterval({
      start: t4,
      usage: [{ account: "acc-1", client: "c1", session: "s-inv", provider: "claude", model: "claude-opus-5-6", requests: 4, tokens: 4000, price: 200, unpricedTokens: 0 }],
    });
    pools.pass();
    const paidBeforeLate = store.paidBack(limit).filter(({ interval }) => interval === t4);
    const countedBeforeLate = store.counted(limit).find(({ interval }) => interval === t4);
    // Pass 1 must already pay ~10.94% (= 20 * 290 / (290 + 240)) from reserve even with markNeedRun not delivered yet!
    const expectedT4 = 20 * (290 / (290 + 240));
    assert.equal(paidBeforeLate.length, 1, "t4 reserve payment must be written on first pass before markNeedRun arrives");
    assert.equal(paidBeforeLate[0]!.allowance, `need-${invPress.number}`);
    assert.ok(Math.abs(paidBeforeLate[0]!.percent - expectedT4) < 0.05, `expected ~${expectedT4.toFixed(2)}% on first pass, got ${paidBeforeLate[0]!.percent}`);

    // Now deliver the late worker history (markNeedRun + recordNeedAnswer) AND late span ends/begins AFTER t4 + INTERVAL, and recount t4.
    store.markNeedRun(invPress.number, "ask-inv", t4 + 10);
    store.recordNeedAnswer(invPress.number, "ask-inv", t4 + 10, t4 + INTERVAL + 12, { kind: "none" });
    turnStore.recordRunEnded("env-1", "t-inv", "ask-inv", t4 + INTERVAL + 12, (t4 + 30) * 1000);
    turnStore.recordRunEnded("env-1", "t-inv", "ord-inv", t4 + INTERVAL + 15, (t4 + 120) * 1000);
    turnStore.recordRunBegan("env-1", "t-inv", "ord-inv-late", t4 + INTERVAL + 20, { provider: "claude", kind: "ordinary", beganMs: (t4 + 150) * 1000 });
    store.uncountFrom(limit, t4);
    store.setReached(limit, t4);
    pools.pass();
    const paidAfterLate = store.paidBack(limit).filter(({ interval }) => interval === t4);
    const countedAfterLate = store.counted(limit).find(({ interval }) => interval === t4);
    assert.deepEqual(paidAfterLate, paidBeforeLate, "r5093405326: recounting after late markNeedRun, recordNeedAnswer, and run_span ends/begins must write the exact same reserve payment");
    assert.deepEqual(countedAfterLate, countedBeforeLate, "r5093405326: recounting after late history and run_span ends/begins must write the exact same counted row");

    turnStore.close();
    store.close();
  });

  test("round 3 r5092051504 + r5092051643 + r5092041047 + r5092051802: restart with queued message, open/close during answer, queued newer person message vs taken out, and undispatched press grant guard", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    srv.askHoldAfter = 250;
    await srv.restart();
    await until(() => srv.box.isFollowed);

    await linkThread(srv, desk, "r3-restart-q", "claude-code", "conv-r3-restart-q");
    await linkThread(srv, desk, "r3-flip", "claude-code", "conv-r3-flip");
    await linkThread(srv, desk, "r3-queued-new", "claude-code", "conv-r3-queued-new");
    await linkThread(srv, desk, "r3-queued-out", "claude-code", "conv-r3-queued-out");
    await linkThread(srv, desk, "r3-stale-grant", "claude-code", "conv-r3-stale-grant");
    await broam.close();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: finish work" : undefined);

    // --- r5092051504: queued message during estimate + restart still resumes polling bound from TurnStore.question ---
    const r1Release = Promise.withResolvers<void>();
    const r2Release = Promise.withResolvers<void>();
    const r3Release = Promise.withResolvers<void>();
    const r4Release = Promise.withResolvers<void>();
    const readPaused5 = Promise.withResolvers<void>();
    const readRelease5 = Promise.withResolvers<void>();
    const takeoverRelease5 = Promise.withResolvers<void>();
    try {
    const h1 = desk.send("r3-restart-q");
    assert.equal((await desk.over("r3-restart-q", h1)).failure?.class, "usage_limit");
    await broam.isHeld("r3-restart-q");
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r3-restart-q" && sent.commandId.startsWith("broam:need:")
        ? { requests: [10, 10, 10], tool: r1Release.promise, reply: "2-4 requests: work" }
        : {};
    const p1 = randomUUID();
    const sess1 = sessionDigest("claude-code", "conv-r3-restart-q");
    const askStart1 = srv.xolotl.holds.asked.length;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-restart-q" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h1 }, p1);
    // Wait until the ask run's begin hook has admitted it AND request 1 completed (now paused in `tool` between request 1 and request 2).
    await until(() => desk.runs("r3-restart-q").some((r) => r.message === `broam:need:${p1}:${h1}:message` && r.hasWorked));
    // Queue another message while ask is running, then restart Broam so ThreadSeen.latest is null!
    const q1 = desk.send("r3-restart-q");
    assert.equal(desk.run("r3-restart-q", q1).status, "queued");
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r3-restart-q" } })).state === "answering");
    // Wait longer than askHoldAfter (250 ms) + several 200 ms poll periods so the single timer catches the quiet gap.
    await until(() => srv.xolotl.holds.held.includes(sess1), 4000);
    r1Release.resolve();
    const askRun1 = desk.runs("r3-restart-q").find((r) => r.message === `broam:need:${p1}:${h1}:message`)!;
    assert.equal((await desk.over("r3-restart-q", askRun1.id)).failure?.class, "usage_limit");
    const outcomes1 = srv.xolotl.holds.asked.slice(askStart1).filter((a) => a.session === sess1).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(outcomes1, ["answered", "refused"], `r5092051504: expected answered, refused after restart with queued msg, got ${outcomes1.join(", ")}`);
    desk.empty("r3-restart-q");
    // Archive finished sub-case thread so subsequent open/close toggles do not race with its leftover hold.
    desk.archive("r3-restart-q");
    await broam.isHeld("r3-restart-q", false);

    // --- r5092051643: budget opens briefly and closes while estimate answers -> bound hold stands again ---
    const h2 = desk.send("r3-flip");
    assert.equal((await desk.over("r3-flip", h2)).failure?.class, "usage_limit");
    await broam.isHeld("r3-flip");
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r3-flip" && sent.commandId.startsWith("broam:need:")
        ? { requests: [10, 10, 10], tool: r2Release.promise, reply: "2-4 requests: work" }
        : {};
    const p2 = randomUUID();
    const sess2 = sessionDigest("claude-code", "conv-r3-flip");
    const askStart2 = srv.xolotl.holds.asked.length;
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-flip" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h2 }, p2);
    await until(() => desk.runs("r3-flip").some((r) => r.message === `broam:need:${p2}:${h2}:message` && r.hasWorked));
    await until(() => srv.xolotl.holds.held.includes(sess2), 4000);
    await broam.open();
    await until(() => !srv.xolotl.holds.held.includes(sess2), 4000);
    await broam.close();
    const check2 = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "r3-flip" }, project: "project-1", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.ok(check2.blocked !== null, "turn.check must report blocked after budget re-closes");
    await until(() => srv.xolotl.holds.held.includes(sess2), 1500);
    r2Release.resolve();
    const askRun2 = desk.runs("r3-flip").find((r) => r.message === `broam:need:${p2}:${h2}:message`)!;
    assert.equal((await desk.over("r3-flip", askRun2.id)).failure?.class, "usage_limit");
    const outcomes2 = srv.xolotl.holds.asked.slice(askStart2).filter((a) => a.session === sess2).map((a) => (a.isRefused ? "refused" : "answered"));
    assert.deepEqual(outcomes2, ["answered", "refused"], `r5092051643: bound hold must re-stand when budget re-closes (got ${outcomes2.join(", ")})`);
    desk.archive("r3-flip");
    await broam.isHeld("r3-flip", false);

    // --- r5092041047 (a): new person message queued during estimate, held by Stop -> budget opens -> runs person's message, NOT broam:asked ---
    const h3 = desk.send("r3-queued-new");
    assert.equal((await desk.over("r3-queued-new", h3)).failure?.class, "usage_limit");
    await broam.isHeld("r3-queued-new");
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r3-queued-new" && sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: r3Release.promise, reply: "2-4 requests: old work" }
        : {};
    const p3 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-queued-new" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h3 }, p3);
    await until(() => desk.runs("r3-queued-new").some((r) => r.message === `broam:need:${p3}:${h3}:message` && r.reply !== undefined));
    const newQueued3 = desk.send("r3-queued-new", {}, "new person replacement message");
    assert.equal(desk.run("r3-queued-new", newQueued3).status, "queued");
    r3Release.resolve();
    const askRun3 = desk.runs("r3-queued-new").find((r) => r.message === `broam:need:${p3}:${h3}:message`)!;
    assert.equal((await desk.over("r3-queued-new", askRun3.id)).failure?.class, "usage_limit");
    assert.equal(desk.run("r3-queued-new", newQueued3).status, "queued", "new person message stays held in queue behind Stop refusal");
    await broam.isHeld("r3-queued-new");
    const dispatchesBefore3 = desk.dispatched.length;
    await broam.open();
    assert.equal((await desk.over("r3-queued-new", newQueued3)).status, "completed", "new queued person message must run when budget opens");
    await until(() => desk.runs("r3-queued-new").every((r) => r.endedAt !== null));
    const sent3 = desk.dispatched.slice(dispatchesBefore3).filter((d) => d.threadId === "r3-queued-new");
    assert.ok(!sent3.some((d) => d.commandId.startsWith("broam:asked:")), "must NOT dispatch broam:asked ahead of queued newer person message");
    assert.ok(!sent3.some((d) => d.manualContinuationOfRunId === askRun3.id), "must NOT resume the estimate run");
    await broam.close();

    // --- r5092041047 (b): if that queued new person message is taken out of the queue before reopening, owed stays and broam:asked runs ---
    const h4 = desk.send("r3-queued-out");
    assert.equal((await desk.over("r3-queued-out", h4)).failure?.class, "usage_limit");
    await broam.isHeld("r3-queued-out");
    desk.onDispatchedScript = (sent) =>
      sent.threadId === "r3-queued-out" && sent.commandId.startsWith("broam:need:")
        ? { beforeEnd: r4Release.promise, reply: "2-4 requests: old work" }
        : {};
    const p4 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-queued-out" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h4 }, p4);
    await until(() => desk.runs("r3-queued-out").some((r) => r.message === `broam:need:${p4}:${h4}:message` && r.reply !== undefined));
    const removedMsg4 = desk.send("r3-queued-out", {}, "temporary queued message");
    assert.equal(desk.run("r3-queued-out", removedMsg4).status, "queued");
    r4Release.resolve();
    const askRun4 = desk.runs("r3-queued-out").find((r) => r.message === `broam:need:${p4}:${h4}:message`)!;
    assert.equal((await desk.over("r3-queued-out", askRun4.id)).failure?.class, "usage_limit");
    desk.empty("r3-queued-out");
    await broam.isHeld("r3-queued-out");
    const dispatchesBefore4 = desk.dispatched.length;
    await broam.open();
    await until(() => desk.dispatched.slice(dispatchesBefore4).some((d) => d.threadId === "r3-queued-out" && d.commandId.startsWith("broam:asked:")));
    await until(() => desk.runs("r3-queued-out").every((r) => r.endedAt !== null));
    await broam.close();
    desk.onDispatchedScript = undefined;

    // --- r5092051802: undispatched need.ask press must NOT make stale held-run grantable when another person message takes over in preparing ---
    const h5 = desk.send("r3-stale-grant");
    assert.equal((await desk.over("r3-stale-grant", h5)).failure?.class, "usage_limit");
    await broam.isHeld("r3-stale-grant");
    let pausedFirst5 = false;
    srv.box.onRead = (tid) => {
      if (tid === "r3-stale-grant" && !pausedFirst5) {
        pausedFirst5 = true;
        readPaused5.resolve();
        return readRelease5.promise;
      }
      return undefined;
    };
    const p5 = randomUUID();
    await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r3-stale-grant" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h5 }, p5);
    await readPaused5.promise;
    // Different person's message starts and stays in preparing (`prepares`) so thread is running and estimate has NOT been dispatched!
    const takeoverRun = desk.send("r3-stale-grant", { prepares: takeoverRelease5.promise }, "different person takeover");
    await until(() => desk.run("r3-stale-grant", takeoverRun).status === "preparing");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r3-stale-grant" } })).running === true);
    const staleView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r3-stale-grant" } });
    assert.equal(staleView["held-run"], null, "r5092051802: undispatched press with active takeover run must NOT expose stale held-run");
    const staleGrant = await srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "r3-stale-grant" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": h5 });
    assert.deepEqual(staleGrant.refused, { code: "not-held", message: "The thread changed since you saw it." }, "r5092051802: grant for stale held-run must be refused when another run took over before dispatch");
    srv.box.onRead = () => undefined;
    readRelease5.resolve();
    await until(() => desk.runs("r3-stale-grant").every((r) => !r.message.startsWith("broam:need:")));
    takeoverRelease5.resolve();
    await desk.over("r3-stale-grant", takeoverRun);
    assert.deepEqual(srv.said, []);
    } finally {
      desk.onDispatchedScript = undefined;
      srv.box.onRead = () => undefined;
      r1Release.resolve();
      r2Release.resolve();
      r3Release.resolve();
      r4Release.resolve();
      readRelease5.resolve();
      takeoverRelease5.resolve();
    }
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r3-restart-q", "conv-r3-flip", "conv-r3-queued-new", "conv-r3-queued-out", "conv-r3-stale-grant"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 4 r5092451796: queued replacement behind older queued work holds back carry-on without writing gone, and removing it restores carry-on (also across restart)", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    await linkThread(srv, desk, "r4-cancel-grant", "claude-code", "conv-r4-cancel-grant");
    await linkThread(srv, desk, "r4-cancel-restart", "claude-code", "conv-r4-cancel-restart");
    await broam.close();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: finish original work" : undefined);

    const askPauseA = Promise.withResolvers<void>();
    const oldPauseA = Promise.withResolvers<void>();
    const askPauseB = Promise.withResolvers<void>();
    const oldPauseB = Promise.withResolvers<void>();
    try {
      // --- Case A: reviewer's exact reproduction — pre-existing queued work + queued replacement + grant while paused before Stop ---
      const hA = desk.send("r4-cancel-grant");
      // Queue pre-existing work BEFORE asking (`askedAt <= ask.began`) and pause it while it runs under the grant.
      const qOldA = desk.send("r4-cancel-grant", { beforeEnd: oldPauseA.promise }, "pre-existing queued work A");
      assert.equal(desk.run("r4-cancel-grant", qOldA).status, "queued");
      assert.equal((await desk.over("r4-cancel-grant", hA)).failure?.class, "usage_limit");
      await broam.isHeld("r4-cancel-grant");

      desk.onDispatchedScript = (sent) =>
        sent.threadId === "r4-cancel-grant" && sent.commandId.startsWith("broam:need:")
          ? { beforeEnd: askPauseA.promise, reply: "2-4 requests: finish original work" }
          : {};
      const pA = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r4-cancel-grant" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hA }, pA);
      await until(() => desk.runs("r4-cancel-grant").some((r) => r.message === `broam:need:${pA}:${hA}:message` && r.reply !== undefined));
      const askRunA = desk.runs("r4-cancel-grant").find((r) => r.message === `broam:need:${pA}:${hA}:message`)!;

      // Queue newer replacement AND grant while the estimate is still paused before Stop.
      const qNewA = desk.send("r4-cancel-grant", {}, "newer replacement message A");
      assert.equal(desk.run("r4-cancel-grant", qNewA).status, "queued");
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "r4-cancel-grant" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5, "held-run": hA });

      // Release Stop -> estimate ends plainly under the grant, and pre-existing `qOldA` begins and pauses.
      let readsDuringOldA = 0;
      srv.box.onRead = (tid) => {
        if (tid === "r4-cancel-grant" && desk.run("r4-cancel-grant", qOldA).status === "running") readsDuringOldA++;
        return undefined;
      };
      askPauseA.resolve();
      assert.equal((await desk.over("r4-cancel-grant", askRunA.id)).status, "completed");
      await until(() => desk.run("r4-cancel-grant", qOldA).status === "running" && desk.run("r4-cancel-grant", qOldA).hasWorked === true);
      // Wait for Broam (`#decide` / `#checkOwed`) to read the thread while `qOldA` is running and `qNewA` is waiting in the queue!
      await until(() => readsDuringOldA >= 1);
      srv.box.onRead = () => undefined;
      await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r4-cancel-grant" } })).running === true);

      // Remove ONLY the newer replacement `qNewA` from the queue, then let `qOldA` finish!
      const dispBeforeCarryA = desk.dispatched.length;
      desk.cancelQueued("r4-cancel-grant", qNewA);
      oldPauseA.resolve();
      assert.equal((await desk.over("r4-cancel-grant", qOldA)).status, "completed");

      // Carry-on MUST be sent automatically by Broam because `qNewA` never ran!
      await until(() => desk.dispatched.slice(dispBeforeCarryA).some((d) => d.threadId === "r4-cancel-grant" && d.commandId.startsWith("broam:asked:")), 6000);
      const carryA = desk.dispatched.slice(dispBeforeCarryA).find((d) => d.threadId === "r4-cancel-grant" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(carryA.text, OVERRIDE_AFTER_ASK_CARRY_ON);
      await until(() => desk.runs("r4-cancel-grant").every((r) => r.endedAt !== null));
      // Withdraw the override on Case A before starting Case B.
      for (const ov of (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === "r4-cancel-grant" && o.state === "open")) {
        await srv.change("override.withdraw", { override: ov.id });
      }
      desk.archive("r4-cancel-grant");

      // --- Case B: same setup behind pre-existing queued work, with a Broam restart between taking out the replacement and going on ---
      const hB = desk.send("r4-cancel-restart");
      const qOldB = desk.send("r4-cancel-restart", { beforeEnd: oldPauseB.promise }, "pre-existing queued work B");
      assert.equal(desk.run("r4-cancel-restart", qOldB).status, "queued");
      assert.equal((await desk.over("r4-cancel-restart", hB)).failure?.class, "usage_limit");
      await broam.isHeld("r4-cancel-restart");

      desk.onDispatchedScript = (sent) =>
        sent.threadId === "r4-cancel-restart" && sent.commandId.startsWith("broam:need:")
          ? { beforeEnd: askPauseB.promise, reply: "2-4 requests: finish original work B" }
          : {};
      const pB = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r4-cancel-restart" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hB }, pB);
      await until(() => desk.runs("r4-cancel-restart").some((r) => r.message === `broam:need:${pB}:${hB}:message` && r.reply !== undefined));
      const askRunB = desk.runs("r4-cancel-restart").find((r) => r.message === `broam:need:${pB}:${hB}:message`)!;

      const qNewB = desk.send("r4-cancel-restart", {}, "newer replacement message B");
      assert.equal(desk.run("r4-cancel-restart", qNewB).status, "queued");
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "r4-cancel-restart" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5, "held-run": hB });

      let readsDuringOldB = 0;
      srv.box.onRead = (tid) => {
        if (tid === "r4-cancel-restart" && desk.run("r4-cancel-restart", qOldB).status === "running") readsDuringOldB++;
        return undefined;
      };
      askPauseB.resolve();
      assert.equal((await desk.over("r4-cancel-restart", askRunB.id)).status, "completed");
      await until(() => desk.run("r4-cancel-restart", qOldB).status === "running" && desk.run("r4-cancel-restart", qOldB).hasWorked === true);
      await until(() => readsDuringOldB >= 1);
      srv.box.onRead = () => undefined;

      // Withdraw grant so thread stays blocked when `qOldB` finishes, take `qNewB` out of the queue, let `qOldB` finish, THEN restart Broam!
      for (const ov of (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === "r4-cancel-restart" && o.state === "open")) {
        await srv.change("override.withdraw", { override: ov.id });
      }
      desk.cancelQueued("r4-cancel-restart", qNewB);
      oldPauseB.resolve();
      assert.equal((await desk.over("r4-cancel-restart", qOldB)).status, "completed");
      await broam.isHeld("r4-cancel-restart");

      await srv.restart();
      await until(() => srv.box.isFollowed);
      await broam.isHeld("r4-cancel-restart");

      const dispBeforeCarryB = desk.dispatched.length;
      await broam.open();
      await until(() => desk.dispatched.slice(dispBeforeCarryB).some((d) => d.threadId === "r4-cancel-restart" && d.commandId.startsWith("broam:asked:")), 6000);
      const carryB = desk.dispatched.slice(dispBeforeCarryB).find((d) => d.threadId === "r4-cancel-restart" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(carryB.text, AFTER_ASK_CARRY_ON);
      await until(() => desk.runs("r4-cancel-restart").every((r) => r.endedAt !== null));
      assert.deepEqual(srv.said, []);
    } finally {
      desk.onDispatchedScript = undefined;
      srv.box.onRead = () => undefined;
      askPauseA.resolve();
      oldPauseA.resolve();
      askPauseB.resolve();
      oldPauseB.resolve();
    }
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r4-cancel-grant", "conv-r4-cancel-restart"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 5 r5092630512: owed row wakes on its own after sent wait drops behind broam:message (live and across restart, showing held and held-run while blocked)", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    await linkThread(srv, desk, "r5-live", "claude-code", "conv-r5-live");
    await linkThread(srv, desk, "r5-restart", "claude-code", "conv-r5-restart");
    await broam.close();
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: finish original work" : undefined);

    const askPauseA = Promise.withResolvers<void>();
    const msgPauseA = Promise.withResolvers<void>();
    const askPauseB = Promise.withResolvers<void>();
    const msgPauseB = Promise.withResolvers<void>();
    try {
      // --- Case A (live): estimate ends with usage_limit while replacement is queued -> budget opens -> broam:message runs -> replacement is cancelled -> broam:message finishes & drops sent wait -> owed row wakes on its own and sends broam:asked ---
      const hA = desk.send("r5-live");
      assert.equal((await desk.over("r5-live", hA)).failure?.class, "usage_limit");
      await broam.isHeld("r5-live");

      desk.onDispatchedScript = (sent) => {
        if (sent.threadId !== "r5-live") return {};
        if (sent.commandId.startsWith("broam:need:")) return { beforeEnd: askPauseA.promise, reply: "2-4 requests: finish original work A" };
        if (sent.commandId.startsWith("broam:message:")) return { beforeEnd: msgPauseA.promise };
        return {};
      };
      const pA = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r5-live" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hA }, pA);
      await until(() => desk.runs("r5-live").some((r) => r.message === `broam:need:${pA}:${hA}:message` && r.reply !== undefined));
      const askRunA = desk.runs("r5-live").find((r) => r.message === `broam:need:${pA}:${hA}:message`)!;

      const qNewA = desk.send("r5-live", {}, "queued replacement A");
      assert.equal(desk.run("r5-live", qNewA).status, "queued");
      askPauseA.resolve();
      assert.equal((await desk.over("r5-live", askRunA.id)).failure?.class, "usage_limit");
      assert.equal(desk.run("r5-live", qNewA).status, "queued");
      await broam.isHeld("r5-live");

      const dispBeforeOpenA = desk.dispatched.length;
      await broam.open();
      await until(() => desk.runs("r5-live").some((r) => r.message.startsWith("broam:message:") && r.status === "running" && r.hasWorked === true));
      const msgRunA = desk.runs("r5-live").find((r) => r.message.startsWith("broam:message:"))!;
      // Cancel the queued replacement while broam:message is in progress, then let broam:message finish and drop its sent wait.
      desk.cancelQueued("r5-live", qNewA);
      msgPauseA.resolve();
      assert.equal((await desk.over("r5-live", msgRunA.id)).status, "completed");

      await until(() => desk.dispatched.slice(dispBeforeOpenA).some((d) => d.threadId === "r5-live" && d.commandId.startsWith("broam:asked:")), 6000);
      const carryA = desk.dispatched.slice(dispBeforeOpenA).find((d) => d.threadId === "r5-live" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(carryA.text, AFTER_ASK_CARRY_ON);
      await until(() => desk.runs("r5-live").every((r) => r.endedAt !== null));
      desk.archive("r5-live");
      await broam.close();

      // --- Case B (with restart + blocked/held/held-run/overview): close budget before broam:message finishes so sent wait drops with no stored wait left, restart, verify held & held-run, then open budget -> broam:asked wakes ---
      const hB = desk.send("r5-restart");
      assert.equal((await desk.over("r5-restart", hB)).failure?.class, "usage_limit");
      await broam.isHeld("r5-restart");

      desk.onDispatchedScript = (sent) => {
        if (sent.threadId !== "r5-restart") return {};
        if (sent.commandId.startsWith("broam:need:")) return { beforeEnd: askPauseB.promise, reply: "2-4 requests: finish original work B" };
        if (sent.commandId.startsWith("broam:message:")) return { beforeEnd: msgPauseB.promise };
        return {};
      };
      const pB = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r5-restart" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": hB }, pB);
      await until(() => desk.runs("r5-restart").some((r) => r.message === `broam:need:${pB}:${hB}:message` && r.reply !== undefined));
      const askRunB = desk.runs("r5-restart").find((r) => r.message === `broam:need:${pB}:${hB}:message`)!;

      const qNewB = desk.send("r5-restart", {}, "queued replacement B");
      assert.equal(desk.run("r5-restart", qNewB).status, "queued");
      askPauseB.resolve();
      assert.equal((await desk.over("r5-restart", askRunB.id)).failure?.class, "usage_limit");
      await broam.isHeld("r5-restart");

      await broam.open();
      await until(() => desk.runs("r5-restart").some((r) => r.message.startsWith("broam:message:") && r.status === "running" && r.hasWorked === true));
      const msgRunB = desk.runs("r5-restart").find((r) => r.message.startsWith("broam:message:"))!;
      desk.cancelQueued("r5-restart", qNewB);
      await broam.close();
      msgPauseB.resolve();
      assert.equal((await desk.over("r5-restart", msgRunB.id)).status, "completed");

      // While blocked with NO stored wait, the owed row alone makes the thread held with its held-run and estimate!
      await broam.isHeld("r5-restart");
      const beforeRestartView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r5-restart" } });
      assert.equal(beforeRestartView.state, "held");
      assert.equal(beforeRestartView["held-run"], hB);
      assert.equal(beforeRestartView.blocked?.need?.state, "given");
      assert.ok((await srv.person("overview", {}))["held-threads"].some((t) => t.thread.thread === "r5-restart"));

      // Halt Broam and prove directly from TurnStore that wait is null while question is owed!
      await srv.halt();
      const ts = srv.turns();
      try {
        assert.equal(ts.wait(srv.box.id, "r5-restart"), null, "sent wait must have been dropped when broam:message finished");
        assert.equal(ts.question(srv.box.id, "r5-restart")?.state, "owed", "question row remains owed with no stored wait");
      } finally {
        ts.close();
      }

      // Restart Broam: still shows held + held-run while blocked, and wakes on its own when budget opens!
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await broam.isHeld("r5-restart");
      const afterRestartView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r5-restart" } });
      assert.equal(afterRestartView.state, "held");
      assert.equal(afterRestartView["held-run"], hB);
      assert.equal(afterRestartView.blocked?.need?.state, "given");
      assert.ok((await srv.person("overview", {}))["held-threads"].some((t) => t.thread.thread === "r5-restart"));

      const dispBeforeOpenB = desk.dispatched.length;
      await broam.open();
      await until(() => desk.dispatched.slice(dispBeforeOpenB).some((d) => d.threadId === "r5-restart" && d.commandId.startsWith("broam:asked:")), 6000);
      const carryB = desk.dispatched.slice(dispBeforeOpenB).find((d) => d.threadId === "r5-restart" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(carryB.text, AFTER_ASK_CARRY_ON);
      await until(() => desk.runs("r5-restart").every((r) => r.endedAt !== null));
      await broam.isHeld("r5-restart", false);
      assert.deepEqual(srv.said, []);
    } finally {
      desk.onDispatchedScript = undefined;
      askPauseA.resolve();
      msgPauseA.resolve();
      askPauseB.resolve();
      msgPauseB.resolve();
    }
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r5-live", "conv-r5-restart"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("round 6 r5092822830: move accepted for an owed continuation after a queued turn fails on provider startup runs both live and across restart", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    await linkThread(srv, desk, "r6-live", "claude-code", "conv-r6-live");
    await linkThread(srv, desk, "r6-restart", "claude-code", "conv-r6-restart");
    // Keep Claude closed and Codex open throughout.
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 0 }, { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 10 }] });
    desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? "2-4 requests: finish original work" : undefined);

    const runSetup = async (tid: string): Promise<{ readonly h0: string; readonly q2: string; readonly q3: string }> => {
      // Queue 3 messages behind the original held run BEFORE asking for an estimate, with q2 failing on provider startup.
      const h0 = desk.send(tid);
      const q1 = desk.send(tid, {}, "queued-1");
      const q2 = desk.send(tid, { failsOnStart: true }, "queued-2-fails-on-start");
      const q3 = desk.send(tid, {}, "queued-3-behind");
      assert.equal((await desk.over(tid, h0)).failure?.class, "usage_limit");
      assert.equal(desk.run(tid, q1).status, "queued");
      assert.equal(desk.run(tid, q2).status, "queued");
      assert.equal(desk.run(tid, q3).status, "queued");
      await broam.isHeld(tid);

      // Let the estimate end plainly so q1 runs next and is refused.
      const p = randomUUID();
      srv.xolotl.holds.delay = 2500;
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: tid }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": h0 }, p);
      await until(() => desk.runs(tid).some((r) => r.message === `broam:need:${p}:${h0}:message`));
      const askRun = desk.runs(tid).find((r) => r.message === `broam:need:${p}:${h0}:message`)!;
      assert.equal((await desk.over(tid, askRun.id)).status, "completed");
      srv.xolotl.holds.delay = 0;
      assert.equal((await desk.over(tid, q1)).failure?.class, "usage_limit");
      await broam.isHeld(tid);

      // Release the next queued turn (q2) so it fails on provider startup and leaves q3 held in the queue.
      assert.equal(desk.startQueued(tid), q2);
      const q2Done = await desk.over(tid, q2);
      assert.equal(q2Done.status, "failed");
      assert.equal(q2Done.failure?.class, "provider_error");
      assert.equal(desk.run(tid, q3).status, "queued");
      assert.equal(desk.run(tid, q3).isHeld, true);
      await broam.isHeld(tid);
      return { h0, q2, q3 };
    };

    try {
      // --- Case A (live): move the held thread to open Codex using the held-run Broam shows -> Broam sends broam:asked to Codex and q3 follows ---
      const { h0: hA, q3: q3A } = await runSetup("r6-live");
      const viewA = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r6-live" } });
      assert.equal(viewA.state, "held");
      assert.equal(viewA["held-run"], hA);
      assert.equal(viewA.blocked?.["another-provider"]?.["provider-instance"], "codex");

      const dispBeforeA = desk.dispatched.length;
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r6-live" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": hA });
      await until(() => desk.dispatched.slice(dispBeforeA).some((d) => d.threadId === "r6-live" && d.commandId.startsWith("broam:asked:")), 6000);
      const sentA = desk.dispatched.slice(dispBeforeA).find((d) => d.threadId === "r6-live" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(sentA.text, AFTER_ASK_CARRY_ON);
      assert.equal(sentA.manualContinuationOfRunId, undefined);
      assert.deepEqual(sentA.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
      assert.equal((await desk.over("r6-live", q3A)).status, "completed");
      await until(() => desk.runs("r6-live").every((r) => r.endedAt !== null));
      desk.archive("r6-live");

      // --- Case B (with restart + explicit passed wait naming the failed run q2): accepted move still dispatches after restart ---
      const { h0: hB, q2: q2B, q3: q3B } = await runSetup("r6-restart");
      // Pause GoingOn's read while accepting the move, halt, pin stored wait to `{ run: q2B, state: "passed" }` (exact reviewer store state), then restart!
      const pauseRead = Promise.withResolvers<void>();
      srv.box.onRead = (tid) => (tid === "r6-restart" ? pauseRead.promise : undefined);
      const viewB = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "r6-restart" } });
      assert.equal(viewB.state, "held");
      assert.equal(viewB["held-run"], hB);
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r6-restart" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": hB });
      await srv.halt();
      srv.box.onRead = () => undefined;
      pauseRead.resolve();

      const ts = srv.turns();
      try {
        const storedWait = ts.wait(srv.box.id, "r6-restart");
        assert.notEqual(storedWait, null);
        assert.equal(storedWait!.state, "passed");
        assert.equal(ts.question(srv.box.id, "r6-restart")?.state, "owed");
        // Explicitly set stored wait's run to q2B (`passed` naming the failed run, as left by #letFollow) to prove holdOf handles both forms across restart.
        ts.moveWait(storedWait!, { ...storedWait!, run: q2B, state: "passed" });
      } finally {
        ts.close();
      }

      const dispBeforeB = desk.dispatched.length;
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await until(() => desk.dispatched.slice(dispBeforeB).some((d) => d.threadId === "r6-restart" && d.commandId.startsWith("broam:asked:")), 6000);
      const sentB = desk.dispatched.slice(dispBeforeB).find((d) => d.threadId === "r6-restart" && d.commandId.startsWith("broam:asked:"))!;
      assert.equal(sentB.text, AFTER_ASK_CARRY_ON);
      assert.deepEqual(sentB.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
      assert.equal((await desk.over("r6-restart", q3B)).status, "completed");
      await until(() => desk.runs("r6-restart").every((r) => r.endedAt !== null));
      assert.deepEqual(srv.said, []);
    } finally {
      srv.box.onRead = () => undefined;
      srv.xolotl.holds.delay = 0;
    }
  }, (srv) => {
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const conv of ["conv-r6-live", "conv-r6-restart"]) {
      const session = sessionDigest("claude-code", conv);
      for (let i = 0; i < 4; i++) srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 14 });
    srv.xolotl.log.push({ at, client: "agents/other", session: "other-codex", provider: "codex", model: "gpt-6.2-sol", price: 14 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));
});
