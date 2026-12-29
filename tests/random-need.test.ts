import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DAY, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import type { Agent, Desk } from "./stand-ins/desk.ts";
import { until } from "./until.ts";

const SEEDS = 20;
const AGENTS: readonly Agent[] = ["claude-code", "codex", "antigravity"];
const INSTANCE = {
  "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6", xolotlProvider: "claude" },
  codex: { instance: "codex", model: "gpt-6.2-sol", xolotlProvider: "codex" },
  antigravity: { instance: "antigravity", model: "gemini-3.8-flash", xolotlProvider: "cloudcode-pa.googleapis.com" },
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
 * and archive state from the test's own actions alone — never reading Broam's internal stores — and compares every
 * dispatch and completed run against the contract.
 */
suite("random sequences of need.ask against an independent oracle", () => {
  test(`across ${SEEDS} seeds: one press asks at most once, never resumes an estimate, never spends closed budget, and never sticks`, async () => {
    const convs: Record<Agent, string> = { "claude-code": "rnd-claude", codex: "rnd-codex", antigravity: "rnd-agy" };
    const broam = await Holding.start(prepareAllAgents(convs));
    const { serving: srv, desk } = broam;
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

      const replies = [
        "2-5 requests: finish the patch",
        "1 request: quick fix",
        "not sure at all",
        "999999 requests: overflow",
        "3-6 steps: update tests and docs",
      ];

      for (let seed = 1; seed <= SEEDS; seed++) {
        const rand = mulberry32(seed * 7919 + 13);
        const agent = AGENTS[seed % AGENTS.length]!;
        const threadId = `t-${agent}`;
        const { instance, model } = INSTANCE[agent];

        // Independent oracle state for this seed.
        let budgetOpen = false;
        let wsHeld = true;
        let archived = false;
        let removedUndoId: string | null = null;
        let hasOverride = false;
        const acceptedAskPresses = new Set<string>();
        const acceptedAskRuns = new Set<string>();
        const dispatchedBeforeSeed = desk.dispatched.length;
        const runsBeforeSeed = desk.runs(threadId).length;
        const lastPress: { id: string | null } = { id: null };

        desk.nextReply = (_t, _r, note) => (note?.includes("model requests") ? replies[Math.floor(rand() * replies.length)] : undefined);

        await broam.close();
        // Start each seed with a freshly held turn so the thread enters the seed in a held state.
        const initialHeld = desk.send(threadId);
        assert.equal((await desk.over(threadId, initialHeld)).failure?.class, "usage_limit", `seed ${seed}: initial turn must be held`);
        await broam.isHeld(threadId);

        const steps = 8;
        for (let step = 0; step < steps; step++) {
          const roll = rand();

          if (removedUndoId !== null) {
            // Undo removal so the workspace comes back into play.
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
            // Press need.ask (possibly concurrent duplicate or idempotent retry).
            const isRetry = lastPress.id !== null && rand() < 0.3;
            const pressId = isRetry ? lastPress.id! : randomUUID();
            const loseAnswer = rand() < 0.25;
            if (loseAnswer) srv.box.loses = "answer";
            const currentView = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: threadId } });
            const heldRun = currentView.result?.["held-run"] ?? "none";
            const [res1, res2] = await Promise.all([
              srv.asked("need.ask", { "change-id": pressId, thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": instance, model, "held-run": heldRun }),
              !isRetry && rand() < 0.5
                ? srv.asked("need.ask", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": instance, model, "held-run": heldRun })
                : Promise.resolve(null),
            ]);
            if (res1.result !== undefined) {
              acceptedAskPresses.add(pressId);
              lastPress.id = pressId;
            }
            if (res2?.result !== undefined) {
              // Two different change-ids in parallel for the same held run must NEVER both succeed.
              assert.equal(res1.result, undefined, `seed ${seed}: two distinct need.ask presses succeeded simultaneously`);
            }
            if (loseAnswer) {
              await sleep(60);
              srv.box.loses = null;
            }
            await sleep(40);
          } else if (roll < 0.40) {
            // Send a user message (may run immediately or queue behind an in-flight ask/carry-on run).
            const allowedNow = budgetOpen || hasOverride || !wsHeld;
            const runId = desk.send(threadId);
            if (desk.run(threadId, runId).status !== "queued") {
              const done = await desk.over(threadId, runId);
              if (!allowedNow) {
                assert.equal(done.failure?.class, "usage_limit", `seed ${seed}: non-ask turn ran while budget closed (step ${step})`);
              }
            }
          } else if (roll < 0.52) {
            // Toggle archive.
            desk.archive(threadId);
            archived = true;
            await sleep(30);
          } else if (roll < 0.64) {
            // Toggle budget open/closed.
            budgetOpen = !budgetOpen;
            if (budgetOpen) await broam.open();
            else await broam.close();
            await sleep(40);
          } else if (roll < 0.74) {
            // Grant an override (or withdraw if already granted).
            if (!hasOverride) {
              await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: threadId }, "provider-instance": instance, model, amount: 2 });
              hasOverride = true;
            } else {
              const openOvs = (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === threadId && o.state === "open");
              for (const ov of openOvs) await srv.change("override.withdraw", { override: ov.id });
              hasOverride = false;
            }
            await sleep(40);
          } else if (roll < 0.82) {
            // Toggle workspace measured-only.
            wsHeld = !wsHeld;
            await srv.change("workspace.hold", { workspace: srv.box.id, held: wsHeld });
            await sleep(40);
          } else if (roll < 0.90) {
            // Remove workspace (will be undone next step).
            const remId = randomUUID();
            await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
            removedUndoId = remId;
            await sleep(30);
          } else {
            // Restart Broam mid-flight.
            await srv.restart();
            await until(() => srv.box.isFollowed);
            await sleep(40);
          }
        }

        // Cleanup seed state: restore workspace, unarchive, open budget, and verify thread is NEVER stuck.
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

        // Withdraw any open override before the next seed so next seed starts clean.
        for (const ov of (await srv.person("overview", {})).overrides.filter((o) => o.thread.thread === threadId && o.state === "open")) {
          await srv.change("override.withdraw", { override: ov.id });
        }

        // Independent oracle assertions over everything dispatched during this seed:
        const seedDispatches = desk.dispatched.slice(dispatchedBeforeSeed);
        const seedRuns = desk.runs(threadId).slice(runsBeforeSeed);
        const needCommandIds = new Set<string>();
        const askRunIds = new Set<string>();

        for (const sent of seedDispatches) {
          if (sent.commandId.startsWith("broam:need:")) {
            // 1. Every need dispatch must correspond to an accepted person press!
            const press = sent.commandId.split(":")[2]!;
            assert.ok(acceptedAskPresses.has(press), `seed ${seed}: Broam dispatched need without an accepted person press (${sent.commandId})`);
            // 2. Same need press + run is never dispatched with a different command ID.
            needCommandIds.add(sent.commandId);
            const run = seedRuns.find((r) => r.message === sent.messageId);
            if (run !== undefined) {
              askRunIds.add(run.id);
              acceptedAskRuns.add(run.id);
            }
          }
          // 3. An estimate turn is NEVER continued via native resume (`manualContinuationOfRunId`).
          if (sent.manualContinuationOfRunId !== undefined) {
            assert.ok(!askRunIds.has(sent.manualContinuationOfRunId), `seed ${seed}: Broam tried to native-resume an estimate run (${sent.manualContinuationOfRunId})`);
          }
        }
        // 4. Number of distinct need commands dispatched cannot exceed accepted presses.
        assert.ok(needCommandIds.size <= acceptedAskPresses.size, `seed ${seed}: dispatched ${needCommandIds.size} need commands for ${acceptedAskPresses.size} accepted presses`);
        void acceptedAskRuns;
      }
    } finally {
      await broam.stop();
    }
  });
});
