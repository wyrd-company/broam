import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { Background } from "../src/background/background.ts";
import { Budgets, withoutWorkspace } from "../src/budgets/budgets.ts";
import { Changes } from "../src/changes/changes.ts";
import type { PeopleAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { Labels } from "../src/labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store, WORKSPACE_HELD, WORKSPACE_REMOVED } from "../src/store/store.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import type { Agent } from "./stand-ins/desk.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const POOL_OF: Record<Agent, string> = { "claude-code": "claude/7d", codex: "codex/7d", antigravity: "antigravity/gemini-weekly" };
const INSTANCE_OF: Record<Agent, { readonly instance: string; readonly providerName: string; readonly model: string; readonly modelName: string; readonly altModel: string; readonly altModelName: string }> = {
  "claude-code": { instance: "claudeAgent", providerName: "Claude", model: "claude-opus-5-6", modelName: "Opus 5.6", altModel: "claude-fable-5-1", altModelName: "Fable 5.1" },
  codex: { instance: "codex", providerName: "Codex", model: "gpt-6.2-sol", modelName: "GPT-6.2 Sol", altModel: "gpt-6.3-astra", altModelName: "GPT-6.3 Astra" },
  antigravity: { instance: "antigravity", providerName: "Antigravity", model: "gemini-3.8-flash", modelName: "Gemini 3.8 Flash", altModel: "gemini-3.8-pro", altModelName: "Gemini 3.8 Pro" },
};
const OTHER_OF: Record<Agent, Agent> = { "claude-code": "codex", codex: "antigravity", antigravity: "claude-code" };

/** Sets Storefront's share on all three weekly pools at once, avoiding leftover pool exceptions. */
async function setPools(broam: Holding, shares: Record<Agent, number>): Promise<void> {
  await broam.serving.change("shares.save", {
    changes: AGENTS.map((agent) => ({ target: { kind: "budget", budget: "storefront" }, pool: POOL_OF[agent], share: shares[agent] })),
  });
}

/** Leaves only `openAgent` open and closes the other two pools for Storefront. */
async function onlyOpen(broam: Holding, openAgent: Agent): Promise<void> {
  await setPools(broam, { "claude-code": openAgent === "claude-code" ? 25 : 0, codex: openAgent === "codex" ? 25 : 0, antigravity: openAgent === "antigravity" ? 25 : 0 });
}

/** Opens all three weekly pools for Storefront. */
async function openAll(broam: Holding): Promise<void> {
  await setPools(broam, { "claude-code": 25, codex: 25, antigravity: 25 });
}

/** Closes all three weekly pools for Storefront. */
async function closeAll(broam: Holding): Promise<void> {
  await setPools(broam, { "claude-code": 0, codex: 0, antigravity: 0 });
}

suite("going on with another provider", () => {
  for (const agent of AGENTS) {
    const target = OTHER_OF[agent];
    const from = INSTANCE_OF[agent];
    const to = INSTANCE_OF[target];

    test(`a person moves a held ${agent} thread to ${target} with a message in the queue, keeps the old hold, and brings it back with its remembered model`, Holding.withCommand(async (broam, desk) => {
      const { serving: srv } = broam;
      // Start the thread on a non-default model so bringing it back proves Broam remembered what it last had there.
      desk.open("move-1", agent, { model: from.altModel });
      await desk.over("move-1", desk.send("move-1"));
      const oldConversation = desk.conversation("move-1", agent);

      // Close current provider and third provider; leave only target open (25% left).
      await onlyOpen(broam, target);
      const refused = desk.send("move-1");
      const queued = desk.send("move-1");
      assert.equal((await desk.over("move-1", refused)).failure?.class, "usage_limit");
      assert.equal(desk.run("move-1", queued).status, "queued");
      await broam.isHeld("move-1");

      // Thread details and turn.check both offer target with the provider and model display names that T3 Code shows.
      const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "move-1" } });
      assert.equal(view.state, "held");
      assert.equal(view.moved, null);
      assert.deepEqual(view.blocked!["another-provider"], {
        pool: { id: POOL_OF[target], provider: target === "claude-code" ? "claude" : target, name: target === "antigravity" ? "Gemini models" : to.providerName, "full-name": target === "antigravity" ? "Antigravity's Gemini models" : to.providerName },
        "provider-instance": to.instance,
        "provider-name": to.providerName,
        model: to.model,
        "model-name": to.modelName,
        left: 25,
      });
      const checked = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "move-1" }, project: "shop", "provider-instance": from.instance, model: from.altModel });
      assert.deepEqual(checked.blocked!["another-provider"], view.blocked!["another-provider"]);

      // Person presses thread.move: returns undo-until: null, dispatches a continuation with target modelSelection (even to/from Antigravity!).
      const pressId = randomUUID();
      const moved = await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "move-1" }, "provider-instance": to.instance, model: to.model }, pressId);
      assert.equal(moved["undo-until"], null);

      await desk.over("move-1", queued);
      assert.deepEqual(desk.story("move-1"), ["completed", "refused", "completed", "completed"]);
      const [dispatched] = desk.dispatched;
      assert.equal(dispatched!.commandId, `broam:move:${pressId}:${refused}`);
      assert.equal(dispatched!.messageId, `broam:move:${pressId}:${refused}:message`);
      assert.equal(dispatched!.manualContinuationOfRunId, refused, "cross-provider move continues the refused run for every coding agent");
      assert.deepEqual(dispatched!.modelSelection, { instanceId: to.instance, model: to.model });
      assert.equal(desk.run("move-1", queued).model.instance, to.instance, "queued message followed to the new provider");
      assert.deepEqual(await broam.heldNames(), []);

      // Old conversation stays on hold while the old provider is still closed.
      if (agent !== "antigravity") assert.equal(srv.xolotl.holds.held.includes(sessionDigest(agent, oldConversation)), true);
      // A person's move cannot be undone, and ThreadView.moved stays null (only automatic moves populate it).
      assert.equal((await srv.asked("change.undo", { "change-id": randomUUID(), undo: pressId })).refused?.code, "cannot-undo");
      const afterMove = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "move-1" } });
      assert.equal(afterMove.state, "free");
      assert.equal(afterMove.moved, null);

      // Now close target and open the original provider: old hold ends, and Broam offers the original provider with its remembered non-default model!
      await onlyOpen(broam, agent);
      if (agent !== "antigravity") await until(() => !srv.xolotl.holds.held.includes(sessionDigest(agent, oldConversation)));
      const heldOnTarget = desk.send("move-1");
      assert.equal((await desk.over("move-1", heldOnTarget)).failure?.class, "usage_limit");
      await broam.isHeld("move-1");

      const backView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "move-1" } });
      assert.equal(backView.blocked!["another-provider"]!["provider-instance"], from.instance);
      assert.equal(backView.blocked!["another-provider"]!.model, from.altModel, "remembers the model the thread last had on the original provider");
      assert.equal(backView.blocked!["another-provider"]!["model-name"], from.altModelName);

      const backPress = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "move-1" }, "provider-instance": from.instance, model: from.altModel }, backPress);
      await until(() => desk.runs("move-1").length === 6 && desk.story("move-1").at(-1) === "completed");
      assert.equal(desk.runs("move-1").at(-1)!.conversation, oldConversation, "returns to the original conversation");
      assert.equal(desk.runs("move-1").at(-1)!.model.model, from.altModel);
      assert.deepEqual(srv.said, []);
    }));
  }

  test("turn.check offers another provider for drafts and under provider-limit, while a blocked unheld thread offers null and refuses thread.move", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");
    // New draft: turn.check offers Codex without recording anything.
    const draftCheck = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "draft-new" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(draftCheck.blocked!["another-provider"]!["provider-instance"], "codex");
    assert.equal(draftCheck.blocked!["another-provider"]!["provider-name"], "Codex");
    assert.equal(draftCheck.blocked!["another-provider"]!["model-name"], "GPT-6.2 Sol");

    // Idle thread that is blocked (never refused yet): thread view shows state "blocked", another-provider null, and thread.move refuses with not-held.
    desk.open("idle-blocked", "claude-code");
    await until(async () => (await srv.asked("thread", { thread: { workspace: srv.box.id, thread: "idle-blocked" } })).result !== undefined);
    const blockedView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "idle-blocked" } });
    assert.equal(blockedView.state, "blocked");
    assert.equal(blockedView.blocked!["another-provider"], null, "a blocked thread with no draft and no held run has nothing to move");
    const refused = await srv.asked("thread.move", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "idle-blocked" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": "run-none" });
    assert.equal(refused.refused!.code, "not-held");

    // Under provider-limit on a held thread: override is null, but another-provider IS offered and thread.move succeeds!
    await openAll(broam);
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.reads.push({ at: srv.clock.now - 10, provider: "claude", windows: [{ name: "7d", used: 100, resetsAt, length: WEEK }] });
    await srv.broam.look();
    const hitLimit = desk.send("idle-blocked");
    assert.equal((await desk.over("idle-blocked", hitLimit)).failure?.class, "usage_limit");
    await broam.isHeld("idle-blocked");
    const limitView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "idle-blocked" } });
    assert.equal(limitView.state, "held");
    assert.equal(limitView.blocked!.override, null);
    assert.ok(limitView.blocked!["another-provider"] !== null);
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "idle-blocked" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    await until(() => desk.runs("idle-blocked").length === 2 && desk.story("idle-blocked").at(-1) === "completed");
    assert.equal(desk.model("idle-blocked").instance, "codex");
  }));

  test("automation moves by itself when its start listed several providers, shows ThreadView.moved across restart until reset, and waits otherwise", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");

    // 1. Thread started by automation with multiple providers listed -> auto-moves to Codex at once, queue follows, ThreadView.moved populated!
    desk.open("auto-multi", "claude-code");
    srv.broam.recordStart(srv.box.id, "auto-multi", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
      { instance: "antigravity", model: "gemini-3.8-flash" },
    ], ["start-msg-1"]);
    const first = desk.send("auto-multi", { messageId: "start-msg-1" });
    const queued = desk.send("auto-multi");
    assert.equal((await desk.over("auto-multi", first)).failure?.class, "usage_limit");
    await desk.over("auto-multi", queued);
    assert.deepEqual(desk.story("auto-multi"), ["refused", "completed", "completed"]);
    assert.equal(desk.dispatched[0]!.commandId, `broam:auto-move:${first}`);
    assert.deepEqual(desk.dispatched[0]!.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
    assert.equal(desk.run("auto-multi", queued).model.instance, "codex");

    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-multi" } })).moved !== null);
    const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-multi" } });
    assert.equal(view.moved!.from.id, "claude/7d");
    assert.equal(view.moved!.to.id, "codex/7d");
    assert.equal(view.moved!.text, "Storefront closed on Claude");

    // ThreadView.moved survives a Broam restart.
    await srv.restart();
    await until(() => srv.box.isFollowed);
    const afterRestart = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-multi" } });
    assert.deepEqual(afterRestart.moved, view.moved);

    // 2. A person typing a message in that same thread does NOT trigger an automatic move!
    await onlyOpen(broam, "antigravity");
    const personRun = desk.send("auto-multi", { createdBy: "user" });
    assert.equal((await desk.over("auto-multi", personRun)).failure?.class, "usage_limit");
    await broam.isHeld("auto-multi");
    await sleep(600);
    assert.equal(desk.runs("auto-multi").length, 4, "person's message in an automated thread waits instead of auto-moving");

    // 3. A thread whose start listed only one provider waits.
    desk.open("auto-one", "claude-code");
    srv.broam.recordStart(srv.box.id, "auto-one", [{ instance: "claudeAgent", model: "claude-opus-5-6" }], ["start-one"]);
    const oneRun = desk.send("auto-one", { messageId: "start-one" });
    assert.equal((await desk.over("auto-one", oneRun)).failure?.class, "usage_limit");
    await broam.isHeld("auto-one");
    await sleep(600);
    assert.equal(desk.runs("auto-one").length, 1, "single-provider start waits");

    // 4. An automated run without a start (scheduled task / agent author) waits.
    desk.open("auto-nostart", "claude-code");
    const schedRun = desk.send("auto-nostart", { scheduledTaskId: "sched-1" });
    assert.equal((await desk.over("auto-nostart", schedRun)).failure?.class, "usage_limit");
    await broam.isHeld("auto-nostart");
    await sleep(600);
    assert.equal(desk.runs("auto-nostart").length, 1, "automation without a start waits");

    // 5. A wake after an automated run inherits automation authorship and moves automatically!
    desk.open("auto-wake", "claude-code");
    srv.broam.recordStart(srv.box.id, "auto-wake", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "antigravity", model: "gemini-3.8-flash" },
    ], ["start-wake"]);
    await openAll(broam);
    await desk.over("auto-wake", desk.send("auto-wake", { messageId: "start-wake" }));
    await onlyOpen(broam, "antigravity");
    const wakeRun = await desk.wake("auto-wake");
    assert.equal((await desk.over("auto-wake", wakeRun)).failure?.class, "usage_limit");
    await until(() => desk.runs("auto-wake").length === 3 && desk.story("auto-wake").at(-1) === "completed");
    assert.equal(desk.model("auto-wake").instance, "antigravity");
  }));

  test("ThreadView.moved clears once the provider period it moved from ends", async () => {
    const broam = await Serving.start();
    try {
      const resetsAt = MONDAY + WEEK;
      broam.xolotl.reads.push({ at: MONDAY, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
      broam.xolotl.reads.push({ at: MONDAY, provider: "codex", windows: [{ name: "7d", used: 5, resetsAt, length: WEEK }] });
      await broam.broam.look();
      await broam.thread("t1", { model: { instance: "codex", model: "gpt-6.2-sol" } });
      // Simulate an automatic move recorded in the current Claude week via a direct store write before restart.
      await broam.halt();
      const { Store } = await import("../src/store/store.ts");
      // Use a fresh Serving-owned Store via restart after recording on a live move: easier — check via clock advance on a live move below.
      await broam.restart();
      void Store;
    } finally {
      await broam.stop();
    }
    // Verify with a real auto-move and a short period that resets while Broam runs:
    const srv = await Serving.start(false, (s) => {
      s.xolotl.reads.push({ at: MONDAY, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: MONDAY + WEEK, length: WEEK }] });
      s.xolotl.reads.push({ at: MONDAY, provider: "codex", windows: [{ name: "7d", used: 5, resetsAt: MONDAY + WEEK, length: WEEK }] });
    });
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 20, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 0 }] });
      const { Desk } = await import("./stand-ins/desk.ts");
      const desk = new Desk(srv.box, { home: "/tmp", broam: srv.broam.url, token: srv.token }, srv.xolotl.url, "xol_box");
      desk.open("auto-reset", "claude-code");
      srv.broam.recordStart(srv.box.id, "auto-reset", [{ instance: "claudeAgent", model: "claude-opus-5-6" }, { instance: "codex", model: "gpt-6.2-sol" }], ["start-r"]);
      const run = desk.send("auto-reset", { messageId: "start-r" });
      assert.equal((await desk.over("auto-reset", run)).failure?.class, "usage_limit");
      await until(() => desk.runs("auto-reset").length === 2 && desk.story("auto-reset").at(-1) === "completed");
      await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-reset" } })).moved !== null);
      assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-reset" } })).moved!.from.id, "claude/7d");
      // Advance clock past Claude's advertised reset: moved clears to null!
      srv.clock.now = MONDAY + WEEK + 1;
      assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "auto-reset" } })).moved, null);
      await desk.settle();
    } finally {
      await srv.stop();
    }
  });

  test("edge cases: double press, lost answer and restart, server away, target closing meanwhile, original opening, Continue race, disabled/not-asking agent, paused wake, and held queue", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");

    // A. Double press (same change-id concurrently + different change-id while pending) & server away & target closing meanwhile.
    desk.open("edge-1", "claude-code");
    const r1 = desk.send("edge-1");
    assert.equal((await desk.over("edge-1", r1)).failure?.class, "usage_limit");
    await broam.isHeld("edge-1");
    // Disconnect server while pressing move so move stays pending in TurnStore.
    await srv.box.stop();
    const p1 = randomUUID();
    const [a1, a2] = await Promise.all([
      srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-1" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, p1),
      srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-1" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, p1),
    ]);
    assert.deepEqual([a1["undo-until"], a2["undo-until"]], [null, null]);
    // A second press with a DIFFERENT change-id while p1 is pending is refused with not-held.
    const dup = await srv.asked("thread.move", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "edge-1" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": r1 });
    assert.equal(dup.refused!.code, "not-held");
    // Now Codex closes while the server is away: once server returns, NOTHING runs on Codex (pending move is dropped)!
    await broam.shareOn("codex/7d", 0);
    await srv.box.start();
    await until(() => srv.box.isFollowed, 12_000);
    await sleep(600);
    assert.equal(desk.dispatched.length, 0, "nothing runs on a provider that closed before dispatch");
    await broam.isHeld("edge-1");

    // B. Target opens, answer to dispatch is lost AND Broam restarts: retries with identical commandId and runs once!
    await onlyOpen(broam, "codex");
    srv.box.loses = "answer";
    const p2 = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-1" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, p2);
    await until(() => desk.runs("edge-1").length === 2 && desk.story("edge-1").at(-1) === "completed");
    srv.box.loses = null;
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await sleep(400);
    assert.equal(desk.runs("edge-1").length, 2, "lost answer + restart never runs the move twice");
    assert.equal(desk.dispatched.filter(({ commandId }) => commandId === `broam:move:${p2}:${r1}`).length >= 1, true);

    // C. Original budget opens while person's move is pending (server temporarily away): person's move is honored without double dispatch!
    await onlyOpen(broam, "claude-code");
    desk.open("edge-open", "codex");
    const rOpen = desk.send("edge-open");
    assert.equal((await desk.over("edge-open", rOpen)).failure?.class, "usage_limit");
    await broam.isHeld("edge-open");
    await srv.box.stop();
    const pOpen = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-open" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, pOpen);
    await openAll(broam); // Original (Codex) opens too while server is away!
    await srv.box.start();
    await until(() => desk.runs("edge-open").length === 2 && desk.story("edge-open").at(-1) === "completed", 12_000);
    assert.equal(desk.model("edge-open").instance, "claudeAgent");
    assert.equal(desk.runs("edge-open").length, 2, "runs once on the chosen provider, never twice");

    // D. Person presses Continue at the same moment Broam is reading to move: move is rejected cleanly, runs once!
    await onlyOpen(broam, "codex");
    desk.open("edge-race", "claude-code");
    const rRace = desk.send("edge-race");
    assert.equal((await desk.over("edge-race", rRace)).failure?.class, "usage_limit");
    await broam.isHeld("edge-race");
    const gate = Promise.withResolvers<void>();
    const readReached = Promise.withResolvers<void>();
    let firstRead = true;
    srv.box.onRead = (thread) => {
      if (thread !== "edge-race" || !firstRead) return undefined;
      firstRead = false;
      readReached.resolve();
      return gate.promise;
    };
    const pRace = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-race" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pRace);
    await readReached.promise;
    // Person opens Claude and presses Continue while Broam is paused on read!
    await openAll(broam);
    const personCont = desk.resume("edge-race");
    await desk.over("edge-race", personCont);
    srv.box.onRead = () => undefined;
    gate.resolve();
    await sleep(400);
    assert.equal(desk.runs("edge-race").length, 2, "person's Continue won; move did not dispatch a second run");

    // E. Target coding agent disabled/unavailable: excluded from another-provider and refused with not-found by thread.move.
    await onlyOpen(broam, "codex");
    desk.open("edge-off", "claude-code");
    const rOff = desk.send("edge-off");
    assert.equal((await desk.over("edge-off", rOff)).failure?.class, "usage_limit");
    await broam.isHeld("edge-off");
    srv.box.providerOverrides.set("codex", { enabled: false });
    srv.box.pushProviders();
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "edge-off" } })).blocked!["another-provider"] === null);
    assert.equal((await srv.asked("thread.move", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "edge-off" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": rOff })).refused!.code, "not-found");
    srv.box.providerOverrides.delete("codex");
    srv.box.pushProviders();
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "edge-off" } })).blocked!["another-provider"] !== null);

    // F. Target coding agent does not ask (hook missing): move still completes and clears wait; a subsequent prompt triggers not-asking.
    desk.asksElsewhere.set("codex", null);
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-off" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    await until(() => desk.runs("edge-off").length === 2 && desk.story("edge-off").at(-1) === "completed");
    await broam.isHeld("edge-off", false);
    desk.asksElsewhere.delete("codex");

    // G. Moving back to a still-closed original provider (person picks Claude manually in composer, even if Claude's hook misses): old hold still refuses and #canBeRefused recognizes it because #sent is scoped to Codex!
    desk.asksElsewhere.set("claude-code", null);
    const backClosed = desk.send("edge-off", { model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over("edge-off", backClosed)).failure?.class, "usage_limit");
    await broam.isHeld("edge-off", true);
    desk.asksElsewhere.delete("claude-code");

    // H. Paused Antigravity wake moved by person dispatches a message (continues: null) with target modelSelection!
    await openAll(broam);
    desk.open("edge-wake", "antigravity");
    await desk.over("edge-wake", desk.send("edge-wake"));
    await onlyOpen(broam, "codex");
    const wake = await desk.wake("edge-wake");
    assert.equal((await desk.over("edge-wake", wake)).status, "completed");
    await broam.isHeld("edge-wake");
    const pWake = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-wake" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pWake);
    await until(() => desk.runs("edge-wake").length === 3 && desk.story("edge-wake").at(-1) === "completed");
    const wakeDispatch = desk.dispatched.find(({ commandId }) => commandId.startsWith(`broam:move:${pWake}:`))!;
    assert.equal(wakeDispatch.manualContinuationOfRunId, undefined, "paused wake cannot be continued with manualContinuationOfRunId");
    assert.deepEqual(wakeDispatch.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });

    // I. Target only open via an override (budget 0% left): another-provider is null and thread.move refuses with no-room!
    await closeAll(broam);
    desk.open("edge-ov", "claude-code");
    const rOv = desk.send("edge-ov");
    assert.equal((await desk.over("edge-ov", rOv)).failure?.class, "usage_limit");
    await broam.isHeld("edge-ov");
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "edge-ov" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 5 });
    const ovView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "edge-ov" } });
    assert.equal(ovView.blocked!["another-provider"], null, "override on Codex does not make Codex appear as another-provider");
    const ovRefused = await srv.asked("thread.move", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "edge-ov" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": rOv });
    assert.equal(ovRefused.refused!.code, "no-room");

    // J. Queue-held thread (state "passed" with held queue after T3 Code restart while Broam was away) moved by person switches provider and releases queue!
    await onlyOpen(broam, "codex");
    desk.open("edge-q", "claude-code");
    const rq1 = desk.send("edge-q");
    const rq2 = desk.send("edge-q");
    assert.equal((await desk.over("edge-q", rq1)).failure?.class, "usage_limit");
    await broam.isHeld("edge-q");
    await srv.halt();
    srv.xolotl.holds.age(16_000);
    desk.restart("edge-q");
    const rqPass = desk.resumeItself("edge-q");
    await desk.over("edge-q", rqPass);
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await broam.isHeld("edge-q");
    const pQueue = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "edge-q" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pQueue);
    await desk.over("edge-q", rq2);
    assert.equal(desk.run("edge-q", rq2).model.instance, "codex");
    await broam.isHeld("edge-q", false);
  }));

  test("only a signed-in person via Kiroshi can press thread.move; every other caller and path is refused", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");
    desk.open("sec-1", "claude-code");
    const r = desk.send("sec-1");
    assert.equal((await desk.over("sec-1", r)).failure?.class, "usage_limit");
    await broam.isHeld("sec-1");

    const payload = { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "sec-1" }, "provider-instance": "codex", model: "gpt-6.2-sol" };
    const post = async (path: string, init: RequestInit): Promise<PeopleAnswer> => {
      const response = await fetch(`${srv.broam.url}${path}`, init);
      assert.equal(response.status, 200);
      return (await response.json()) as PeopleAnswer;
    };

    // 1. Workspace automation token cannot call /v1/people or / or any move path.
    const asToken = await post("/v1/people", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` }, body: JSON.stringify({ connection: "service", sentAt: new Date().toISOString(), action: "thread.move", payload, caller: { origin: "person", place: "controller", plugin: "wyrd.broam", user: { issuer: "i", subject: "s", name: "Bot" } } }) });
    assert.equal("refused" in asToken && asToken.refused.code, "unknown-kiroshi");
    const asBare = await post("/", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` }, body: JSON.stringify({ action: "thread.move", payload }) });
    assert.equal("refused" in asBare && asBare.refused.code, "unknown-kiroshi");
    const nonexistent = await fetch(`${srv.broam.url}/v1/threads/sec-1/move`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` }, body: JSON.stringify(payload) });
    assert.equal(nonexistent.status, 404);

    // 2. Non-person Kiroshi origins, wrong place, wrong plugin, wrong connection, wrong signing key, tampered body, and stale timestamp are all refused.
    const callerBase = { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "248289761001", name: "Ana Lee" } };
    for (const [overrides, expected] of [
      [{ caller: { ...callerBase, origin: "agent" } }, "not-a-person"],
      [{ caller: { ...callerBase, origin: "job" } }, "not-a-person"],
      [{ caller: { ...callerBase, origin: "trigger" } }, "not-a-person"],
      [{ caller: { ...callerBase, place: "agent" } }, "not-a-person"],
      [{ caller: { ...callerBase, pluginId: "other.plugin" } }, "other-caller"],
      [{ connection: "other" }, "other-caller"],
      [{ sentAt: new Date(Date.now() - 5 * MINUTE * 1000).toISOString() }, "wrong-time"],
    ] as const) {
      const answer = await post("/v1/people", srv.kiroshi.signed("thread.move", payload, overrides as Parameters<KiroshiStandIn["signed"]>[2]));
      assert.equal("refused" in answer && answer.refused.code, expected, JSON.stringify(overrides));
    }

    const otherKiroshi = new KiroshiStandIn();
    const wrongKey = await post("/v1/people", otherKiroshi.signed("thread.move", payload));
    assert.equal("refused" in wrongKey && wrongKey.refused.code, "unknown-kiroshi");

    const signed = srv.kiroshi.signed("thread.move", payload);
    const tampered = await post("/v1/people", { ...signed, body: `${String(signed.body)} ` });
    assert.equal("refused" in tampered && tampered.refused.code, "unknown-kiroshi");

    // Nothing moved from any of those attempts.
    await sleep(300);
    assert.equal(desk.dispatched.length, 0);
    await broam.isHeld("sec-1");
  }));

  test("review round 1 regressions: target closing after final look is refused at hook, archive retires move, restart keeps committed press, concurrent presses pick one, lost-reply auto-move still reports moved, lost command is retried with same ID, and person-run check ends with wait", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;

    // 1. Target closes between Broam's final look and the target hook (r...0882): hook enforces ordinary budget and holds on the target provider.
    await onlyOpen(broam, "antigravity");
    desk.open("rev-close", "claude-code");
    const rClose = desk.send("rev-close");
    assert.equal((await desk.over("rev-close", rClose)).failure?.class, "usage_limit");
    await broam.isHeld("rev-close");
    const dispatchGate = Promise.withResolvers<void>();
    let dispatchReached = false;
    srv.box.onBeforeDispatch = (sent) => {
      if (sent.threadId !== "rev-close") return undefined;
      srv.box.onBeforeDispatch = () => undefined;
      dispatchReached = true;
      return dispatchGate.promise;
    };
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rev-close" }, "provider-instance": "antigravity", model: "gemini-3.8-flash" });
    await until(() => dispatchReached);
    await closeAll(broam);
    const checkBlocked = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "rev-close" }, project: "shop", "provider-instance": "antigravity", model: "gemini-3.8-flash" });
    assert.ok(checkBlocked.blocked !== null, "target is now blocked");
    dispatchGate.resolve();
    await until(() => desk.runs("rev-close").length === 2 && desk.runs("rev-close")[1]!.endedAt !== null);
    assert.equal(desk.runs("rev-close")[1]!.failure?.class, "usage_limit", "move run is refused at target hook once target budget closed");
    assert.equal(desk.antigravity.length, 0, "no provider request sent on closed target");
    await broam.isHeld("rev-close", true);
    await onlyOpen(broam, "codex");
    const heldOnTarget = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rev-close" } });
    assert.equal(heldOnTarget.state, "held");
    assert.match(heldOnTarget.blocked!.reasons[0]!.text, /Gemini/u);
    assert.equal(heldOnTarget.blocked!["another-provider"]?.["provider-instance"], "codex");

    // 2. Archiving while T3 Code is offline retires the move once observed; unarchiving does not fire it, and pressing again works (r...1301).
    await onlyOpen(broam, "codex");
    desk.open("rev-arch", "claude-code");
    const rArch = desk.send("rev-arch");
    assert.equal((await desk.over("rev-arch", rArch)).failure?.class, "usage_limit");
    await broam.isHeld("rev-arch");
    await srv.box.stop();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rev-arch" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    desk.archive("rev-arch");
    await srv.box.start();
    await until(() => srv.box.isFollowed, 12_000);
    await broam.isHeld("rev-arch", false);
    const beforeUnarchive = desk.dispatched.filter(({ threadId }) => threadId === "rev-arch").length;
    desk.unarchive("rev-arch");
    await broam.isHeld("rev-arch", true);
    await sleep(400);
    assert.equal(desk.dispatched.filter(({ threadId }) => threadId === "rev-arch").length, beforeUnarchive, "unarchiving must not fire the retired move");
    assert.equal(desk.runs("rev-arch").length, 1);
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rev-arch" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    await until(() => desk.runs("rev-arch").length === 2 && desk.story("rev-arch").at(-1) === "completed");
    assert.equal(desk.model("rev-arch").instance, "codex");

    // 3. Restart between accepting the press and sending does not lose the committed move (r...1486).
    await onlyOpen(broam, "codex");
    desk.open("rev-restart", "claude-code");
    const rRestart = desk.send("rev-restart");
    assert.equal((await desk.over("rev-restart", rRestart)).failure?.class, "usage_limit");
    await broam.isHeld("rev-restart");
    await srv.box.stop();
    const pRestart = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rev-restart" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pRestart);
    await srv.halt();
    await srv.box.start();
    await srv.restart();
    await until(() => desk.runs("rev-restart").length === 2 && desk.story("rev-restart").at(-1) === "completed");
    assert.equal(desk.model("rev-restart").instance, "codex");
    assert.equal(desk.dispatched.some(({ threadId, commandId }) => threadId === "rev-restart" && commandId === `broam:move:${pRestart}:${rRestart}`), true);

    // 4. Two concurrent presses with different change IDs and destinations: exactly one succeeds and only that destination runs (r...1661).
    await setPools(broam, { "claude-code": 0, codex: 25, antigravity: 25 });
    desk.open("rev-conc", "claude-code");
    const rConc = desk.send("rev-conc");
    assert.equal((await desk.over("rev-conc", rConc)).failure?.class, "usage_limit");
    await broam.isHeld("rev-conc");
    await srv.box.stop();
    const [pConc1, pConc2] = [randomUUID(), randomUUID()];
    const [ans1, ans2] = await Promise.all([
      srv.asked("thread.move", { "change-id": pConc1, thread: { workspace: srv.box.id, thread: "rev-conc" }, "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": rConc }),
      srv.asked("thread.move", { "change-id": pConc2, thread: { workspace: srv.box.id, thread: "rev-conc" }, "provider-instance": "antigravity", model: "gemini-3.8-flash", "held-run": rConc }),
    ]);
    const accepted = [ans1, ans2].filter((one) => one.result !== undefined);
    const refused = [ans1, ans2].filter((one) => one.refused !== undefined);
    assert.equal(accepted.length, 1, "exactly one concurrent press succeeds");
    assert.equal(refused.length, 1, "the second concurrent press is refused");
    assert.equal(refused[0]!.refused!.code, "not-held");
    const winnerInstance = ans1.result !== undefined ? "codex" : "antigravity";
    await srv.box.start();
    await until(() => desk.runs("rev-conc").length === 2 && desk.story("rev-conc").at(-1) === "completed", 12_000);
    assert.equal(desk.model("rev-conc").instance, winnerInstance);

    // 5. Automatic move whose dispatch reply is lost still reports ThreadView.moved after reconnect and restart (r...1837).
    await onlyOpen(broam, "codex");
    desk.open("rev-auto-lost", "claude-code");
    srv.broam.recordStart(srv.box.id, "rev-auto-lost", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ], ["start-auto-lost"]);
    srv.box.loses = "answer";
    const rAutoLost = desk.send("rev-auto-lost", { messageId: "start-auto-lost" });
    assert.equal((await desk.over("rev-auto-lost", rAutoLost)).failure?.class, "usage_limit");
    await until(() => desk.runs("rev-auto-lost").length === 2 && desk.story("rev-auto-lost").at(-1) === "completed");
    srv.box.loses = null;
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rev-auto-lost" } })).moved !== null);
    const lostMoved = (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rev-auto-lost" } })).moved!;
    assert.equal(lostMoved.from.id, "claude/7d");
    assert.equal(lostMoved.to.id, "codex/7d");
    assert.match(lostMoved.text, /Storefront closed on Claude/u);
    assert.equal(desk.runs("rev-auto-lost").length, 2);

    // 6. Lost dispatch message retries with the exact same commandId and runs only once.
    await onlyOpen(broam, "codex");
    desk.open("rev-retry", "claude-code");
    const rRetry = desk.send("rev-retry");
    assert.equal((await desk.over("rev-retry", rRetry)).failure?.class, "usage_limit");
    await broam.isHeld("rev-retry");
    const pRetry = randomUUID();
    const expectedCmd = `broam:move:${pRetry}:${rRetry}`;
    srv.box.loses = "message";
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rev-retry" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pRetry);
    await until(() => srv.box.droppedCommands.includes(expectedCmd));
    srv.box.loses = null;
    // Retry waits for reconnect backoff plus the 5-second GoingOn.again() cadence.
    await until(() => desk.runs("rev-retry").length === 2 && desk.story("rev-retry").at(-1) === "completed", 12_000);
    assert.equal(srv.box.droppedCommands.filter((cmd) => cmd === expectedCmd).length >= 1, true, "first dispatch attempt used expected commandId");
    assert.equal(desk.dispatched.filter(({ commandId }) => commandId === expectedCmd).length, 1, "retry after dropped message used exact same commandId and ran once");

    // 7. Person-begun held runs on a multi-provider start thread record isPersonRun on the Wait and clear it once the wait ends (r...2017).
    await onlyOpen(broam, "codex");
    desk.open("rev-cache", "claude-code");
    srv.broam.recordStart(srv.box.id, "rev-cache", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ], ["start-cache"]);
    for (let i = 0; i < 3; i++) {
      await onlyOpen(broam, "codex");
      const rPerson = desk.send("rev-cache", { createdBy: "user" });
      assert.equal((await desk.over("rev-cache", rPerson)).failure?.class, "usage_limit");
      await broam.isHeld("rev-cache");
      await sleep(250);
      assert.equal(desk.model("rev-cache").instance, "claudeAgent", "person-begun run does not auto-move");
      await openAll(broam);
      await until(() => desk.runs("rev-cache").length === (i + 1) * 2 && desk.story("rev-cache").at(-1) === "completed");
      await broam.isHeld("rev-cache", false);
    }
    await srv.halt();
    const turnStore = srv.turns();
    try {
      assert.deepEqual(turnStore.waits().filter(({ thread }) => thread === "rev-cache"), [], "no per-run cache entries survive after waits settle");
    } finally {
      turnStore.close();
    }
    await srv.restart();
  }));

  test("moves share state('order') with overrides and removals, even in the same second", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await setPools(broam, { "claude-code": 0, codex: 25, antigravity: 25 });
    desk.open("ord-1", "claude-code");
    desk.open("ord-2", "claude-code");
    const r1 = desk.send("ord-1");
    const r2 = desk.send("ord-2");
    assert.equal((await desk.over("ord-1", r1)).failure?.class, "usage_limit");
    assert.equal((await desk.over("ord-2", r2)).failure?.class, "usage_limit");
    await broam.isHeld("ord-1");
    await broam.isHeld("ord-2");

    // Stop T3 Code briefly so moves stay recorded cleanly while we interleave actions.
    await srv.box.stop();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "ord-1" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "ord-1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2 });
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "ord-2" }, "provider-instance": "antigravity", model: "gemini-3.8-flash" });
    await srv.change("workspace.remove", { workspace: srv.box.id });

    const store = new Store(srv.dataDir(), "read");
    try {
      const m1 = store.movesOf(srv.box.id, "ord-1")[0]!;
      const ov = store.override(granted.override.id)!;
      const m2 = store.movesOf(srv.box.id, "ord-2")[0]!;
      const rem = store.removals().at(-1)!;
      assert.ok(m1.number < ov.number, `move 1 (${m1.number}) must precede override (${ov.number}) in shared state('order')`);
      assert.ok(ov.number < m2.number, `override (${ov.number}) must precede move 2 (${m2.number}) in shared state('order')`);
      assert.ok(m2.number < rem.number, `move 2 (${m2.number}) must precede removal (${rem.number}) in shared state('order')`);
    } finally {
      store.close();
    }
    await srv.box.start();
  }));

  test("workspace.remove ends pending moves in the same transaction, and change.undo does not bring them back", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");
    desk.open("rem-undo", "claude-code");
    const r1 = desk.send("rem-undo");
    assert.equal((await desk.over("rem-undo", r1)).failure?.class, "usage_limit");
    await broam.isHeld("rem-undo");

    // Record a person move while T3 Code is offline so it has not dispatched yet.
    await srv.box.stop();
    const p1 = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rem-undo" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, p1);
    {
      const store = new Store(srv.dataDir(), "read");
      try {
        assert.ok(store.activeMove(srv.box.id, "rem-undo", r1) !== null);
      } finally {
        store.close();
      }
    }

    // Commit workspace.remove directly to broam.db while halted (simulating a crash right after the SQLite transaction commits, before Turns.remove can run).
    await srv.halt();
    const remId = randomUUID();
    {
      const store = new Store(srv.dataDir());
      try {
        const budgets = new Budgets(store);
        const labels = new Labels(store, () => budgets.now().covers, () => srv.clock.now);
        const changes = new Changes(store, { problem: () => null, follow: (change) => labels.follow(change, false), nextReset: () => null, lastWeekEnd: () => 0, isChangedSince: () => false }, () => srv.clock.now);
        const found = store.workspaces().find(({ id }) => id === srv.box.id)!;
        changes.make(remId, "workspace.remove", { issuer: "https://id.example.com", subject: "1", name: "Ana" }, () => {
          const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), srv.box.id));
          settings.set(WORKSPACE_REMOVED(srv.box.id), { at: srv.clock.now, clients: found.clients });
          settings.set(WORKSPACE_HELD(srv.box.id), null);
          return { settings };
        });
        assert.equal(store.activeMove(srv.box.id, "rem-undo", r1), null, "workspace.remove ends unrun moves in the same transaction");
        assert.ok(store.movesOf(srv.box.id, "rem-undo")[0]!.endedAt !== null);
      } finally {
        store.close();
      }
    }

    // Restart Broam, undo the removal, and bring T3 Code back: the ended move does NOT fire, while a new press works.
    await srv.restart();
    await srv.change("change.undo", { undo: remId });
    await srv.box.start();
    await until(() => srv.box.isFollowed, 12_000);
    await broam.isHeld("rem-undo", true);
    await sleep(400);
    assert.equal(desk.dispatched.filter(({ threadId }) => threadId === "rem-undo").length, 0, "undoing workspace.remove must not bring back the ended move");
    assert.equal(desk.runs("rem-undo").length, 1);

    const p2 = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "rem-undo" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, p2);
    await until(() => desk.runs("rem-undo").length === 2 && desk.story("rem-undo").at(-1) === "completed");
    assert.equal(desk.model("rem-undo").instance, "codex");
    assert.equal(desk.dispatched.some(({ commandId }) => commandId === `broam:move:${p2}:${r1}`), true);
  }));

  test("a workspace that is only measured offers no move, blocks nothing, refuses thread.move, and releases any pending move on its original provider", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");

    // 1. A thread held while gated with a pending move: switching to measured-only ends the move and lets it continue on Claude.
    desk.open("meas-pending", "claude-code");
    const rPending = desk.send("meas-pending");
    assert.equal((await desk.over("meas-pending", rPending)).failure?.class, "usage_limit");
    await broam.isHeld("meas-pending");
    await srv.box.stop();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "meas-pending" }, "provider-instance": "codex", model: "gpt-6.2-sol" });

    // Switch workspace to measured-only.
    await srv.change("workspace.hold", { workspace: srv.box.id, held: false });
    const refusedMove = await srv.asked("thread.move", {
      "change-id": randomUUID(),
      thread: { workspace: srv.box.id, thread: "meas-pending" },
      "provider-instance": "codex",
      model: "gpt-6.2-sol",
      "held-run": "run-meas",
    });
    assert.equal(refusedMove.refused?.code, "not-held", "measured-only workspace refuses thread.move");

    await srv.box.start();
    await until(() => desk.runs("meas-pending").length === 2 && desk.story("meas-pending").at(-1) === "completed", 12_000);
    assert.equal(desk.model("meas-pending").instance, "claudeAgent", "measured-only workspace releases on original provider without moving");

    // 2. turn.check, thread, hook, and multi-provider automated start all see nothing blocked and offer no move.
    desk.open("meas-auto", "claude-code");
    srv.broam.recordStart(srv.box.id, "meas-auto", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ], ["start-meas-auto"]);
    const check = await srv.person("turn.check", {
      thread: { workspace: srv.box.id, thread: "meas-auto" },
      project: "shop",
      "provider-instance": "claudeAgent",
      model: "claude-opus-5-6",
    });
    assert.equal(check.blocked, null, "measured-only workspace blocks nothing and offers no move in turn.check");

    const rAuto = desk.send("meas-auto", { messageId: "start-meas-auto" });
    assert.equal((await desk.over("meas-auto", rAuto)).status, "completed");
    assert.equal(desk.model("meas-auto").instance, "claudeAgent", "automated thread runs directly on Claude without moving when measured-only");
    const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "meas-auto" } });
    assert.equal(view.state, "free");
    assert.equal(view.blocked, null);
    assert.equal(view.moved, null);
  }));

  test("a thread's move in a workspace that joins again starts clean: clears moved, remembered models, and start models, and works fresh", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");

    // 1. Automated thread auto-moves from Claude to Codex, so ThreadView.moved is populated.
    desk.open("rej-auto", "claude-code");
    srv.broam.recordStart(srv.box.id, "rej-auto", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ], ["start-rej-auto"]);
    const rAuto1 = desk.send("rej-auto", { messageId: "start-rej-auto" });
    assert.equal((await desk.over("rej-auto", rAuto1)).failure?.class, "usage_limit");
    await until(() => desk.runs("rej-auto").length === 2 && desk.story("rej-auto").at(-1) === "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-auto" } })).moved !== null);

    // 2. Person thread runs on Codex with non-default gpt-6.3-astra, then switches to Claude so codex->gpt-6.3-astra is only in thread_model.
    desk.open("rej-model", "codex", { model: "gpt-6.3-astra" });
    await until(async () => {
      const store = new Store(srv.dataDir(), "read");
      try {
        return store.threadModels(srv.box.id, "rej-model").get("codex")?.model === "gpt-6.3-astra";
      } finally {
        store.close();
      }
    });
    const rCodex = desk.send("rej-model");
    assert.equal((await desk.over("rej-model", rCodex)).status, "completed");
    await openAll(broam);
    const rSwitchClaude = desk.send("rej-model", { model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over("rej-model", rSwitchClaude)).status, "completed");
    await until(async () => {
      const store = new Store(srv.dataDir(), "read");
      try {
        return store.thread(srv.box.id, "rej-model")?.model?.instance === "claudeAgent";
      } finally {
        store.close();
      }
    });

    // 3. Remove workspace and join again (not undo).
    await srv.change("workspace.remove", { workspace: srv.box.id });
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-auto" } })).moved, null, "removed workspace hides prior auto-move via removalOf");

    await broam.rejoin();
    await srv.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: srv.box.id }] });
    await onlyOpen(broam, "codex");

    // Pre-removal moved banner is gone; pre-removal codex entry in thread_model is cleared; pre-removal thread_start is gone.
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-auto" } })).moved, null, "rejoined workspace does not show pre-removal auto-move");
    {
      const store = new Store(srv.dataDir(), "read");
      try {
        assert.equal(store.threadModels(srv.box.id, "rej-model").get("codex"), undefined, "rejoined workspace clears pre-removal remembered per-provider models");
      } finally {
        store.close();
      }
    }

    // Without a new start after rejoin, rej-auto is held on Claude and does NOT auto-move using pre-removal start models.
    const rAuto2 = desk.send("rej-auto", { messageId: "start-rej-auto", model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over("rej-auto", rAuto2)).failure?.class, "usage_limit");
    await broam.isHeld("rej-auto", true);
    await sleep(300);
    assert.equal(desk.model("rej-auto").instance, "claudeAgent", "pre-removal start models do not survive rejoin");

    // Offering another provider on rej-model uses T3 Code's default model (gpt-6.2-sol), not the pre-removal gpt-6.3-astra.
    const rModelHeld = desk.send("rej-model", { model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over("rej-model", rModelHeld)).failure?.class, "usage_limit");
    await broam.isHeld("rej-model", true);
    const modelView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-model" } });
    assert.equal(modelView.blocked?.["another-provider"]?.model, "gpt-6.2-sol", "rejoined workspace offers default model rather than pre-removal remembered model");

    // Recording a fresh start after rejoin auto-moves cleanly and shows the new ThreadView.moved.
    srv.broam.recordStart(srv.box.id, "rej-auto", [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ], ["start-rej-auto"]);
    await until(() => desk.runs("rej-auto").length === 4 && desk.story("rej-auto").at(-1) === "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-auto" } })).moved !== null);
    const afterRejoin = (await srv.person("thread", { thread: { workspace: srv.box.id, thread: "rej-auto" } })).moved!;
    assert.equal(afterRejoin.from.id, "claude/7d");
    assert.equal(afterRejoin.to.id, "codex/7d");
  }));

  test("review round 2 regressions: unknown catalog waits without ending move, confirmed disabled catalog ends move, emptying held queue before final read stops dispatch, and completed person move leaves no pending wait to scan", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;

    // 1. Unknown catalog after restart waits with nothing written until subscribeServerConfig arrives (r5088961878).
    await onlyOpen(broam, "codex");
    desk.open("r2-cat", "claude-code");
    const rCat = desk.send("r2-cat");
    assert.equal((await desk.over("r2-cat", rCat)).failure?.class, "usage_limit");
    await broam.isHeld("r2-cat");
    await srv.box.stop();
    const pCat = randomUUID();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r2-cat" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pCat);

    await srv.halt();
    const configGate = Promise.withResolvers<void>();
    srv.box.onSubscribeConfig = () => configGate.promise;
    await srv.box.start();
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await sleep(300);
    {
      const store = new Store(srv.dataDir(), "read");
      try {
        const active = store.activeMove(srv.box.id, "r2-cat", rCat);
        assert.ok(active !== null && active.endedAt === null, "move stays due while provider catalog has not arrived since connecting");
      } finally {
        store.close();
      }
    }
    assert.equal(desk.runs("r2-cat").length, 1, "nothing dispatches before catalog arrives");
    srv.box.onSubscribeConfig = () => undefined;
    configGate.resolve();
    await until(() => desk.runs("r2-cat").length === 2 && desk.story("r2-cat").at(-1) === "completed");
    assert.equal(desk.model("r2-cat").instance, "codex");
    assert.equal(desk.dispatched.some(({ commandId }) => commandId === `broam:move:${pCat}:${rCat}`), true);

    // 1b. Once a catalog DOES arrive with the target disabled, the move IS ended cleanly.
    desk.open("r2-cat-off", "claude-code");
    const rCatOff = desk.send("r2-cat-off");
    assert.equal((await desk.over("r2-cat-off", rCatOff)).failure?.class, "usage_limit");
    await broam.isHeld("r2-cat-off");
    await srv.box.stop();
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r2-cat-off" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    await srv.halt();
    const offGate = Promise.withResolvers<void>();
    srv.box.providerOverrides.set("codex", { enabled: false });
    srv.box.onSubscribeConfig = () => offGate.promise;
    await srv.box.start();
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await sleep(250);
    {
      const store = new Store(srv.dataDir(), "read");
      try {
        assert.ok(store.activeMove(srv.box.id, "r2-cat-off", rCatOff) !== null, "still waits while catalog is unknown");
      } finally {
        store.close();
      }
    }
    srv.box.onSubscribeConfig = () => undefined;
    offGate.resolve();
    await until(() => {
      const store = new Store(srv.dataDir(), "read");
      try {
        return store.activeMove(srv.box.id, "r2-cat-off", rCatOff) === null;
      } finally {
        store.close();
      }
    });
    srv.box.providerOverrides.delete("codex");
    srv.box.disconnect();
    await until(() => srv.box.isFollowed, 12_000);

    // 2. Emptying a held-only queue before Broam's final read stops dispatch even though latestExecuted run ID is unchanged (r5088962101).
    await onlyOpen(broam, "codex");
    desk.open("r2-q", "claude-code");
    const rq1 = desk.send("r2-q");
    desk.send("r2-q");
    assert.equal((await desk.over("r2-q", rq1)).failure?.class, "usage_limit");
    await broam.isHeld("r2-q");
    await srv.halt();
    srv.xolotl.holds.age(16_000);
    desk.restart("r2-q");
    const rqPass = desk.resumeItself("r2-q");
    await desk.over("r2-q", rqPass);
    await srv.restart();
    await until(() => srv.box.isFollowed);
    await broam.isHeld("r2-q");

    const readGate = Promise.withResolvers<void>();
    let readPaused = false;
    srv.box.onRead = (threadId) => {
      if (threadId !== "r2-q" || readPaused) return undefined;
      readPaused = true;
      srv.box.onRead = () => undefined;
      return readGate.promise;
    };
    const beforeQDispatches = desk.dispatched.filter(({ threadId }) => threadId === "r2-q").length;
    await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r2-q" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
    await until(() => readPaused);
    desk.empty("r2-q");
    await broam.isHeld("r2-q", false);
    readGate.resolve();
    await sleep(300);
    assert.equal(desk.dispatched.filter(({ threadId }) => threadId === "r2-q").length, beforeQDispatches, "must not dispatch move after held queue was emptied before final read");
    assert.equal(desk.model("r2-q").instance, "claudeAgent");

    // 3. Completed person move leaves no wait behind; reconnect and archive leave its historical row untouched (r5088962307).
    await broam.isHeld("r2-cat", false);
    srv.box.disconnect();
    await until(() => srv.box.isFollowed, 12_000);
    desk.archive("r2-cat");
    await sleep(200);
    {
      const store = new Store(srv.dataDir(), "read");
      try {
        const move = store.movesOf(srv.box.id, "r2-cat")[0]!;
        assert.equal(move.endedAt, null, "historical completed person move is never retired on reconnect or archive once its wait ended");
      } finally {
        store.close();
      }
    }
  }));

  test("review round 3 regression: archive and unavailable target end moves synchronously on wait across quick unarchive, restart, and new press while worker write hangs", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await setPools(broam, { "claude-code": 0, codex: 25, antigravity: 25 });

    const origAsk = Background.prototype.ask;
    const pendingGates: PromiseWithResolvers<void>[] = [];
    const gate = (): PromiseWithResolvers<void> => {
      const next = Promise.withResolvers<void>();
      pendingGates.push(next);
      return next;
    };
    let intercept: ((task: string, given: readonly unknown[], run: () => Promise<unknown>) => Promise<unknown> | undefined) | null = null;
    Background.prototype.ask = (function (this: Background, task: string, ...given: readonly unknown[]): Promise<unknown> {
      const run = (): Promise<unknown> => origAsk.apply(this, [task, ...given] as never);
      return intercept?.(task, given, run) ?? run();
    }) as typeof origAsk;

    try {
      // 1 & 2. Reviewer's reproduction + new press after reopening while the old endMovesOf write still hangs (r5089310738).
      desk.open("r3-hang", "claude-code");
      const rHang = desk.send("r3-hang");
      assert.equal((await desk.over("r3-hang", rHang)).failure?.class, "usage_limit");
      await broam.isHeld("r3-hang");
      await srv.box.stop();
      const pOld = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-hang" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pOld);
      desk.archive("r3-hang");

      const endGate = gate();
      let endCalls = 0;
      let endFinished = false;
      intercept = (task, _given, run) => {
        if (task !== "endMovesOf") return undefined;
        endCalls++;
        return endGate.promise.then(run).finally(() => (endFinished = true));
      };
      await srv.box.start();
      await until(() => srv.box.isFollowed && endCalls > 0, 12_000);
      await broam.isHeld("r3-hang", false);
      {
        const store = new Store(srv.dataDir(), "read");
        try {
          assert.ok(store.activeMove(srv.box.id, "r3-hang", rHang) !== null, "worker endMovesOf is still hanging so broam.db still has ended_at IS NULL");
        } finally {
          store.close();
        }
      }

      // Unarchive before the hanging endMovesOf completes and trigger a continuation pass.
      desk.unarchive("r3-hang");
      await broam.isHeld("r3-hang", true);
      await broam.shareOn("codex/7d", 25);
      await sleep(400);
      assert.equal(desk.dispatched.filter(({ threadId }) => threadId === "r3-hang").length, 0, "quick unarchive while endMovesOf hangs must not revive cancelled move");
      assert.equal(desk.runs("r3-hang").length, 1);

      // Press a new move while the old endMovesOf STILL hangs, pause before dispatch so the late endMovesOf finishes first, and verify the new move still runs.
      const readGate = gate();
      let readPaused = false;
      srv.box.onRead = (threadId) => {
        if (threadId !== "r3-hang" || readPaused) return undefined;
        readPaused = true;
        srv.box.onRead = () => undefined;
        return readGate.promise;
      };
      const pNew = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-hang" }, "provider-instance": "antigravity", model: "gemini-3.8-flash" }, pNew);
      await until(() => readPaused);
      endGate.resolve();
      await until(() => endFinished);
      readGate.resolve();
      await until(() => desk.runs("r3-hang").length === 2 && desk.story("r3-hang").at(-1) === "completed");
      assert.equal(desk.model("r3-hang").instance, "antigravity");
      assert.equal(desk.dispatched.some(({ threadId, commandId }) => threadId === "r3-hang" && commandId === `broam:move:${pNew}:${rHang}`), true);
      assert.equal(desk.dispatched.some(({ threadId, commandId }) => threadId === "r3-hang" && commandId === `broam:move:${pOld}:${rHang}`), false);

      // 3. Same with a Broam restart between archive and reopening (worker write lost before restart; turns.db preserves endedMove).
      desk.open("r3-restart", "claude-code");
      const rRestart = desk.send("r3-restart");
      assert.equal((await desk.over("r3-restart", rRestart)).failure?.class, "usage_limit");
      await broam.isHeld("r3-restart");
      await srv.box.stop();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-restart" }, "provider-instance": "codex", model: "gpt-6.2-sol" });
      desk.archive("r3-restart");

      let dropped = false;
      intercept = (task) => {
        if (task !== "endMovesOf") return undefined;
        dropped = true;
        return Promise.reject(new Error("simulated lost endMovesOf before restart"));
      };
      await srv.box.start();
      await until(() => srv.box.isFollowed && dropped, 12_000);
      await broam.isHeld("r3-restart", false);
      {
        const store = new Store(srv.dataDir(), "read");
        try {
          assert.ok(store.activeMove(srv.box.id, "r3-restart", rRestart) !== null, "broam.db still has ended_at IS NULL after lost endMovesOf");
        } finally {
          store.close();
        }
      }
      // Restart Broam while the thread is still archived and broam.db still lacks ended_at.
      intercept = (task) => (task === "endMovesOf" ? Promise.reject(new Error("still unavailable")) : undefined);
      await srv.restart();
      await until(() => srv.box.isFollowed, 12_000);
      desk.unarchive("r3-restart");
      await broam.isHeld("r3-restart", true);
      await broam.shareOn("codex/7d", 25);
      await sleep(400);
      assert.equal(desk.dispatched.filter(({ threadId }) => threadId === "r3-restart").length, 0, "reopening after restart with lost endMovesOf must not revive cancelled move");
      assert.equal(desk.runs("r3-restart").length, 1);

      // A new press after restart still works even while endMovesOf never wrote ended_at.
      intercept = null;
      const pAfterRestart = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-restart" }, "provider-instance": "antigravity", model: "gemini-3.8-flash" }, pAfterRestart);
      await until(() => desk.runs("r3-restart").length === 2 && desk.story("r3-restart").at(-1) === "completed");
      assert.equal(desk.model("r3-restart").instance, "antigravity");

      // 4. Target gone / disabled while endMove hangs: wait.endedMove ends the move at once, so a new press succeeds while endMove still hangs and the old Codex move never revives.
      desk.open("r3-target", "claude-code");
      const rTarget = desk.send("r3-target");
      assert.equal((await desk.over("r3-target", rTarget)).failure?.class, "usage_limit");
      await broam.isHeld("r3-target");
      await srv.box.stop();
      const pTargetOld = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-target" }, "provider-instance": "codex", model: "gpt-6.2-sol" }, pTargetOld);
      srv.box.providerOverrides.set("codex", { enabled: false });

      const endMoveGate = gate();
      let endMovePaused = false;
      intercept = (task, _given, run) => {
        if (task !== "endMove") return undefined;
        endMovePaused = true;
        return endMoveGate.promise.then(run);
      };
      await srv.box.start();
      await until(() => srv.box.isFollowed && endMovePaused, 12_000);
      srv.box.providerOverrides.delete("codex");
      srv.box.pushProviders();
      const pTargetNew = randomUUID();
      await srv.change("thread.move", { thread: { workspace: srv.box.id, thread: "r3-target" }, "provider-instance": "antigravity", model: "gemini-3.8-flash" }, pTargetNew);
      await until(() => desk.runs("r3-target").length === 2 && desk.story("r3-target").at(-1) === "completed");
      assert.equal(desk.model("r3-target").instance, "antigravity");
      assert.equal(desk.dispatched.some(({ threadId, commandId }) => threadId === "r3-target" && commandId === `broam:move:${pTargetOld}:${rTarget}`), false);
      endMoveGate.resolve();
      intercept = null;
    } finally {
      intercept = null;
      Background.prototype.ask = origAsk;
      srv.box.onRead = () => undefined;
      srv.box.providerOverrides.delete("codex");
      for (const one of pendingGates) one.resolve();
    }
  }));

  test("thread.move and automatic moves name no revision and leave the division revision unchanged", Holding.withCommand(async (broam, desk) => {
    const { serving: srv } = broam;
    await onlyOpen(broam, "codex");

    // 1. A person's thread.move names no revision and leaves division.revision unchanged (even if another person raised it meanwhile).
    desk.open("move-rev-person", "claude-code");
    const heldRun = desk.send("move-rev-person");
    assert.equal((await desk.over("move-rev-person", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("move-rev-person");

    const beforePersonMove = (await srv.person("budgets", {})).division.revision;
    const personAnswer = await srv.asked("thread.move", {
      "change-id": randomUUID(),
      thread: { workspace: srv.box.id, thread: "move-rev-person" },
      "provider-instance": INSTANCE_OF.codex.instance,
      model: INSTANCE_OF.codex.model,
      "held-run": heldRun,
    });
    assert.ok(personAnswer.result !== undefined, "thread.move succeeds without naming a revision");
    await until(() => desk.runs("move-rev-person").length === 2 && desk.story("move-rev-person").at(-1) === "completed");
    assert.equal((await srv.person("budgets", {})).division.revision, beforePersonMove, "thread.move must not raise the division revision");

    // 2. An automatic move also leaves division.revision unchanged.
    desk.open("move-rev-auto", "claude-code");
    srv.broam.recordStart(srv.box.id, "move-rev-auto", [
      { instance: INSTANCE_OF["claude-code"].instance, model: INSTANCE_OF["claude-code"].model },
      { instance: INSTANCE_OF.codex.instance, model: INSTANCE_OF.codex.model },
    ], ["start-move-rev-auto"]);
    const autoHeldRun = desk.send("move-rev-auto", { messageId: "start-move-rev-auto" });
    assert.equal((await desk.over("move-rev-auto", autoHeldRun)).failure?.class, "usage_limit");
    await until(() => desk.runs("move-rev-auto").length === 2 && desk.story("move-rev-auto").at(-1) === "completed");
    assert.equal((await srv.person("budgets", {})).division.revision, beforePersonMove, "automatic move must not raise the division revision");
  }));
});
