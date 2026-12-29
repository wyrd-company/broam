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
      assert.equal(carryOn.commandId, `broam:override:${grantPress}:${askRun.id}`);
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
    assert.equal(desk.dispatched[1]!.commandId, `broam:override:${grantPress}:${askRun.id}`);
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
});
