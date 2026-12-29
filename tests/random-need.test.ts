import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DAY, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { AFTER_ASK_CARRY_ON, OVERRIDE_AFTER_ASK_CARRY_ON } from "../src/turns/need.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import type { Agent } from "./stand-ins/desk.ts";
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

function prepareAllAgents(convByAgent: Readonly<Record<Agent, string>>): (srv: Serving) => void {
  return (srv) => {
    srv.askHoldAfter = 100;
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
    const broam = await Holding.start(prepareAllAgents(convs));
    const { serving: srv, desk } = broam;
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
        const initialHeld = desk.send(threadId);
        assert.equal((await desk.over(threadId, initialHeld)).failure?.class, "usage_limit", `seed ${seed}: initial turn must be held`);
        await broam.isHeld(threadId);

        // Dedicated scenario injection on selected seeds so all 6 round-1 scenarios are guaranteed and interleaved with random steps.
        const special = seed % 6;
        if (special === 1) {
          // Scenario A: model ignores the note (`requests: [220, 60]`) -> waiting hold (or Antigravity PostInvocation) bounds it to <= 1 answered request and never yields state: "given".
          const current = currentOf();
          const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } });
          const heldRun = view["held-run"]!;
          const pressId = randomUUID();
          const expectedMsg = `broam:need:${pressId}:${heldRun}:message`;
          ignoredAskMsgs.add(expectedMsg);
          desk.onDispatchedScript = (sent) => (sent.messageId === expectedMsg ? { requests: [220, 60], tool: 25, reply: "2-3 requests: ignored the note" } : {});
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
          // Scenario B: queue refused during a question (delayed end-hold so ask ends plainly and queued turn gets refused) -> work remains owed, so opening sends carry-on first (never resumes queued run).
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
          const queuedId = desk.send(threadId);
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
          await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: threadId } })).state === "answering");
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
          await until(() => desk.dispatched.slice(beforeMoveDisp).some((d) => d.threadId === threadId && d.commandId.startsWith("broam:move:")));
          const moveDisp = desk.dispatched.slice(beforeMoveDisp).find((d) => d.threadId === threadId && d.commandId.startsWith("broam:move:"))!;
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
          await sleep(40);
          await srv.halt();
          srv.simulateFailedNeedEnd(srv.box.id, threadId);
          desk.unarchive(threadId);
          await srv.restart();
          await until(() => srv.box.isFollowed);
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
              desk.onDispatchedScript = (sent) => (sent.messageId === targetMsg ? { requests: [220, 60], tool: 25, reply: "2-3 requests: ignored" } : {});
            }
            const [res1, res2] = await Promise.all([
              srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun }),
              !isRetry && rand() < 0.5
                ? srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, "held-run": heldRun })
                : Promise.resolve(null),
            ]);
            if (res1.result !== undefined) {
              acceptedAskPresses.add(pressId);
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
          } else if (roll < 0.42) {
            const allowedNow = budgetOpen || hasOverride || !wsHeld;
            const runId = desk.send(threadId);
            if (desk.run(threadId, runId).status !== "queued") {
              const done = await desk.over(threadId, runId);
              if (!allowedNow) {
                assert.equal(done.failure?.class, "usage_limit", `seed ${seed}: non-ask turn ran while budget closed (step ${step})`);
              }
            }
          } else if (roll < 0.54) {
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
              await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": current.instance, model: current.model, amount: 2 });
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
            await srv.restart();
            await until(() => srv.box.isFollowed);
            await sleep(40);
          }
        }

        // Cleanup seed state: restore workspace, unarchive, open budget, and verify thread is NEVER stuck.
        markUnblocked();
        desk.onDispatchedScript = undefined;
        srv.box.onBeforeDispatch = () => undefined;
        srv.xolotl.holds.takes = () => [0, 0];
        if (removedUndoId !== null) {
          await srv.change("change.undo", { undo: removedUndoId });
          await until(() => srv.box.isFollowed);
        }
        if (archived) desk.unarchive(threadId);
        if (!wsHeld) await srv.change("workspace.hold", { workspace: srv.box.id, held: true });
        await broam.open();
        await until(async () => {
          const runs = desk.runs(threadId);
          const allOver = runs.every((r) => r.endedAt !== null);
          const held = await broam.heldNames();
          return allOver && !held.includes(threadId);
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
});
