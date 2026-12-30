import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DAY, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { AFTER_ASK_CARRY_ON, OVERRIDE_AFTER_ASK_CARRY_ON } from "../src/turns/need.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import { PROVIDER_FAILED, type Agent } from "./stand-ins/desk.ts";
import { until } from "./until.ts";

const SEEDS = 24;
const AGENTS: readonly Agent[] = ["claude-code", "codex", "antigravity"];
const INSTANCE = {
  "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6", xolotlProvider: "claude", provider: "claude" },
  codex: { instance: "codex", model: "gpt-6.2-sol", xolotlProvider: "codex", provider: "codex" },
  antigravity: { instance: "antigravity", model: "gemini-3.8-flash", xolotlProvider: "cloudcode-pa.googleapis.com", provider: "antigravity" },
} as const;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function prepareAllAgents(convByAgent: Readonly<Record<Agent, string>>, xolotlSkewMs: number): (srv: Serving) => void {
  return (srv) => {
    srv.askHoldAfter = 100;
    srv.xolotl.holds.restart(xolotlSkewMs);
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    const at = base - INTERVAL + 10;
    for (const agent of AGENTS) {
      const { xolotlProvider, model } = INSTANCE[agent];
      const session = sessionDigest(agent, convByAgent[agent]);
      for (let i = 0; i < 4; i++) {
        srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: xolotlProvider, model, price: 0.5 });
      }
      srv.xolotl.log.push({ at, client: "agents/other", session: `other-${agent}`, provider: xolotlProvider, model, price: 18 });
    }
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  };
}

/**
 * Independent test-side oracle for `need.ask`: tracks accepted presses, budget/override state, workspace hold/removal,
 * archive state, multi-request/tool-calling asks, queued refusals during questions, concurrent grants while answering,
 * moves after answers, budget closing between dispatch and hook, and failing worker writes — never reading Broam's
 * internal stores — and compares every dispatch and completed run against the contract.
 */
suite("random sequences of need.ask against an independent oracle", () => {
  test(`across ${SEEDS} seeds: bounded asks, owed carry-ons, concurrent grants, moves after answers, closed-on-hook refusal, failed worker writes, and never sticking`, async () => {
    const convs: Record<Agent, string> = { "claude-code": "rnd-claude", codex: "rnd-codex", antigravity: "rnd-agy" };
    // Run the entire random play with Xolotl's clock skewed by a deterministic random amount up to ±30 seconds and in-margin network transit both ways.
    const netRng = mulberry32(99173);
    const xolotlSkewMs = Math.round((netRng() * 2 - 1) * 30_000);
    const broam = await Holding.start(prepareAllAgents(convs, xolotlSkewMs));
    const { serving: srv, desk } = broam;
    srv.xolotl.holds.takes = () => [Math.floor(netRng() * 60), Math.floor(netRng() * 150)];
    desk.hookTransit = () => Math.floor(netRng() * 120);
    const hit = {
      ignoredNote: 0,
      queuedDuringAsk: 0,
      twoGrantsAtOnce: 0,
      moveAfterAnswer: 0,
      closedBeforeRun: 0,
      failedWorkerWrite: 0,
    };
    try {
      // Establish Antigravity rise so all 3 agents have a measured request price.
      const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
      srv.box.setLimits({ readAt: base - 1, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 20, resetsAt: srv.clock.now + 3 * DAY + 17 }] });

      // Link one thread per agent once while open.
      for (const agent of AGENTS) {
        const id = `t-${agent}`;
        desk.open(id, agent, { conversation: convs[agent] });
        const seedRun = desk.send(id);
        assert.equal((await desk.over(id, seedRun)).status, "completed");
      }
      await until(async () => {
        await srv.broam.look();
        for (const agent of AGENTS) {
          const view = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: `t-${agent}` } });
          if (view.result === undefined || !view.result.used.some((u) => u.thread > 0)) return false;
        }
        return true;
      });
      const poolByProvider = new Map((await srv.person("overview", {})).division.pools.map((p) => [p.provider, p.id]));

      const replies = [
        "2-5 requests: finish the patch",
        "1 request: quick fix",
        "not sure at all",
        "999999 requests: overflow",
        "3-6 steps: update tests and docs",
      ];

      for (let seed = 1; seed <= SEEDS; seed++) {
        const rand = mulberry32(seed * 7919 + 13);
        const initialAgent = AGENTS[seed % AGENTS.length]!;
        const threadId = `t-${initialAgent}`;
        const currentOf = (): (typeof INSTANCE)[Agent] => {
          const currentInst = desk.model(threadId).instance;
          const found = AGENTS.find((a) => INSTANCE[a].instance === currentInst) ?? initialAgent;
          return INSTANCE[found];
        };

        // Independent oracle state for this seed.
        let budgetOpen = false;
        let wsHeld = true;
        let archived = false;
        let removedUndoId: string | null = null;
        let hasOverride = false;
        const acceptedAskPresses = new Set<string>();
        const acceptedQuestions: { readonly changeId: string; readonly heldRun: string; readonly messageId: string; readonly atDisp: number; readonly atRuns: number }[] = [];
        const acceptedMoves: { readonly changeId: string; readonly heldRun: string; readonly toInstance: string; readonly toModel: string; readonly atDisp: number; readonly atRuns: number }[] = [];
        const acceptedGrants: { readonly overrideId: string; readonly atDisp: number; readonly atRuns: number }[] = [];
        const ignoredAskMsgs = new Set<string>();
        const unblockedDuringAsk = new Set<string>();
        const markUnblocked = (): void => {
          for (const r of desk.runs(threadId)) if (r.endedAt === null) unblockedDuringAsk.add(r.message);
        };
        const dispatchedBeforeSeed = desk.dispatched.length;
        const runsBeforeSeed = desk.runs(threadId).length;
        const xolotlBeforeSeed = srv.xolotl.holds.asked.length;
        const agyBeforeSeed = desk.antigravity.length;
        const lastPress: { id: string | null } = { id: null };
        const openedAltPools = new Set<string>();

        /** Round 6 invariant checked after every step and every restart: every accepted press (move, question, grant) has gone out, ended for a reason the view shows, or waits for a named cause. */
        const assertAcceptedPressInvariant = async (label: string): Promise<void> => {
          if (srv.box.loses !== null) return;
          for (const m of acceptedMoves) {
            await until(async () => {
              if (desk.dispatched.slice(m.atDisp).some((d) => d.threadId === threadId && (d.commandId.startsWith(`broam:move:${m.changeId}:`) || (d.commandId.startsWith("broam:asked:") && d.modelSelection?.instanceId === m.toInstance)))) return true;
              if (archived || removedUndoId !== null || !wsHeld || !srv.box.isFollowed) return true;
              const runsNow = desk.runs(threadId);
              if (runsNow.some((r) => r.endedAt === null && r.status !== "queued")) return true;
              if (runsNow.slice(m.atRuns).some((r) => r.endedAt !== null && r.status !== "cancelled")) return true;
              const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
              if (v.state === "free") return true;
              const chkTarget = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: threadId }, project: "shop", "provider-instance": m.toInstance, model: m.toModel });
              if (chkTarget.blocked !== null) return true;
              return false;
            }, 6000);
          }
          for (const q of acceptedQuestions) {
            await until(async () => {
              if (desk.dispatched.slice(q.atDisp).some((d) => d.threadId === threadId && d.messageId === q.messageId)) return true;
              if (archived || removedUndoId !== null || !wsHeld || !srv.box.isFollowed) return true;
              const runsNow = desk.runs(threadId);
              if (runsNow.some((r) => r.endedAt === null && r.status !== "queued")) return true;
              if (runsNow.slice(q.atRuns).some((r) => r.endedAt !== null && r.status !== "cancelled")) return true;
              const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
              if (v.state === "free" || v.blocked?.reasons.some((r) => r.kind === "provider-limit")) return true;
              return false;
            }, 6000);
          }
          for (const g of acceptedGrants) {
            await until(async () => {
              if (desk.dispatched.slice(g.atDisp).some((d) => d.threadId === threadId)) return true;
              if (desk.runs(threadId).slice(g.atRuns).some((r) => r.status !== "queued")) return true;
              if (archived || removedUndoId !== null || !srv.box.isFollowed) return true;
              const ovs = (await srv.person("overview", {})).overrides;
              if (!ovs.some((o) => o.id === g.overrideId && o.state === "open")) return true;
              const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
              if (v.state === "answering" || v.running || v.state !== "held") return true;
              const cur = currentOf();
              const chk = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: threadId }, project: "shop", "provider-instance": cur.instance, model: cur.model });
              if (chk.blocked !== null) return true;
              return false;
            }, 6000);
          }
          void label;
        };

        desk.onDispatchedScript = undefined;
        srv.box.onBeforeDispatch = () => undefined;
        srv.xolotl.holds.takes = () => [0, 0];
        desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? replies[Math.floor(rand() * replies.length)] : undefined);

        // Reset thread back to its nominal agent if an earlier seed moved it, while open.
        await broam.open();
        if (desk.model(threadId).instance !== INSTANCE[initialAgent].instance) {
          const resetRun = desk.send(threadId, { model: { instance: INSTANCE[initialAgent].instance, model: INSTANCE[initialAgent].model } });
          assert.equal((await desk.over(threadId, resetRun)).status, "completed");
        }

        await broam.close();
        // Start each seed with a freshly held turn so the thread enters the seed in a held state.
        // For Scenario B (`seed % 6 === 2`), also queue a pre-existing message BEFORE `need.ask` (`askedAt <= ask.began`).
        const special = seed % 6;
        const initialHeld = desk.send(threadId);
        let preQueuedId: string | null = null;
        if (special === 2) {
          preQueuedId = desk.send(threadId);
          assert.equal(desk.run(threadId, preQueuedId).status, "queued");
        }
        assert.equal((await desk.over(threadId, initialHeld)).failure?.class, "usage_limit", `seed ${seed}: initial turn must be held`);
        await broam.isHeld(threadId);

        // Dedicated scenario injection on selected seeds so all 6 scenarios are guaranteed and interleaved with random steps.
        if (special === 1) {
          // Scenario A: model ignores the note (`requests: [220, 60]`) -> polling hold (or Antigravity PostInvocation) bounds it to <= 1 answered request and never yields state: "given".
          const current = currentOf();
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const expectedMsg = `broam:need:${pressId}:${heldRun}:message`;
          ignoredAskMsgs.add(expectedMsg);
          desk.onDispatchedScript = (sent) => (sent.messageId === expectedMsg ? { requests: [220, 60], tool: 300, reply: "2-3 requests: ignored the note" } : {});
          const res = await srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(pressId);
          await until(() => desk.runs(threadId).some((r) => r.message === expectedMsg));
          const askRun = desk.runs(threadId).find((r) => r.message === expectedMsg)!;
          assert.equal((await desk.over(threadId, askRun.id)).failure?.class, "usage_limit", `seed ${seed}: tool-calling ask must end in refusal`);
          await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).blocked?.need?.state === "none");
          desk.onDispatchedScript = undefined;
          hit.ignoredNote++;
        } else if (special === 2) {
          // Scenario B: pre-existing queued message (`askedAt <= ask.began`) refused behind plain-ended ask -> work remains owed, so opening sends carry-on first (never resumes queued run).
          const current = currentOf();
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const expectedMsg = `broam:need:${pressId}:${heldRun}:message`;
          const holdEnd = Promise.withResolvers<void>();
          desk.onDispatchedScript = (sent) => (sent.messageId === expectedMsg ? { beforeEnd: holdEnd.promise, reply: "2-3 requests: queued behind" } : {});
          const res = await srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(pressId);
          await until(() => desk.runs(threadId).some((r) => r.message === expectedMsg && r.status === "running"));
          const queuedId = preQueuedId!;
          assert.equal(desk.run(threadId, queuedId).status, "queued");
          // Delay Xolotl's hold briefly on Claude/Codex so the ask finishes plainly and the queued turn hits the hook and is refused.
          if (current.provider !== "antigravity") srv.xolotl.holds.takes = () => [200, 0];
          holdEnd.resolve();
          const askRun = desk.runs(threadId).find((r) => r.message === expectedMsg)!;
          await desk.over(threadId, askRun.id);
          srv.xolotl.holds.takes = () => [0, 0];
          if (desk.run(threadId, queuedId).status !== "queued") {
            const qDone = await desk.over(threadId, queuedId);
            assert.equal(qDone.failure?.class, "usage_limit", `seed ${seed}: queued turn behind ask must be refused while closed`);
          }
          await broam.isHeld(threadId);
          const beforeOpenDisp = desk.dispatched.length;
          await broam.open();
          budgetOpen = true;
          await until(() => desk.dispatched.slice(beforeOpenDisp).some((d) => d.threadId === threadId && d.text === AFTER_ASK_CARRY_ON));
          const sentAfter = desk.dispatched.slice(beforeOpenDisp).find((d) => d.threadId === threadId)!;
          assert.equal(sentAfter.text, AFTER_ASK_CARRY_ON, `seed ${seed}: owed work after ask + queued refusal must send AFTER_ASK_CARRY_ON`);
          assert.equal(sentAfter.manualContinuationOfRunId, undefined, `seed ${seed}: carry-on must never resume a run`);
          await until(() => desk.runs(threadId).every((r) => r.endedAt !== null));
          desk.onDispatchedScript = undefined;
          hit.queuedDuringAsk++;
        } else if (special === 3) {
          // Scenario C: two concurrent grants naming the same held-run while answering -> both succeed and amounts add up!
          const current = currentOf();
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const expectedMsg = `broam:need:${pressId}:${heldRun}:message`;
          const holdAsk = Promise.withResolvers<void>();
          desk.onDispatchedScript = (sent) => (sent.messageId === expectedMsg ? { tool: holdAsk.promise, reply: "2-4 requests: add up" } : {});
          const res = await srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(pressId);
          await until(async () => desk.runs(threadId).some((r) => r.message === expectedMsg && r.status === "running") && (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).state === "answering");
          const [g1, g2] = await Promise.all([
            srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, amount: 1, "held-run": heldRun }),
            srv.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, amount: 2, "held-run": heldRun }),
          ]);
          assert.notEqual(g1.result, undefined, `seed ${seed}: first concurrent grant while answering must succeed`);
          assert.notEqual(g2.result, undefined, `seed ${seed}: second concurrent grant while answering must succeed`);
          hasOverride = true;
          const openOvs = (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).overrides.filter((o) => o.state === "open");
          assert.equal(openOvs.reduce((sum, o) => sum + (typeof o.amount === "number" ? o.amount : 0), 0), 3, `seed ${seed}: concurrent grants must add up to 3`);
          holdAsk.resolve();
          await until(() => desk.dispatched.slice(dispatchedBeforeSeed).some((d) => d.threadId === threadId && d.text === OVERRIDE_AFTER_ASK_CARRY_ON));
          await until(() => desk.runs(threadId).every((r) => r.endedAt !== null));
          desk.onDispatchedScript = undefined;
          hit.twoGrantsAtOnce++;
        } else if (special === 4) {
          // Scenario D: move after an answer -> sends AFTER_ASK_CARRY_ON as a message on target provider, NEVER resumes the ask run!
          const current = currentOf();
          const targetAgent: Agent = current.provider === "claude" ? "codex" : "claude-code";
          const target = INSTANCE[targetAgent];
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const expectedMsg = `broam:need:${pressId}:${heldRun}:message`;
          const res = await srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(pressId);
          await until(async () => {
            const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
            return v.state === "held" && v.blocked?.need?.state === "given";
          });
          // Open ONLY the target provider so current provider remains held while target has room.
          await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: poolByProvider.get(target.provider)!, share: 10 }] });
          await srv.broam.look();
          const viewBeforeMove = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const beforeMoveDisp = desk.dispatched.length;
          await srv.change("thread.move", {
            thread: { workspace: srv.box.id, thread: threadId },
            "provider-instance": target.instance,
            model: target.model,
            "held-run": viewBeforeMove["held-run"]!,
          });
          await until(() => desk.dispatched.slice(beforeMoveDisp).some((d) => d.threadId === threadId && d.commandId.startsWith("broam:asked:")));
          const moveDisp = desk.dispatched.slice(beforeMoveDisp).find((d) => d.threadId === threadId && d.commandId.startsWith("broam:asked:"))!;
          assert.equal(moveDisp.manualContinuationOfRunId, undefined, `seed ${seed}: move after answer must NOT resume the estimate run`);
          assert.equal(moveDisp.text, AFTER_ASK_CARRY_ON, `seed ${seed}: move after answer must send AFTER_ASK_CARRY_ON`);
          assert.equal(moveDisp.modelSelection?.instanceId, target.instance);
          await until(() => desk.runs(threadId).every((r) => r.endedAt !== null));
          // Clear the per-pool override share before re-closing all pools.
          await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: poolByProvider.get(target.provider)!, share: null }] });
          await broam.close();
          hit.moveAfterAnswer++;
        } else if (special === 5) {
          // Scenario E: budget closes between carry-on dispatch and hook -> carry-on is refused by ordinary budgets (no #isOwn exemption)!
          const current = currentOf();
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const res = await srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(pressId);
          await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).state === "held");
          let closedOnCarryOn = false;
          srv.box.onBeforeDispatch = async (sent) => {
            if (!closedOnCarryOn && sent.threadId === threadId && sent.text === AFTER_ASK_CARRY_ON) {
              closedOnCarryOn = true;
              await broam.close();
            }
          };
          const beforeDisp = desk.dispatched.length;
          await broam.open();
          await until(() => desk.dispatched.slice(beforeDisp).some((d) => d.threadId === threadId && d.text === AFTER_ASK_CARRY_ON));
          const carryDisp = desk.dispatched.slice(beforeDisp).find((d) => d.threadId === threadId && d.text === AFTER_ASK_CARRY_ON)!;
          srv.box.onBeforeDispatch = () => undefined;
          await until(() => desk.runs(threadId).some((r) => r.message === carryDisp.messageId));
          const carryRun = desk.runs(threadId).find((r) => r.message === carryDisp.messageId)!;
          assert.equal((await desk.over(threadId, carryRun.id)).failure?.class, "usage_limit", `seed ${seed}: carry-on whose budget closed before its hook MUST be refused`);
          hit.closedBeforeRun++;
        } else {
          // Scenario F: draft need.ask + failing worker write on archive + restart -> retired draft is refused on closed budget, never admitted as asked!
          const current = currentOf();
          const draftMsg = `rnd-draft-${seed}-${randomUUID()}`;
          const draftPress = randomUUID();
          const res = await srv.asked("need.ask", { "change-id": draftPress, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "message-id": draftMsg });
          assert.notEqual(res.result, undefined);
          acceptedAskPresses.add(draftPress);
          desk.archive(threadId);
          await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).blocked?.need === null);
          await srv.halt();
          srv.simulateLostNeedHistory(srv.box.id, threadId);
          desk.unarchive(threadId);
          await srv.restart();
          await broam.isHeld(threadId);
          const sentDraft = desk.send(threadId, { messageId: draftMsg });
          const doneDraft = await desk.over(threadId, sentDraft);
          assert.equal(doneDraft.failure?.class, "usage_limit", `seed ${seed}: retired draft after failed worker write + restart must be refused`);
          assert.equal(desk.notes.get(sentDraft), undefined, `seed ${seed}: retired draft must NOT receive estimate note`);
          hit.failedWorkerWrite++;
        }

        // Now run random interleaved steps on top of the seed state.
        const steps = 6;
        for (let step = 0; step < steps; step++) {
          const roll = rand();
          const current = currentOf();

          if (removedUndoId !== null) {
            await srv.change("change.undo", { undo: removedUndoId });
            removedUndoId = null;
            await until(() => srv.box.isFollowed);
            continue;
          }

          if (archived) {
            desk.unarchive(threadId);
            archived = false;
            await sleep(30);
            continue;
          }

          if (roll < 0.25) {
            // Press need.ask (possibly concurrent duplicate or idempotent retry, sometimes with a tool-calling script).
            const isRetry = lastPress.id !== null && rand() < 0.3;
            const pressId = isRetry ? lastPress.id! : randomUUID();
            const loseAnswer = rand() < 0.25;
            if (loseAnswer) srv.box.loses = "answer";
            const currentView = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: threadId } });
            const heldRun = currentView.result?.["held-run"] ?? "none";
            if (!isRetry && rand() < 0.25 && heldRun !== "none") {
              const targetMsg = `broam:need:${pressId}:${heldRun}:message`;
              ignoredAskMsgs.add(targetMsg);
              desk.onDispatchedScript = (sent) => (sent.messageId === targetMsg ? { requests: [220, 60], tool: 300, reply: "2-3 requests: ignored" } : {});
            }
            const [res1, res2] = await Promise.all([
              srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun }),
              !isRetry && rand() < 0.5
                ? srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun })
                : Promise.resolve(null),
            ]);
            if (res1.result !== undefined) {
              acceptedAskPresses.add(pressId);
              if (!isRetry && heldRun !== "none") acceptedQuestions.push({ changeId: pressId, heldRun, messageId: `broam:need:${pressId}:${heldRun}:message`, atDisp: desk.dispatched.length, atRuns: desk.runs(threadId).length });
              lastPress.id = pressId;
            }
            if (res2?.result !== undefined) {
              assert.equal(res1.result, undefined, `seed ${seed}: two distinct need.ask presses succeeded simultaneously`);
            }
            if (loseAnswer) {
              await sleep(60);
              srv.box.loses = null;
            }
            await sleep(40);
          } else if (roll < 0.36) {
            // Queue several messages including a failing turn (at provider startup or mid-turn) in the middle of the queue!
            const allowedNow = budgetOpen || hasOverride || !wsHeld;
            const failsOnStart = rand() < 0.5;
            const r1 = desk.send(threadId, failsOnStart ? { failsOnStart: true } : { fails: true });
            const r2 = desk.send(threadId, {}, `behind-fail-a-${step}`);
            const r3 = desk.send(threadId, {}, `behind-fail-b-${step}`);
            if (desk.run(threadId, r1).status !== "queued") {
              const done = await desk.over(threadId, r1);
              if (!allowedNow && !failsOnStart) {
                assert.equal(done.failure?.class, "usage_limit", `seed ${seed}: non-ask turn ran while budget closed (step ${step})`);
              }
            } else {
              // Start the queued failing turn directly if idle, leaving messages behind it held in the queue.
              const started = desk.startQueued(threadId);
              if (started !== null) await desk.over(threadId, started);
              if (rand() < 0.3) desk.cancelQueued(threadId, r2);
              void r3;
            }
            await sleep(30);
          } else if (roll < 0.45) {
            // Press thread.move when held (opening an alternate provider if needed), exercising move acceptance + owed-after-failed-queue!
            const viewNow = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
            if (viewNow.state === "held" && viewNow["held-run"] !== null) {
              const targetAgent: Agent = current.provider === "claude" ? "codex" : "claude-code";
              const target = INSTANCE[targetAgent];
              const targetPool = poolByProvider.get(target.provider)!;
              if (!budgetOpen) {
                await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: targetPool, share: 10 }] });
                openedAltPools.add(targetPool);
                await srv.broam.look();
              }
              const freshView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
              if (freshView.state === "held" && freshView["held-run"] !== null) {
                const moveId = randomUUID();
                const atDisp = desk.dispatched.length;
                const atRuns = desk.runs(threadId).length;
                const moveRes = await srv.asked("thread.move", { "change-id": moveId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": target.instance, model: target.model, "held-run": freshView["held-run"] });
                if (moveRes.result !== undefined) {
                  acceptedMoves.push({ changeId: moveId, heldRun: freshView["held-run"], toInstance: target.instance, toModel: target.model, atDisp, atRuns });
                }
              }
            }
            await sleep(30);
          } else if (roll < 0.50) {
            const queued = desk.runs(threadId).filter((r) => r.status === "queued");
            if (queued.length > 0) desk.cancelQueued(threadId, queued[Math.floor(rand() * queued.length)]!.id);
            await sleep(25);
          } else if (roll < 0.55) {
            desk.archive(threadId);
            archived = true;
            await sleep(30);
          } else if (roll < 0.66) {
            budgetOpen = !budgetOpen;
            if (budgetOpen) {
              markUnblocked();
              await broam.open();
            } else await broam.close();
            await sleep(40);
          } else if (roll < 0.76) {
            if (!hasOverride) {
              markUnblocked();
              const atDisp = desk.dispatched.length;
              const atRuns = desk.runs(threadId).length;
              const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, amount: 2 });
              acceptedGrants.push({ overrideId: granted.override.id, atDisp, atRuns });
              hasOverride = true;
            } else {
              const openOvs = (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === threadId && o.state === "open");
              for (const ov of openOvs) await srv.change("override.withdraw", { override: ov.id });
              hasOverride = false;
            }
            await sleep(40);
          } else if (roll < 0.84) {
            wsHeld = !wsHeld;
            if (!wsHeld) markUnblocked();
            await srv.change("workspace.hold", { workspace: srv.box.id, held: wsHeld });
            await sleep(40);
          } else if (roll < 0.92) {
            const remId = randomUUID();
            await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
            removedUndoId = remId;
            await sleep(30);
          } else {
            await srv.halt();
            const ts = srv.turns();
            const rowsBeforeRestart = ts.questions();
            ts.close();
            await srv.restart();
            await until(() => srv.box.isFollowed);
            await sleep(40);
            // Check exact TurnStore question-row invariant after every restart.
            for (const q of rowsBeforeRestart) {
              if (q.workspace !== srv.box.id || q.thread !== threadId || archived || removedUndoId !== null) continue;
              if (q.state === "asked") {
                await until(async () => {
                  const askRunning = desk.runs(threadId).some((r) => r.id === q.run && r.endedAt === null);
                  if (askRunning) return true;
                  const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
                  return v.state !== "answering";
                }, 6000);
              } else if (q.state === "owed") {
                await until(async () => {
                  const runsNow = desk.runs(threadId);
                  const askBegan = q.began ?? 0;
                  const heldBack = runsNow.some((r) => r.status === "queued" && !r.message.startsWith("broam:") && r.askedAt > askBegan);
                  if (heldBack) return true;
                  const running = runsNow.some((r) => r.endedAt === null && r.status !== "queued");
                  if (running) return true;
                  const disp = desk.dispatched.some((d) => d.threadId === threadId && d.commandId === `broam:asked:${q.number}`);
                  if (disp) return true;
                  const satisfied = runsNow.some(
                    (r) =>
                      (r.message === `broam:asked:${q.number}:message` && (r.hasWorked || r.endedAt !== null))
                      || (!r.message.startsWith("broam:") && r.askedAt > askBegan && (r.status === "running" || r.hasWorked || r.failure?.class === "usage_limit")),
                  );
                  if (satisfied) return true;
                  const chk = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: threadId }, project: "shop", "provider-instance": current.instance, model: current.model });
                  if (chk.blocked !== null) return (await broam.heldNames()).includes(threadId);
                  return false;
                }, 6000);
              }
            }
          }

          // Live step-by-step invariant after every step and every restart (when thread is active and followed).
          await assertAcceptedPressInvariant(`seed ${seed} step ${step}`);
          if (!archived && removedUndoId === null && srv.box.loses === null) {
            await until(async () => {
              const v = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
              const runsNow = desk.runs(threadId);
              if (v.state === "answering") {
                const askRunning = runsNow.some((r) => r.message.startsWith("broam:need:") && r.endedAt === null);
                const pendingDispatch = runsNow.every((r) => r.endedAt !== null);
                return askRunning || pendingDispatch;
              }
              if (v.blocked?.need !== null && v.blocked?.need !== undefined) {
                const running = runsNow.some((r) => r.endedAt === null && r.status !== "queued");
                if (running) return true;
                return v.state === "held" && (await broam.heldNames()).includes(threadId);
              }
              return true;
            }, 6000);
          }
        }

        // Cleanup seed state: restore workspace, clear temporary alt-pool shares, unarchive, open budget, and verify thread is NEVER stuck.
        markUnblocked();
        desk.onDispatchedScript = undefined;
        srv.box.onBeforeDispatch = () => undefined;
        srv.xolotl.holds.takes = () => [0, 0];
        if (removedUndoId !== null) {
          await srv.change("change.undo", { undo: removedUndoId });
          await until(() => srv.box.isFollowed);
        }
        if (openedAltPools.size > 0) {
          await srv.change("shares.save", { changes: [...openedAltPools].map((pool) => ({ target: { kind: "budget" as const, budget: "storefront" }, pool, share: null })) });
          openedAltPools.clear();
        }
        if (archived) desk.unarchive(threadId);
        if (!wsHeld) await srv.change("workspace.hold", { workspace: srv.box.id, held: true });
        await broam.open();
        await until(async () => {
          const runs = desk.runs(threadId);
          const held = await broam.heldNames();
          const isIdle = runs.every((r) => r.status !== "running" && r.status !== "preparing");
          // A scripted provider error (`PROVIDER_FAILED`) rightly leaves the remaining queue to a person; resume it only once Broam itself no longer holds the thread.
          if (isIdle && !held.includes(threadId) && runs.some((r) => r.status === "queued" && r.isHeld && r.heldBy === PROVIDER_FAILED)) {
            desk.resumeQueue(threadId);
            return false;
          }
          return runs.every((r) => r.endedAt !== null) && !held.includes(threadId);
        }, 12_000);

        for (const ov of (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === threadId && o.state === "open")) {
          await srv.change("override.withdraw", { override: ov.id });
        }

        // Independent oracle assertions over everything dispatched during this seed:
        const seedDispatches = desk.dispatched.slice(dispatchedBeforeSeed);
        const seedRuns = desk.runs(threadId).slice(runsBeforeSeed);
        const seedXolotl = srv.xolotl.holds.asked.slice(xolotlBeforeSeed);
        const seedAgy = desk.antigravity.slice(agyBeforeSeed);
        const needCommandIds = new Set<string>();
        const askRunIds = new Set<string>();

        for (const sent of seedDispatches) {
          if (sent.commandId.startsWith("broam:need:")) {
            // 1. Every need dispatch must correspond to an accepted person press!
            const press = sent.commandId.split(":")[2]!;
            assert.ok(acceptedAskPresses.has(press), `seed ${seed}: Broam dispatched need without an accepted person press (${sent.commandId})`);
            needCommandIds.add(sent.commandId);
            const run = seedRuns.find((r) => r.message === sent.messageId);
            if (run !== undefined) {
              askRunIds.add(run.id);
              // 2. If the model ignored the note while blocked throughout, at most 1 request was answered!
              if (ignoredAskMsgs.has(sent.messageId) && !unblockedDuringAsk.has(sent.messageId)) {
                const answered = run.model.instance === "antigravity"
                  ? seedAgy.filter((id) => id === run.id).length
                  : seedXolotl.filter((a) => a.run === run.id && !a.isRefused).length;
                assert.ok(answered <= 1, `seed ${seed}: tool-calling ask run ${run.id} answered ${answered} requests (must be <= 1)`);
              }
            }
          }
          // 3. An estimate turn is NEVER continued via native resume (`manualContinuationOfRunId`), including on moves!
          if (sent.manualContinuationOfRunId !== undefined) {
            assert.ok(!askRunIds.has(sent.manualContinuationOfRunId), `seed ${seed}: Broam tried to native-resume an estimate run (${sent.manualContinuationOfRunId})`);
          }
        }
        // 4. Number of distinct need commands dispatched cannot exceed accepted presses.
        assert.ok(needCommandIds.size <= acceptedAskPresses.size, `seed ${seed}: dispatched ${needCommandIds.size} need commands for ${acceptedAskPresses.size} accepted presses`);
      }

      // Confirm every one of the 6 round-1 scenarios ran across the seeds.
      for (const [name, count] of Object.entries(hit)) {
        assert.ok(count >= 3, `expected scenario ${name} to run across all 3 agents (ran ${count} times)`);
      }
    } finally {
      await broam.stop();
    }
  });

  test("across 30 seeds: fault-injecting worker (late, failing, duplicate writes) and crash/restart between any two writes match independent question oracle", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { TurnStore } = await import("../src/store/turn-store.ts");
    const { Store } = await import("../src/store/store.ts");
    const { Turns } = await import("../src/turns/turns.ts");
    const { idsOfNeed } = await import("../src/turns/need.ts");
    const { askedNumberOf, isCarryOnHeldBack, mayGrantHeldRun, canPressQuestion, questionViewOf } = await import("../src/turns/question.ts");

    const dir = mkdtempSync(join(tmpdir(), "broam-rnd-fault-"));
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    const LIMIT = { message: "Storefront has used its 10% of Claude's week", resetsAt: 2000 };
    const BLOCKED = { reasons: [{ kind: "budget" as const, text: "Storefront has used its 10%", pool: "claude/7d" }], reopens: { at: "2027-03-06T00:00:00Z", about: false }, budget: "storefront", loans: {}, overrides: [] };
    const OPEN = { reasons: [], reopens: null, budget: "storefront", loans: {}, overrides: [] };

    try {
      for (let seed = 1; seed <= 30; seed++) {
        const rand = mulberry32(seed * 104729 + 7);
        const sub = join(dir, `seed-${seed}`);
        const store = new Store(sub);
        store.join({ workspace: "box", name: "box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, 100);
        let turnStore = new TurnStore(sub);
        let isBlocked = true;
        let clockMs = 10_000;
        let runSeq = 0;

        interface FakeRun {
          id: string;
          message: string;
          createdBy: "user" | "agent" | "system";
          askedAt: number;
          began: number;
          endedAt: number | null;
          hasBegun: boolean;
          isOver: boolean;
          limit: typeof LIMIT | null;
          reply: string | null;
          instance: string;
          model: string;
          conversation: string;
          scheduledTaskId: null;
          isWake: boolean;
          isPrompt: boolean;
          continues: string | null;
          hasWorked: boolean;
          canResume: boolean;
          isFailed: boolean;
          isStopped: boolean;
        }
        const runs: FakeRun[] = [];
        let archived = false;
        const pendingWorkerWrites: { readonly flush: () => void; readonly drop: () => void }[] = [];

        /** Fault-injecting wrapper: randomly drops/rejects, delays, duplicates, or executes worker writes. */
        const faultWrite = (fn: () => void): Promise<boolean> => {
          const mode = rand();
          if (mode < 0.3) return Promise.reject(new Error("simulated worker failure"));
          if (mode < 0.6) {
            const deferred = Promise.withResolvers<boolean>();
            pendingWorkerWrites.push({
              flush: () => {
                fn();
                if (rand() < 0.5) fn(); // duplicate delivery
                deferred.resolve(true);
              },
              drop: () => deferred.reject(new Error("simulated crash before worker write")),
            });
            return deferred.promise;
          }
          fn();
          if (rand() < 0.5) fn(); // immediate duplicate delivery
          return Promise.resolve(true);
        };

        const seenNow = () => {
          const active = runs.find((r) => r.hasBegun && !r.isOver) ?? null;
          const latest = active ?? runs.filter((r) => r.hasBegun || (r.isOver && !r.isStopped)).at(-1) ?? null;
          return {
            workspace: "box", id: "t1", project: "shop", title: "T1", parent: null, group: null,
            model: { instance: "claudeAgent", model: "claude-opus-5-6" },
            active: active?.id ?? null,
            latest: latest === null ? null : { id: latest.id, hasBegun: latest.hasBegun, isOver: latest.isOver, askedAt: latest.askedAt, began: latest.began, endedAt: latest.endedAt, limit: latest.limit, isFailed: latest.isFailed, isStopped: latest.isStopped },
            isQueueWaiting: runs.some((r) => !r.hasBegun && !r.isStopped),
            isGone: archived,
          };
        };

        const readNow = () => {
          const present = runs.find((r) => r.hasBegun && !r.isOver) ?? null;
          const last = runs.filter((r) => r.hasBegun && r.isOver).at(-1) ?? null;
          return {
            thread: { workspace: "box", id: "t1", project: "shop", title: "T1", parent: null, group: null, latestRun: last?.id ?? null, latestRunAt: 100, model: { instance: "claudeAgent", model: "claude-opus-5-6" } },
            model: { instance: "claudeAgent", model: "claude-opus-5-6" },
            present,
            last,
            run: (id: string) => runs.find((r) => r.id === id) ?? null,
            runs: [...runs],
            limited: runs.filter((r) => r.limit !== null),
            isQueueHeld: runs.some((r) => !r.hasBegun && !r.isStopped),
            conversations: [{ id: "conv-1", isOwn: true }],
            isGone: archived,
          };
        };

        let dispatched: { command: string; message: string; text: string; continues: string | null }[] = [];
        const makeTurns = () =>
          new Turns({
            store: turnStore,
            known: store,
            meet: () => undefined,
            xolotl: { hold: async (list) => new Map(list.map(({ id }) => [id, "held" as const])) },
            server: () => ({
              isConnected: true,
              hasCatalog: true,
              instances: [
                { instance: "claudeAgent", name: "Claude", provider: "claude", isAvailable: true, models: [{ slug: "claude-opus-5-6", name: "Opus", isDefault: true, isLegacy: false }], defaultModel: { slug: "claude-opus-5-6", name: "Opus", isDefault: true, isLegacy: false } },
                { instance: "codex", name: "Codex", provider: "codex", isAvailable: true, models: [{ slug: "gpt-6.2-sol", name: "Sol", isDefault: true, isLegacy: false }], defaultModel: { slug: "gpt-6.2-sol", name: "Sol", isDefault: true, isLegacy: false } },
              ],
              agentOf: (inst: string) => (inst === "codex" ? ("codex" as const) : ("claude-code" as const)),
              read: async () => readNow(),
              goOn: async (cmd) => {
                dispatched.push({ command: cmd.command, message: cmd.message, text: cmd.text, continues: cmd.continues });
                return { refused: null };
              },
              resumeQueue: async () => ({ refused: null }),
            }),
            isLimited: () => true,
            isCurrent: () => true,
            through: () => Math.floor(clockMs / 1000),
            blockers: () => () => (isBlocked ? BLOCKED : OPEN),
            room: () => (_ws, _th, provider) => (provider === "codex" ? { pool: { id: "codex/7d", limit: { provider: "codex", account: "codex-1", window: "7d", length: WEEK }, kind: "weekly", slices: new Map(), types: new Map(), reserve: 5, reserveLeft: 5, forecast: null, beganAt: null, resetsAt: null } as never, left: 10, decision: OPEN } : null),
            markNeedRun: (num, runId, beganAt) => faultWrite(() => store.markNeedRun(num, runId, beganAt)),
            recordNeedAnswer: (num, runId, beganAt, ansAt, ans) => faultWrite(() => store.recordNeedAnswer(num, runId, beganAt, ansAt, ans)),
            askHoldAfter: 5000,
            log: { good: () => undefined, bad: () => undefined, plain: () => undefined },
            now: () => Math.floor(clockMs / 1000),
          });

        /** Round 5 invariant checked after every step and every restart: owed rows wake or show held without needing a stored wait; asked rows are running or become owed within one round. */
        const assertQuestionRowInvariant = async (label: string): Promise<void> => {
          for (const q of turnStore.questions()) {
            if (q.state === "asked") {
              const askRunning = runs.some((r) => r.id === q.run && r.hasBegun && !r.isOver);
              if (!askRunning) {
                turns.heard("box", [seenNow()]);
                await turns.renew();
                const after = turnStore.question(q.workspace, q.thread);
                assert.ok(after?.state === "owed" || (archived && after?.state === "gone"), `${label}: asked row whose run is over must become owed within one round (got ${after?.state})`);
              }
            } else if (q.state === "owed") {
              if (archived) {
                turns.heard("box", [seenNow()]);
                assert.equal(turnStore.question(q.workspace, q.thread)?.state, "gone", `${label}: archived owed row must become gone`);
                continue;
              }
              const heldBack = isCarryOnHeldBack(q, runs);
              const inProgress = runs.some((r) => r.hasBegun && !r.isOver);
              if (heldBack || inProgress) continue;
              if (isBlocked) {
                assert.ok(
                  turns.held().some(({ after }) => after.workspace === q.workspace && after.thread === q.thread),
                  `${label}: blocked owed row must appear in turns.held() (wait=${turnStore.wait(q.workspace, q.thread)?.state ?? "null"})`,
                );
                assert.ok(
                  turns.going().held.some((h) => h.workspace === q.workspace && h.thread === q.thread),
                  `${label}: blocked owed row must appear in turns.going().held (for loans)`,
                );
              } else {
                await turns.renew();
                await until(() => dispatched.some((d) => d.command === `broam:asked:${q.number}`), 1000);
              }
            }
          }
        };

        let turns = makeTurns();
        const crashAndRestart = async () => {
          // Simulate a crash: any in-flight worker writes are randomly either lost (rejected) or committed just before death.
          while (pendingWorkerWrites.length > 0) {
            const item = pendingWorkerWrites.shift()!;
            if (rand() < 0.5) item.drop();
            else item.flush();
          }
          await turns.stop();
          turnStore.close();
          turnStore = new TurnStore(sub);
          turns = makeTurns();
          turns.heard("box", [seenNow()], true);
          await assertQuestionRowInvariant(`seed ${seed} post-restart`);
        };

        // Independent oracle for this thread's question lifecycle:
        type OracleState =
          | { phase: "none" }
          | { phase: "pending"; number: number; heldRun: string; message: string }
          | { phase: "asked"; number: number; heldRun: string; run: string; began: number }
          | { phase: "owed"; number: number; heldRun: string; run: string; began: number };
        let oracle: OracleState = { phase: "none" };
        let currentHeldRun: string | null = null;

        const addRefusedRun = async (msg: string, createdBy: "user" | "system", askedAt: number) => {
          clockMs += 100;
          const id = `r-${++runSeq}`;
          const activeRun: FakeRun = {
            id, message: msg, createdBy, askedAt, began: clockMs, endedAt: null, hasBegun: true, isOver: false,
            limit: null, reply: null, instance: "claudeAgent", model: "claude-opus-5-6", conversation: "conv-1",
            scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true, isFailed: false, isStopped: false,
          };
          runs.push(activeRun);
          turns.heard("box", [seenNow()]);
          const ans = await turns.begin("box", { "coding-agent": "claude-code", conversation: "conv-1", thread: "t1", "waits-for": 1000 });
          if (oracle.phase === "pending" && msg === oracle.message && !archived) {
            assert.equal(ans.action, "begin");
            assert.match((ans.action === "begin" ? ans.note : undefined) ?? "", /requests/u, `seed ${seed}: pending question must get ask note`);
            oracle = { phase: "asked", number: oracle.number, heldRun: oracle.heldRun, run: id, began: activeRun.began };
            await assertQuestionRowInvariant(`seed ${seed} asked-running`);
            // End the ask run (either refused or plain), optionally crashing before heard() sees it so invariant proves asked -> owed within one round!
            clockMs += 50;
            activeRun.isOver = true;
            activeRun.endedAt = clockMs;
            activeRun.limit = rand() < 0.5 ? LIMIT : null;
            activeRun.isFailed = activeRun.limit !== null;
            activeRun.reply = "2-3 requests: work";
            if (rand() < 0.5) await crashAndRestart();
            else await assertQuestionRowInvariant(`seed ${seed} asked-ended`);
            oracle = { phase: "owed", number: oracle.number, heldRun: oracle.heldRun, run: id, began: activeRun.began };
          } else {
            // Check Rule B1: newer person message ends owed even when refused; carry-on ends owed when its hook asks!
            if (oracle.phase === "owed" && (askedNumberOf(msg) === oracle.number || (!msg.startsWith("broam:") && createdBy === "user" && askedAt > oracle.began))) {
              oracle = { phase: "none" };
            }
            if (oracle.phase === "pending" && oracle.heldRun !== id) {
              oracle = { phase: "none" };
            }
            clockMs += 50;
            activeRun.isOver = true;
            activeRun.endedAt = clockMs;
            activeRun.limit = isBlocked ? LIMIT : null;
            activeRun.isFailed = isBlocked;
            turns.heard("box", [seenNow()]);
            if (isBlocked) currentHeldRun = id;
          }
          return id;
        };

        // Start with one refused run so thread is held.
        await addRefusedRun("m-init", "user", clockMs);

        for (let step = 0; step < 12; step++) {
          // Randomly flush some delayed worker writes or crash/restart between writes.
          if (pendingWorkerWrites.length > 0 && rand() < 0.4) {
            pendingWorkerWrites.shift()!.flush();
          }
          if (rand() < 0.25) {
            await crashAndRestart();
          }

          const press = store.latestNeed("box", "t1");
          const row = turnStore.question("box", "t1");
          const removals = store.removals();
          const cur = oracle as OracleState;

          // Oracle check 1: canPressQuestion matches oracle.phase === "none".
          assert.equal(canPressQuestion(press, row, removals), cur.phase === "none", `seed ${seed} step ${step}: canPressQuestion mismatch (oracle=${cur.phase})`);
          // Oracle check 2: mayGrantHeldRun accepts oracle.heldRun while asked/owed/pending, regardless of worker history!
          if (cur.phase === "asked" || cur.phase === "owed") {
            assert.equal(mayGrantHeldRun(press, row, null, false, cur.heldRun, removals), true, `seed ${seed} step ${step}: grant for heldRun must count while ${cur.phase}`);
          }
          // Oracle check 3: questionViewOf phase matches oracle.
          const qv = questionViewOf({ press, row, removals, weekly: [], workOf: () => ({ workspace: "box", thread: "t1", purpose: { "work-type": null } }) });
          const expectedPhase: "none" | "asking" | "owed" = cur.phase === "pending" || cur.phase === "asked" ? "asking" : cur.phase === "owed" ? "owed" : "none";
          assert.equal(qv.phase, expectedPhase, `seed ${seed} step ${step}: questionViewOf phase mismatch`);

          const roll = rand();
          if (cur.phase === "none" && !archived && currentHeldRun !== null && roll < 0.45) {
            // Press need.ask.
            const cid = randomUUID();
            const msgId = idsOfNeed(cid, currentHeldRun).message;
            const goneUpTo = row?.state === "gone" ? row.number : 0;
            const added = store.addNeed({ changeId: cid, workspace: "box", thread: "t1", heldRun: currentHeldRun, messageId: msgId, provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: Math.floor(clockMs / 1000), by }, goneUpTo);
            assert.ok(added !== null);
            oracle = { phase: "pending", number: added.number, heldRun: currentHeldRun, message: msgId };
          } else if (cur.phase === "pending" && !archived && roll < 0.7) {
            // Execute the pending ask turn.
            await addRefusedRun(cur.message, "user", clockMs);
          } else if (cur.phase === "owed" && !archived && roll < 0.25) {
            // Round 6 scenario in random fault-injecting play: a queued turn fails on provider startup behind a passed wait while messages remain queued, then a move is accepted using `held.hold.run` and MUST dispatch within one round (also across restart)!
            clockMs += 100;
            const failedId = `fail-start-${++runSeq}`;
            runs.push({
              id: failedId, message: `q-fail-${step}`, createdBy: "user", askedAt: cur.began - 200, began: clockMs, endedAt: clockMs + 10,
              hasBegun: true, isOver: true, limit: null, reply: null, instance: "claudeAgent", model: "claude-opus-5-6",
              conversation: "conv-1", scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: false, isFailed: true, isStopped: false,
            });
            const behindId = `q-behind-${++runSeq}`;
            runs.push({
              id: behindId, message: `q-behind-${step}`, createdBy: "user", askedAt: cur.began - 100, began: clockMs, endedAt: null,
              hasBegun: false, isOver: false, limit: null, reply: null, instance: "claudeAgent", model: "claude-opus-5-6",
              conversation: "conv-1", scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true, isFailed: false, isStopped: false,
            });
            const existingWait = turnStore.wait("box", "t1");
            if (existingWait !== null) turnStore.moveWait(existingWait, { ...existingWait, run: failedId, state: "passed" });
            turns.heard("box", [seenNow()]);
            const heldNow = turns.held().find(({ seen: s }) => s.id === "t1");
            assert.ok(heldNow !== undefined, `seed ${seed} step ${step}: owed thread after failed queued turn must be held`);
            assert.equal(heldNow.hold.run, failedId);
            const moveCid = randomUUID();
            const addedMove = store.addMove({
              workspace: "box", thread: "t1", kind: "person", changeId: moveCid, heldRun: heldNow.hold.run,
              from: { provider: "claude", account: "claude-1", window: "7d", periodStart: null, until: null },
              to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
              at: Math.floor(clockMs / 1000), text: "Moved to Codex", by,
            });
            assert.ok(addedMove !== null, `seed ${seed} step ${step}: move press for held.hold.run must succeed`);
            if (rand() < 0.5) await crashAndRestart();
            const beforeMoveDisp = dispatched.length;
            await turns.renew();
            await until(() => dispatched.slice(beforeMoveDisp).some((d) => d.command === `broam:asked:${cur.number}`), 1000);
            const carryMsg = `broam:asked:${cur.number}:message`;
            await addRefusedRun(carryMsg, "system", clockMs + 20);
            // Clear remaining queued dummy so later steps stay clean.
            runs.find((r) => r.id === behindId)!.isStopped = true;
            runs.find((r) => r.id === behindId)!.isOver = true;
          } else if (cur.phase === "owed" && !archived && roll < 0.4) {
            // Simulate sent wait dropped while owed remains (Round 5 scenario): drop stored wait and test both blocked (held/loans) and unblocked (sent within one round)!
            const existingWait = turnStore.wait("box", "t1");
            if (existingWait !== null) turnStore.moveWait(existingWait, null);
            assert.equal(turnStore.wait("box", "t1"), null);
            await assertQuestionRowInvariant(`seed ${seed} step ${step} dropped-wait-blocked`);
            if (rand() < 0.5) await crashAndRestart();
            // Open budget -> owed row with NO stored wait must dispatch broam:asked:<n> within one round!
            isBlocked = false;
            await assertQuestionRowInvariant(`seed ${seed} step ${step} dropped-wait-open`);
            const carryMsg = `broam:asked:${cur.number}:message`;
            await addRefusedRun(carryMsg, "system", clockMs + 10);
            isBlocked = true;
          } else if (cur.phase === "owed" && !archived && roll < 0.5) {
            // Pre-existing queued message (askedAt <= oracle.began) arrives and is refused -> MUST NOT end `owed`!
            await addRefusedRun(`q-old-${step}`, "user", cur.began - 500);
            assert.equal(turnStore.question("box", "t1")?.state, "owed", `seed ${seed}: pre-existing queued refusal must keep owed`);
          } else if (cur.phase === "owed" && !archived && roll < 0.65) {
            // Newer person message queued (holds back carry-on) and then taken out of the queue -> owed stays and wakes when open!
            const qId = `q-hold-${step}`;
            const qRun: FakeRun = {
              id: qId, message: `user-queued-${step}`, createdBy: "user", askedAt: clockMs + 5, began: clockMs + 5, endedAt: null,
              hasBegun: false, isOver: false, limit: null, reply: null, instance: "claudeAgent", model: "claude-opus-5-6",
              conversation: "conv-1", scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true, isFailed: false, isStopped: false,
            };
            runs.push(qRun);
            turns.heard("box", [seenNow()]);
            await assertQuestionRowInvariant(`seed ${seed} step ${step} held-back`);
            // Cancel the queued replacement -> no longer held back.
            qRun.isStopped = true;
            qRun.isOver = true;
            turns.heard("box", [seenNow()]);
          } else if (cur.phase === "owed" && !archived && roll < 0.8) {
            // Brand-new person message (askedAt > oracle.began) arrives while blocked -> REFUSED and MUST end `owed`!
            await addRefusedRun(`user-new-${step}`, "user", clockMs + 10);
            assert.equal(turnStore.question("box", "t1")?.state, "gone", `seed ${seed}: newer refused person message must end owed`);
          } else if (cur.phase === "owed" && !archived && roll < 0.92) {
            // Carry-on arrives (`broam:asked:<number>:message`) while blocked -> gets NO #isOwn admission (refused!) AND ends `owed`!
            const carryMsg = `broam:asked:${cur.number}:message`;
            await addRefusedRun(carryMsg, "user", clockMs + 10);
            assert.equal(turnStore.question("box", "t1")?.state, "gone", `seed ${seed}: carry-on hook ends owed`);
            assert.equal(turnStore.decided("box", runs.at(-1)!.id)?.decision, "refused", `seed ${seed}: broam:asked carry-on gets NO #isOwn admission`);
          } else if (!archived) {
            // Archive then unarchive -> ends pending/asked/owed synchronously!
            archived = true;
            turns.heard("box", [seenNow()]);
            oracle = { phase: "none" };
            if (rand() < 0.5) await crashAndRestart();
            archived = false;
            turns.heard("box", [seenNow()]);
          }
          await assertQuestionRowInvariant(`seed ${seed} step ${step}`);
        }

        // Flush any remaining delayed worker writes cleanly before closing.
        while (pendingWorkerWrites.length > 0) pendingWorkerWrites.shift()!.flush();
        await turns.stop();
        turnStore.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("across 25 seeds: round 3 random play covers restart with queued message during question, budget open/close during answer, queued vs removed person message, and interval-boundary reserve spans", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { TurnStore } = await import("../src/store/turn-store.ts");
    const { Store } = await import("../src/store/store.ts");
    const { Turns } = await import("../src/turns/turns.ts");
    const { idsOfNeed, needsIn } = await import("../src/turns/need.ts");
    const { isCarryOnHeldBack, isQuestionSatisfied, mayGrantHeldRun } = await import("../src/turns/question.ts");
    const { MONDAY } = await import("./told.ts");

    const dir = mkdtempSync(join(tmpdir(), "broam-rnd-r3-"));
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    const BLOCKED = { reasons: [{ kind: "budget" as const, text: "Storefront has used its 10%", pool: "claude/7d" }], reopens: { at: "2027-03-06T00:00:00Z", about: false }, budget: "storefront", loans: {}, overrides: [] };
    const OPEN = { reasons: [], reopens: null, budget: "storefront", loans: {}, overrides: [] };

    try {
      for (let seed = 1; seed <= 25; seed++) {
        const rand = mulberry32(seed * 2654435761 + 19);
        const sub = join(dir, `seed-${seed}`);
        const store = new Store(sub);
        store.join({ workspace: "box", name: "box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, MONDAY);
        let turnStore = new TurnStore(sub);
        let isBlocked = true;
        const standing = new Set<string>();
        let holdCalls = 0;

        const baseNow = Date.now();
        const askRunId = `ask-${seed}`;
        const cid = randomUUID();
        const press = store.addNeed({ changeId: cid, workspace: "box", thread: "t1", heldRun: "h0", messageId: idsOfNeed(cid, "h0").message, provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: MONDAY, by })!;
        const fakeAskRun = {
          id: askRunId, hasBegun: true, isOver: false, askedAt: baseNow, began: baseNow, endedAt: null as number | null,
          limit: null, isFailed: false, isStopped: false, instance: "claudeAgent", model: "claude-opus-5-6", conversation: `conv-${seed}`,
          message: press.messageId, createdBy: "user" as const, scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true,
        };
        let hasQueuedMessage = false;
        const queuedRuns: (typeof fakeAskRun)[] = [];

        const makeTurns = () =>
          new Turns({
            store: turnStore,
            known: {
              thread: () => undefined,
              threadOf: () => null,
              workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
              latestNeed: (ws, th) => (ws === "box" && th === "t1" ? store.latestNeed(ws, th) : null),
              needs: () => store.needs(),
              removals: () => store.removals(),
              childCount: () => 0,
              workTypes: () => [],
            },
            meet: () => undefined,
            xolotl: {
              hold: async (list) => {
                holdCalls++;
                standing.clear();
                for (const one of list) standing.add(one.session);
                return new Map(list.map(({ id }) => [id, "held" as const]));
              },
            },
            server: () => ({
              isConnected: true,
              agentOf: () => "claude-code",
              instances: [{ instance: "claudeAgent", name: "Claude", provider: "claude", isAvailable: true, models: [], defaultModel: null }],
              read: async () => ({
                thread: { workspace: "box", id: "t1", project: "shop", title: "t1", parent: null, group: null, latestRun: null, latestRunAt: null },
                model: { instance: "claudeAgent", model: "claude-opus-5-6" },
                present: fakeAskRun.isOver ? null : fakeAskRun,
                last: fakeAskRun.isOver ? fakeAskRun : null,
                runs: [fakeAskRun, ...queuedRuns],
                conversations: [{ id: `conv-${seed}`, isOwn: true }],
                run: (id) => [fakeAskRun, ...queuedRuns].find((r) => r.id === id) ?? null,
                limited: [],
                isQueueHeld: queuedRuns.some((r) => !r.hasBegun && !r.isStopped),
                isGone: false,
              }),
              goOn: async () => ({ refused: null }),
              resumeQueue: async () => ({ refused: null }),
            }),
            isLimited: () => true,
            isCurrent: () => true,
            through: () => 0,
            blockers: () => () => (isBlocked ? BLOCKED : OPEN),
            askHoldAfter: 25,
            log: { good: () => undefined, bad: () => undefined, plain: () => undefined },
            now: () => MONDAY,
          });

        let turns = makeTurns();
        // 1. Admit the ask run.
        await turns.begin("box", { "coding-agent": "claude-code", conversation: `conv-${seed}`, thread: "t1", "waits-for": 1000 });
        assert.equal(turnStore.question("box", "t1")?.state, "asked");

        // 2. Randomly queue a message during the answer and restart Broam (simulating ThreadSeen.latest === null while active === askRunId).
        if (rand() < 0.7) {
          hasQueuedMessage = true;
          queuedRuns.push({
            ...fakeAskRun,
            id: `q-new-${seed}`,
            message: `user-queued-${seed}`,
            askedAt: baseNow + 10,
            began: baseNow + 10,
            hasBegun: false,
            isOver: false,
            isStopped: false,
          });
        }
        if (rand() < 0.7) {
          await turns.stop();
          turnStore.close();
          standing.clear();
          turnStore = new TurnStore(sub);
          turns = makeTurns();
          turns.heard("box", [{ workspace: "box", id: "t1", project: "shop", title: "t1", parent: null, group: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, active: askRunId, latest: hasQueuedMessage ? null : fakeAskRun, isQueueWaiting: hasQueuedMessage, isGone: false }], true);
        }

        // Wait for the single bound timer to stand the hold even after restart with a queued message.
        await until(() => standing.size === 1, 2000);
        // 3. Open and re-close budget while still answering -> hold must drop and then re-stand from the same timer!
        if (rand() < 0.7) {
          isBlocked = false;
          turns.review();
          await until(() => standing.size === 0, 2000);
          isBlocked = true;
          turns.review();
          await until(() => standing.size === 1, 2000);
        }
        assert.ok(holdCalls >= 1);

        // 4. End the ask run -> transitions to `owed`. Verify a queued newer person message holds back dispatch without writing `gone`, and taking it out at any point (also after `#checkOwed` and restart) keeps `owed` intact!
        fakeAskRun.isOver = true;
        fakeAskRun.endedAt = baseNow + 100;
        turns.heard("box", [{ workspace: "box", id: "t1", project: "shop", title: "t1", parent: null, group: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, active: null, latest: fakeAskRun, isQueueWaiting: hasQueuedMessage, isGone: false }]);
        const owedRow = turnStore.question("box", "t1")!;
        assert.equal(owedRow.state, "owed");
        if (hasQueuedMessage) {
          assert.equal(isQuestionSatisfied(owedRow, [fakeAskRun, ...queuedRuns]), false, `seed ${seed}: queued newer person message must NOT end debt permanently`);
          assert.equal(isCarryOnHeldBack(owedRow, [fakeAskRun, ...queuedRuns]), true, `seed ${seed}: queued newer person message must hold back carry-on dispatch`);
          // Simulate older pre-existing work running while the newer message is still queued -> `#checkOwed` must NOT write `gone`!
          const olderWork = { ...fakeAskRun, id: `old-q-${seed}`, message: `older-user-${seed}`, askedAt: baseNow - 500, began: baseNow + 150, hasBegun: true, isOver: false, isStopped: false };
          queuedRuns.unshift(olderWork);
          turns.heard("box", [{ workspace: "box", id: "t1", project: "shop", title: "t1", parent: null, group: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, active: olderWork.id, latest: olderWork, isQueueWaiting: true, isGone: false }]);
          await sleep(25);
          assert.equal(turnStore.question("box", "t1")?.state, "owed", `seed ${seed}: #checkOwed must NOT write gone while replacement is only queued`);
          // Randomly take the newer queued message out (either before or after restart) -> carry-on becomes due again!
          queuedRuns[1]!.isStopped = true;
          queuedRuns[1]!.isOver = true;
          if (rand() < 0.5) {
            await turns.stop();
            turnStore.close();
            turnStore = new TurnStore(sub);
            turns = makeTurns();
          }
          const afterTakeOut = turnStore.question("box", "t1")!;
          assert.equal(afterTakeOut.state, "owed", `seed ${seed}: owed must survive taking replacement out and restart`);
          assert.equal(isQuestionSatisfied(afterTakeOut, [fakeAskRun, ...queuedRuns]), false, `seed ${seed}: taken-out queued person message must preserve owed`);
          assert.equal(isCarryOnHeldBack(afterTakeOut, [fakeAskRun, ...queuedRuns]), false, `seed ${seed}: taken-out queued person message must release carry-on`);
        }
        // Check undispatched pending-press grant guard: null wait must NEVER match!
        assert.equal(mayGrantHeldRun(press, null, null, false, "h0", []), false, `seed ${seed}: null wait must not match undispatched press`);
        assert.equal(mayGrantHeldRun(press, null, "h0", false, "h0", []), true, `seed ${seed}: matching sent wait must allow grant`);

        // 5. Interval-boundary reserve accounting checked against an independent exact-overlap oracle!
        const boundarySec = MONDAY + INTERVAL;
        const askStartMs = boundarySec * 1000 - Math.floor(rand() * 20_000) - 500;
        const crosses = rand() < 0.5;
        const askEndMs = crosses ? boundarySec * 1000 + Math.floor(rand() * 15_000) + 500 : boundarySec * 1000 - 1 - Math.floor(rand() * 100);
        const answeredSec = boundarySec + 1 + Math.floor(rand() * 5);
        const ordStartMs = boundarySec * 1000 + Math.floor(rand() * 2000);
        const ordEndMs = ordStartMs + 2000 + Math.floor(rand() * 10_000);
        const spanRuns = [
          { workspace: "box", thread: "t1", run: askRunId, provider: "claude" as const, kind: "asked" as const, needNumber: press.number, needAdmittedAt: Math.floor(askStartMs / 1000), beganAt: Math.floor(askStartMs / 1000), endedAt: answeredSec, beganMs: askStartMs, endedMs: askEndMs },
          { workspace: "box", thread: "t1", run: `ord-${seed}`, provider: "claude" as const, kind: "ordinary" as const, needNumber: null, needAdmittedAt: null, beganAt: Math.floor(ordStartMs / 1000), endedAt: Math.floor(ordEndMs / 1000), beganMs: ordStartMs, endedMs: ordEndMs },
        ];
        const nextCharge = { interval: boundarySec, workspace: "box", client: "c", session: "t1", model: "claude-opus-5-6", work: 20, percent: 2.0, requests: 3 };
        const paidNext = needsIn([nextCharge], "claude", boundarySec, () => ({ workspace: "box", thread: "t1" }), () => "shop", [], spanRuns);
        const fromMs = boundarySec * 1000;
        const toMs = (boundarySec + INTERVAL) * 1000;
        const expectedAskMs = Math.max(0, Math.min(askEndMs, toMs) - Math.max(askStartMs, fromMs));
        const expectedOrdMs = Math.max(0, Math.min(ordEndMs, toMs) - Math.max(ordStartMs, fromMs));
        if (expectedAskMs === 0) {
          assert.deepEqual(paidNext, [], `seed ${seed}: ended-before-boundary ask span must pay 0 in next interval`);
        } else {
          assert.equal(paidNext.length, 1);
          const expectedPct = 2.0 * (expectedAskMs / (expectedAskMs + expectedOrdMs));
          assert.ok(Math.abs(paidNext[0]!.percent - expectedPct) < 1e-6, `seed ${seed}: expected ${expectedPct}, got ${paidNext[0]!.percent}`);
        }

        await turns.stop();
        turnStore.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
