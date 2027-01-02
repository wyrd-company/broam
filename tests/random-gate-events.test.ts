import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import type { Budgets } from "../src/budgets/budgets.ts";
import { inOrder, UNASSIGNED, withShare } from "../src/budgets/division.ts";
import { gateOf } from "../src/decisions/decisions.ts";
import { asTimePasses, Standings, type GoingClaim } from "../src/decisions/standing.ts";
import { GateEvents } from "../src/events/gates.ts";
import { isKnownEvent } from "../src/interface/v0-2/gate-events.ts";
import type { AdmittedStart, BudgetId, GateList, GateState, PoolId, StartAnswer, TurnAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { History, type Labels } from "../src/labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { assertGateEvent } from "./definition-v0-2.ts";
import { Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { CLAUDE, divided, done, limit, poolOf } from "./standing.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const SEQUENCES = Number(process.env["SEQUENCES"] ?? 8);
const CODEX = limit("codex", "7d");
const CLAUDE_POOL = "claude/7d";
const CODEX_POOL = "codex/7d";
const SILENT_LOG = { good: () => undefined, bad: () => undefined, plain: () => undefined };

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Independent consumer oracle: starts with every gate open (the default before any event), replays `nats.stream` from
 * sequence 1, checks every message's schema/headers/dedup/ID-immutability, and verifies the consumer ends at the exact
 * true state of every `(budget, pool)`.
 */
function assertConsumerMatchesTruth(
  nats: NatsStandIn,
  truth: ReadonlyMap<string, GateState>,
  context: string,
): void {
  const seenMsgIds = new Set<string>();
  const payloadByMsgId = new Map<string, string>();
  for (const attempt of nats.attempts) {
    const prev = payloadByMsgId.get(attempt.msgId);
    const body = JSON.stringify(attempt.event);
    if (prev !== undefined) {
      assert.equal(body, prev, `retry of ${attempt.msgId} must send identical payload (${context})`);
    } else {
      payloadByMsgId.set(attempt.msgId, body);
    }
  }
  const consumer = new Map<string, GateState>();
  for (const msg of nats.stream) {
    assert.equal(msg.stream, "BROAM");
    assert.equal(msg.subject, msg.event.type);
    assert.equal(msg.msgId, msg.event.id);
    assert.equal(seenMsgIds.has(msg.msgId), false, `duplicate Nats-Msg-Id ${msg.msgId} on stream (${context})`);
    seenMsgIds.add(msg.msgId);
    assert.equal(isKnownEvent(msg.event), true);
    assertGateEvent(msg.event);
    assert.doesNotMatch(msg.body, /SECRET|Ana Lee|issuer|subject/iu);
    if (msg.event.type === "broam.gate.removed") {
      consumer.delete(`${msg.event.budget}\n${msg.event.pool}`);
    } else if ("gate" in msg.event) {
      consumer.set(`${msg.event.gate.budget}\n${msg.event.gate.pool}`, msg.event.gate.state);
    }
  }
  for (const [key, expected] of truth) {
    const actual = consumer.get(key) ?? "open";
    assert.equal(actual, expected, `consumer state mismatch for ${key} (${context})`);
  }
  for (const key of consumer.keys()) {
    assert.ok(truth.has(key), `consumer still holds removed gate ${key} (${context})`);
  }
}

async function playCoreSequence(seed: number): Promise<void> {
  const rand = mulberry32(seed * 2654435761 + 17);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const dir = mkdtempSync(join(tmpdir(), `broam-rand-gates-${seed}-`));
  const nats = new NatsStandIn();

  let now: Seconds = MONDAY + 3 * DAY;
  let claudeReset: Seconds = MONDAY + WEEK;
  let codexReset: Seconds = MONDAY + WEEK;
  let shares: Record<string, number> = { a: 40, b: 30 };
  let hasB = true;
  let hasCodex = true;
  let reserve = 10;
  let claudeBy = { a: 15, b: 10, none: 5 };
  let claudeOutside = 0;
  let codexBy = { a: 10, b: 10, none: 5 };
  let codexOutside = 0;
  let claims: GoingClaim[] = [];
  const makeDivision = (keeps: ReadonlySet<string>) => {
    const raw = hasB ? shares : { a: shares["a"]! };
    const next = done(withShare(divided(raw), { kind: "reserve" }, null, reserve));
    return { ...next, keeps };
  };
  let division = makeDivision(new Set(["a", "b", UNASSIGNED]));

  const buildPools = () => {
    const mk = (lim: typeof CLAUDE, by: Record<string, number>, outside: number, resetsAt: Seconds) => {
      const sum = Object.values(by).reduce((t, v) => t + v, 0);
      const total = Math.min(100, sum + outside);
      const resetsIn = Math.max(HOUR, resetsAt - now);
      const p = poolOf(lim, { by, used: total, resetsIn });
      // Align present period times to current `now` and `resetsAt`.
      return {
        ...p,
        state: {
          ...p.state!,
          readAt: now,
          present: {
            ...p.state!.present!,
            start: resetsAt - WEEK,
            resetsAt,
            from: resetsAt - WEEK,
            to: now,
          },
        },
      };
    };
    return [
      mk(CLAUDE, claudeBy, claudeOutside, claudeReset),
      ...(hasCodex ? [mk(CODEX, codexBy, codexOutside, codexReset)] : []),
    ];
  };

  let store = new Store(dir);
  let turnStore = new TurnStore(dir);
  const makeStandings = (): Standings => new Standings({
    pools: { get latest() { return { at: now, through: now, pools: buildPools(), models: [], accountsLeftOut: [], unread: [] }; } },
    budgets: { now: () => ({ division, covers: new Map() }), limitedSince: () => 0 } as unknown as Budgets,
    labels: { history: () => new History(["a", "b"].map((owner) => ({ kind: "said", workspace: "box", thread: owner, part: "owner", value: owner, at: 0 }))) } as unknown as Labels,
    store,
    whoseOf: () => ({ session }) => ({ workspace: "box", thread: session }),
    going: () => ({ held: [], claims }),
    corrections: [],
    clock: () => now,
  });
  let standings = makeStandings();
  const currentStands = () => asTimePasses({ ...standings.now, claims }, now);
  let events = new GateEvents({ store: turnStore, sink: nats, standing: currentStands, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://rand", retryMs: 5 });

  const restart = async (): Promise<void> => {
    await events.stop();
    turnStore.close();
    store.close();
    store = new Store(dir);
    turnStore = new TurnStore(dir);
    standings = makeStandings();
    events = new GateEvents({ store: turnStore, sink: nats, standing: currentStands, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://rand", retryMs: 5 });
    events.start();
  };

  const expectedGates = new Map<string, GateState>();
  const syncTruth = (): Map<string, GateState> => {
    const stands = currentStands();
    const budgets = new Set(inOrder(stands.division));
    for (const key of [...expectedGates.keys()]) {
      const [budget] = key.split("\n") as [BudgetId, PoolId];
      if (!budgets.has(budget)) expectedGates.delete(key);
    }
    for (const pool of [...stands.pools.values()].filter(({ kind }) => kind === "weekly").map(({ id }) => id)) {
      for (const budget of budgets) {
        expectedGates.set(`${budget}\n${pool}`, gateOf(stands, budget, pool).state);
      }
    }
    return expectedGates;
  };

  try {
    standings.refresh();
    events.start();
    await until(() => nats.readyCount >= 1);

    // Track whether each state (including removed) was visited across the play so we prove real coverage.
    const seenStates = new Set<GateState | "removed">();

    for (let step = 0; step < 80; step++) {
      now += 60;
      const roll = rand();

      if (roll < 0.22) {
        // Drive usage & outside to open, narrow (inside or past hysteresis band), or close gates.
        const mode = pick(["open", "narrow-band", "narrow-high", "close-a", "close-b", "reserve-full"] as const);
        const onClaude = rand() < 0.65;
        const setPool = (by: { a: number; b: number; none: number }, out: number): void => {
          if (onClaude) {
            claudeBy = by;
            claudeOutside = out;
          } else {
            codexBy = by;
            codexOutside = out;
          }
        };
        if (mode === "open") setPool({ a: 10, b: 10, none: 5 }, 0);
        else if (mode === "narrow-band") setPool({ a: 30, b: 18, none: 5 }, 5.5);
        else if (mode === "narrow-high") setPool({ a: 30, b: 18, none: 5 }, 10);
        else if (mode === "close-a") setPool({ a: shares["a"]! + 1, b: 12, none: 5 }, 0);
        else if (mode === "close-b") setPool({ a: 12, b: shares["b"]! + 1, none: 5 }, 0);
        else setPool({ a: 25, b: 25, none: 10 }, 40 - reserve);
        standings.refresh();
        events.sync();
      } else if (roll < 0.34) {
        // Remove budget b or undo its removal (including while Codex pool is absent!).
        if (rand() < 0.35) hasCodex = !hasCodex;
        else {
          hasB = !hasB;
          if (!hasB) seenStates.add("removed");
          division = makeDivision(division.keeps);
        }
        standings.refresh();
        events.sync();
      } else if (roll < 0.46) {
        // Toggle lending / add or remove a loan claim between refreshes.
        const lends = rand() < 0.5;
        division = makeDivision(lends ? new Set([UNASSIGNED]) : new Set(["a", "b", UNASSIGNED]));
        if (lends && claims.length === 0) {
          claims = [{ workspace: "box", thread: `t-${step}`, run: `r-${step}`, after: null, at: now, endedAt: null, budget: "a", parts: { [CLAUDE_POOL]: 1.5 }, isRunning: true }];
        } else {
          claims = [];
        }
        standings.refresh();
        events.sync();
      } else if (roll < 0.56) {
        // Change shares or reserve.
        const shareA = pick([20, 30, 40, 45]);
        const shareB = pick([20, 30]);
        reserve = pick([5, 10, 15]);
        shares = { a: shareA, b: shareB };
        division = makeDivision(division.keeps);
        standings.refresh();
        events.sync();
      } else if (roll < 0.68) {
        // NATS goes away or comes back.
        nats.isSilent = !nats.isSilent;
      } else if (roll < 0.79) {
        // Lost acknowledgements toggle (including injecting a mid-publish state flip!).
        nats.loseAck = rand() < 0.6 ? 1 : false;
        if (rand() < 0.4) {
          nats.onPublish = () => {
            nats.onPublish = null;
            claudeBy = { a: shares["a"]! + 1, b: 10, none: 5 };
            claudeOutside = 0;
            standings.refresh();
            events.sync();
          };
        }
      } else if (roll < 0.89) {
        // Weekly reset without a pass (asTimePasses opens gates immediately!), then new week begins.
        now = claudeReset + 5;
        events.sync();
        // Start next week cleanly, and go on once a day of it was measured, because no gate narrows before that.
        claudeReset = now + WEEK;
        codexReset = now + WEEK;
        now += DAY;
        claudeBy = { a: 5, b: 5, none: 2 };
        claudeOutside = 0;
        codexBy = { a: 5, b: 5, none: 2 };
        codexOutside = 0;
        claims = [];
        standings.refresh();
        events.sync();
      } else {
        // Restart Broam right in the middle of silence, lost acks, or narrowed hysteresis!
        await restart();
      }

      // Bounded storage invariant: at most 1 row per (budget × pool), NEVER piles up!
      assert.ok(turnStore.gateStates().length <= 6, `gate_state rows must stay bounded (got ${turnStore.gateStates().length})`);
      for (const state of syncTruth().values()) seenStates.add(state);

      // Periodically verify convergence when NATS is healthy.
      if (step % 15 === 14) {
        nats.isSilent = false;
        nats.loseAck = false;
        nats.onPublish = null;
        await until(() => turnStore.pendingGateStates().length === 0, 5000);
        assertConsumerMatchesTruth(nats, syncTruth(), `seed ${seed} step ${step}`);
      }
    }

    // Final convergence check after a final restart with NATS healthy.
    nats.isSilent = false;
    nats.loseAck = false;
    nats.onPublish = null;
    await restart();
    await until(() => turnStore.pendingGateStates().length === 0, 5000);
    assertConsumerMatchesTruth(nats, syncTruth(), `seed ${seed} final`);
    assert.ok(seenStates.has("open") && seenStates.has("closed") && seenStates.has("narrowed") && seenStates.has("removed"), `seed ${seed} exercised open/narrowed/closed/removed: ${[...seenStates].join(", ")}`);
  } finally {
    await events.stop();
    turnStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function playLiveSequence(seed: number): Promise<void> {
  const rand = mulberry32(seed * 1597334677 + 31);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const nats = new NatsStandIn();
  const srv = await Serving.start(false, (one) => {
    one.events = nats;
    one.eventRetryMs = 10;
  });
  let reqSeq = 0;
  let activeAuto: { readonly kind: "start" | "outage-sched"; readonly id: string | null; readonly thread: string; readonly run: string; readonly message: string } | null = null;
  let removedBillingChangeId: string | null = null;
  let resetsAt = MONDAY + WEEK;

  try {
    // Initialize week 1 at half-week with learned workPerPercent = 10 and before = 0.
    const half = MONDAY + 3.5 * DAY;
    srv.clock.now = MONDAY + DAY;
    srv.xolotl.availableFrom = MONDAY + DAY;
    srv.xolotl.reads.push({ at: MONDAY + DAY - MINUTE, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
    await srv.broam.look();

    await srv.thread("t-sf-seed", { project: "sf-proj", conversations: [] });
    await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "project", workspace: srv.box.id, project: "sf-proj" }] } });
    await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
    await srv.change("lending.save", { budget: "storefront", lends: false });
    await srv.change("lending.save", { budget: "billing", lends: false });
    await srv.change("lending.save", { budget: "unassigned", lends: false });
    for (const [id, owner] of [["t-sf", "storefront"], ["t-bill", "billing"], ["t-un", null]] as const) {
      await srv.thread(id, { conversations: [{ driver: "claudeAgent", id }] });
      if (owner !== null) await srv.automation("PUT", "/v1/threads/{thread}/label", { owner }, { thread: id });
    }
    const from = half - 4 * INTERVAL;
    for (let i = 0; i < 4; i++) {
      const start = from + i * INTERVAL;
      for (const [thread, pct] of [["t-sf", 30], ["t-bill", 18], ["t-un", 5]] as const) {
        srv.xolotl.log.push({ at: start + 10, client: "agents/build-box", provider: "claude", session: sessionDigest("claude-code", thread), model: "claude-opus-5-6", price: (pct / 4) * 10 });
      }
      srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used: Math.round((53 * (i + 1)) / 4 * 10) / 10, resetsAt, length: WEEK }] });
    }
    srv.clock.now = half;
    await srv.broam.look();
    await until(async () => (await srv.broam.look(), (await srv.overview()).workspaces[0]!["without-thread"].length === 0));

    let sfShare = 40;
    let currentUsed = 53;

    for (let step = 0; step < 30; step++) {
      const roll = rand();
      if (roll < 0.2) {
        // Flip between narrowed (reading jump with outside use), closed (share drop), and open!
        const action = pick(["narrow", "close", "open"] as const);
        if (action === "narrow") {
          if (sfShare < 40) {
            sfShare = 40;
            await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: sfShare }] });
          }
          srv.clock.now += INTERVAL;
          currentUsed = Math.max(currentUsed, 68);
          srv.xolotl.reads.push({ at: srv.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: currentUsed, resetsAt, length: WEEK }] });
          await srv.broam.look();
        } else if (action === "close") {
          sfShare = 30;
          await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: sfShare }] });
        } else {
          sfShare = 45;
          await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: sfShare }] });
        }
      } else if (roll < 0.42) {
        // Test narrowed single-place invariant against live Service, with intervening person turns between admission and begin!
        const gates = await srv.automation<GateList>("GET", "/v1/gates");
        const sfState = gates.gates.find((g) => g.budget === "storefront" && g.pool === CLAUDE_POOL)!.state;
        if (sfState === "narrowed" && activeAuto === null) {
          const [r1, r2] = await Promise.all([
            srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": `live-${seed}-${++reqSeq}`, owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }] }),
            srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": `live-${seed}-${++reqSeq}`, owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }] }),
          ]);
          const admitted = [r1, r2].filter((x): x is AdmittedStart => x.status === "admitted");
          assert.equal(admitted.length, 1, `at most one start admitted on narrowed gate (seed ${seed} step ${step})`);
          const winner = admitted[0]!;
          // Interleave a person's turn on the winner's thread between admission and begin (must pass freely and not steal the place!).
          const pRunId = `p-between-${seed}-${reqSeq}`;
          const personBetween = { id: pRunId, status: "running" as const, askedAt: srv.clock.now, startedAt: srv.clock.now, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: `c-${winner["thread-id"]}`, message: `m-${pRunId}`, createdBy: "user" as const };
          srv.box.setThread({
            id: winner["thread-id"],
            project: "sf-proj",
            title: "SECRET-LIVE-TITLE",
            model: { instance: "claudeAgent", model: "claude-opus-5-6" },
            ranAt: srv.clock.now,
            conversations: [{ driver: "claudeAgent", id: `c-${winner["thread-id"]}` }],
            runs: [personBetween],
          });
          const pHook = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: `c-${winner["thread-id"]}`, thread: winner["thread-id"], model: "claude-opus-5-6", "waits-for": 1500 });
          assert.equal(pHook.action, "begin");
          const pDone = { ...personBetween, status: "completed" as const, endedAt: srv.clock.now + 1 };

          // Now begin the admitted start's own run carrying winner["message-id"].
          const runId = `run-${seed}-${reqSeq}`;
          srv.box.setThread({
            ...srv.box.threads.get(winner["thread-id"])!,
            runs: [pDone, { id: runId, status: "running", askedAt: srv.clock.now + 2, startedAt: srv.clock.now + 2, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: `c-${winner["thread-id"]}`, message: winner["message-id"] }],
          });
          const hook = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: `c-${winner["thread-id"]}`, thread: winner["thread-id"], model: "claude-opus-5-6", "waits-for": 1500 });
          assert.equal(hook.action, "begin");
          activeAuto = { kind: "start", id: winner.start, thread: winner["thread-id"], run: runId, message: winner["message-id"] };
          const waiter = [r1, r2].find((x) => x.status === "waiting")!;
          await srv.automation("DELETE", "/v1/starts/{start}", undefined, { start: waiter.start }, 204);
        } else if (activeAuto !== null) {
          // End the active automated run (either start or outage scheduled task)!
          const t = srv.box.threads.get(activeAuto.thread)!;
          srv.box.setThread({
            ...t,
            runs: t.runs!.map((r) => (r.id === activeAuto!.run ? { ...r, status: "completed" as const, endedAt: srv.clock.now + 1 } : r)),
          });
          activeAuto = null;
        }
      } else if (roll < 0.56) {
        // Hook arrives BEFORE T3 Code shows its run (`present === null`) on a storefront thread -> must pass narrowed gate like a person's!
        const earlyId = `t-early-${seed}-${++reqSeq}`;
        const prevRun = { id: `r-prev-${reqSeq}`, status: "completed" as const, askedAt: srv.clock.now - 30, startedAt: srv.clock.now - 30, endedAt: srv.clock.now - 10, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: `c-${earlyId}`, message: `m-prev-${reqSeq}`, createdBy: "agent" as const };
        srv.box.setThread({
          id: earlyId,
          project: "sf-proj",
          title: "early-hook",
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          ranAt: srv.clock.now - 10,
          conversations: [{ driver: "claudeAgent", id: `c-${earlyId}` }],
          runs: [prevRun],
        });
        const earlyHook = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: `c-${earlyId}`, thread: earlyId, model: "claude-opus-5-6", "waits-for": 1500 });
        assert.equal(earlyHook.action, "begin");
        const gates = await srv.automation<GateList>("GET", "/v1/gates");
        const sfState = gates.gates.find((g) => g.budget === "storefront" && g.pool === CLAUDE_POOL)!.state;
        if (sfState === "narrowed") {
          assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", `c-${earlyId}`)), false, "early hook with unknown run never narrowed");
        }
      } else if (roll < 0.7) {
        // Remove Billing budget or undo its removal (exercises broam.gate.removed + re-announcement under live Service!).
        if (removedBillingChangeId === null) {
          const cid = `rem-bill-${seed}-${++reqSeq}`;
          await srv.change("budget.remove", { budget: "billing" }, cid);
          removedBillingChangeId = cid;
        } else {
          const undone = await srv.asked("change.undo", { "change-id": `undo-${seed}-${++reqSeq}`, undo: removedBillingChangeId });
          if (undone.refused !== undefined) {
            // Another change or a >10m clock jump (e.g. weekly reset) closed the undo window; add Billing back directly.
            await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
          }
          removedBillingChangeId = null;
        }
      } else if (roll < 0.8) {
        // Flip NATS silent / lost ack!
        nats.isSilent = rand() < 0.5;
        nats.loseAck = rand() < 0.4 ? 1 : false;
      } else if (roll < 0.92) {
        // Broam outage: halt Broam, start or finish an automated scheduled task while Broam is down, then restart!
        await srv.halt();
        if (activeAuto === null) {
          const outThread = `t-outage-${seed}-${++reqSeq}`;
          const outRun = `r-outage-${seed}-${reqSeq}`;
          srv.box.setThread({
            id: outThread,
            project: "sf-proj",
            title: "outage-sched",
            model: { instance: "claudeAgent", model: "claude-opus-5-6" },
            ranAt: srv.clock.now,
            conversations: [{ driver: "claudeAgent", id: `c-${outThread}` }],
            runs: [{ id: outRun, status: "running", askedAt: srv.clock.now, startedAt: srv.clock.now, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: `c-${outThread}`, message: `m-${outRun}`, scheduledTaskId: "outage-task" }],
          });
          activeAuto = { kind: "outage-sched", id: null, thread: outThread, run: outRun, message: `m-${outRun}` };
        } else {
          const t = srv.box.threads.get(activeAuto.thread)!;
          srv.box.setThread({
            ...t,
            runs: t.runs!.map((r) => (r.id === activeAuto!.run ? { ...r, status: "completed" as const, endedAt: srv.clock.now + 1 } : r)),
          });
          activeAuto = null;
        }
        await srv.restart();
        // If storefront is narrowed and an outage scheduled run is still active, a competing start MUST wait!
        if (activeAuto !== null) {
          const gates = await srv.automation<GateList>("GET", "/v1/gates");
          if (gates.gates.find((g) => g.budget === "storefront" && g.pool === CLAUDE_POOL)!.state === "narrowed") {
            const probe = await srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": `probe-${seed}-${++reqSeq}`, owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }] });
            assert.equal(probe.status, "waiting", `outage scheduled run must hold narrowed place after restart (seed ${seed} step ${step})`);
            await srv.automation("DELETE", "/v1/starts/{start}", undefined, { start: probe.start }, 204);
          }
        }
      } else {
        // Advance past weekly reset without a pass, checkGates, then start fresh readings in new week.
        srv.clock.now = resetsAt + 10;
        srv.broam.checkGates();
        resetsAt = srv.clock.now + WEEK;
        currentUsed = 0;
        if (activeAuto !== null) {
          const t = srv.box.threads.get(activeAuto.thread);
          if (t !== undefined) {
            srv.box.setThread({ ...t, runs: t.runs!.map((r) => (r.id === activeAuto!.run ? { ...r, status: "completed" as const, endedAt: srv.clock.now } : r)) });
          }
          activeAuto = null;
        }
        srv.xolotl.reads.push({ at: srv.clock.now + 10, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
        srv.clock.now += INTERVAL;
        await srv.broam.look();
      }
    }

    // Bring NATS healthy, restart once more, and prove consumer matches GET /v1/gates for EVERY live gate AND has zero removed gates!
    nats.isSilent = false;
    nats.loseAck = false;
    await srv.restart();
    const truth = new Map<string, GateState>();
    const apiGates = await srv.automation<GateList>("GET", "/v1/gates");
    for (const g of apiGates.gates) truth.set(`${g.budget}\n${g.pool}`, g.state);
    await until(() => {
      const state = nats.consumerState();
      return (
        [...truth.entries()].every(([key, expected]) => (state.get(key) ?? "open") === expected) &&
        [...state.keys()].every((key) => truth.has(key))
      );
    }, 5000);
    assertConsumerMatchesTruth(nats, truth, `live seed ${seed} final`);
  } finally {
    await srv.stop();
  }
}

suite("randomized play: narrowed gates and NATS gate events", () => {
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    test(`gates open, narrow, and close with silent NATS, lost acks, resets, and restarts — consumer ends at true state (seed ${seed})`, async () => {
      await playCoreSequence(seed);
    });
  }

  for (let seed = 1; seed <= Math.min(4, SEQUENCES); seed++) {
    test(`live Service with narrowed starts, restarts, resets, silent NATS, and lost acks — consumer ends at GET /v1/gates (live seed ${seed})`, async () => {
      await playLiveSequence(seed);
    });
  }
});
