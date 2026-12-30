import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Budgets } from "../src/budgets/budgets.ts";
import { Counting } from "../src/budgets/counting.ts";
import type { AdmittedDelegation, AdmittedStart, ErrorAnswer, StartAnswer, StartId, StartRequest } from "../src/interface/http-api.generated.ts";
import { Labels } from "../src/labels/labels.ts";
import { Pools } from "../src/pools/pools.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { AFTER_ASK_CARRY_ON, OVERRIDE_AFTER_ASK_CARRY_ON } from "../src/turns/need.ts";
import { isPersonMessage } from "../src/turns/origin.ts";
import { purposesOf } from "../src/workspaces/whose.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import type { Agent, Desk } from "./stand-ins/desk.ts";
import { latestExecuted } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

/** How many sequences are played in each suite. `SEQUENCES=20 node --test tests/random-starts.test.ts` plays more. */
const SEQUENCES = Number(process.env["SEQUENCES"] ?? 4);
const FIRST = Number(process.env["SEED"] ?? 1);

const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const POOL_OF: Record<Agent, string> = { "claude-code": "claude/7d", codex: "codex/7d", antigravity: "antigravity/gemini-weekly" };
const MODEL_OF: Record<Agent, { readonly "provider-instance": string; readonly model: string }> = {
  "claude-code": { "provider-instance": "claudeAgent", model: "claude-opus-5-6" },
  codex: { "provider-instance": "codex", model: "gpt-6.2-sol" },
  antigravity: { "provider-instance": "antigravity", model: "gemini-3.8-flash" },
};
const AGENT_BY_INSTANCE: Readonly<Record<string, Agent>> = { claudeAgent: "claude-code", codex: "codex", antigravity: "antigravity" };
const POOL_BY_INSTANCE: Readonly<Record<string, string>> = { claudeAgent: "claude/7d", codex: "codex/7d", antigravity: "antigravity/gemini-weekly" };

const delegatedThreadId = (requestId: string): string => {
  const commandId = `command:mcp:ns-rand:delegate-task:${encodeURIComponent(requestId)}`;
  return `thread:delegated-task:${encodeURIComponent(commandId)}`;
};

type Random = () => number;
function randomOf(seed: number): Random {
  let state = seed * 2_654_435_761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const askStart = (srv: Serving, body: StartRequest): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("POST", "/v1/starts", body);

const readStart = (srv: Serving, id: StartId): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("GET", "/v1/starts/{start}", undefined, { start: id });

const deleteStart = (srv: Serving, id: StartId): Promise<void> =>
  srv.automation<void>("DELETE", "/v1/starts/{start}", undefined, { start: id }, 204);

suite("random play of starts with loans, reservations, people's turns, restarts, lost answers, and removals", () => {
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    test(`manual-clock room, lending, and reservation oracle (sequence ${seed})`, () => playManual(seed, randomOf(seed * 31 + 7)));
  }
  if (18 < FIRST || 18 >= FIRST + SEQUENCES) {
    test("manual-clock regression for replayed start with a prior run (sequence 18)", () => playManual(18, randomOf(18 * 31 + 7)));
  }
});

suite("random live play of starts with people's turns, held threads, overrides, moves, restarts, lost answers, and removals", { concurrency: 4 }, () => {
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    const skew = Math.round((randomOf(seed * 97 + 53)() * 2 - 1) * 30_000);
    test(
      `live holding, delegation, moves, and settlement oracle (sequence ${seed})`,
      Holding.with((broam, desk) => playLive(seed, randomOf(seed * 97 + 13), broam, desk), (serving) => serving.xolotl.holds.restart(skew)),
    );
  }
});

suite("combined random live play of starts, questions, moves, grants, queues, restarts, and lost answers", { concurrency: 4 }, () => {
  const hit = { starts: 0, delegated: 0, questions: 0, carriedOn: 0, moves: 0, grants: 0, t3cStartOnOwed: 0, secondStartBeforeCarryOn: 0, cancelledPrepRestart: 0, lateHistoryRecount: 0, looksBeforeHook: 0, looksAfterHook: 0, slowBoundaryReads: 0 };
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    const skew = Math.round((randomOf(seed * 131 + 53)() * 2 - 1) * 30_000);
    test(
      `combined starts + need.ask + moves + grants + queues oracle (sequence ${seed})`,
      Holding.with((broam, desk) => playCombined(seed, randomOf(seed * 131 + 19), broam, desk, hit), (srv) => {
        prepareCombined(srv);
        srv.xolotl.holds.restart(skew);
      }),
    );
  }
  after(() => {
    if (SEQUENCES >= 4) {
      assert.ok(hit.starts > 0, `expected starts in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.delegated > 0, `expected delegated starts in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.questions > 0, `expected accepted need.ask questions in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.carriedOn > 0, `expected owed carry-ons in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.moves > 0, `expected accepted moves in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.grants > 0, `expected accepted grants in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.t3cStartOnOwed > 0, `expected t3c default start on owed thread in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.secondStartBeforeCarryOn > 0, `expected second start between question and carry-on in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.cancelledPrepRestart > 0, `expected cancelled preparation across restart in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.lateHistoryRecount > 0, `expected late-history interval recount check in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.looksBeforeHook > 0, `expected thread inspections before hooks in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.looksAfterHook > 0, `expected thread inspections after hooks in combined play (got ${JSON.stringify(hit)})`);
      assert.ok(hit.slowBoundaryReads > 0, `expected multi-second reads across interval boundaries in combined play (got ${JSON.stringify(hit)})`);
    }
  });
});

interface ManualStart {
  readonly requestId: string;
  readonly id: StartId;
  readonly owner: "alpha" | "beta" | "gamma";
  readonly models: StartRequest["models"];
  readonly reusedThread: string | null;
  admitted: AdmittedStart | null;
  admittedAt: Seconds | null;
  withdrawn: boolean;
  begunAt: Seconds | null;
  endedAt: Seconds | null;
  /** True when this start was replayed after 5-week cleanup and T3 Code still holds its earlier completed run. */
  hadPriorRun?: boolean;
  runId: string | null;
  conv: string | null;
  runCount: number;
  lastAskedAt: Seconds;
  /** Pool reserved when admitted (0.5% expected usage). */
  reservedPool: "claude/7d" | "codex/7d" | null;
}

async function playManual(seed: number, random: Random): Promise<void> {
  const one = <Value>(...items: readonly Value[]): Value => items[Math.floor(random() * items.length)]!;
  const netRng = randomOf(seed * 31 + 53);
  const xolotlSkew = Math.round((netRng() * 2 - 1) * 30_000);
  const startAt = MONDAY + 5 * DAY + 12 * HOUR;
  let resetsAt = MONDAY + WEEK;
  const srv = await Serving.start(false, (s) => {
    s.clock.now = startAt;
    s.xolotl.availableFrom = startAt;
    s.xolotl.holds.restart(xolotlSkew);
    for (const provider of ["claude", "codex"] as const) {
      s.xolotl.reads.push({ at: startAt - 60, provider, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
    }
  });
  let settledMode = false;
  srv.xolotl.holds.takes = () => (settledMode ? [0, 0] : [Math.floor(netRng() * 40), Math.floor(netRng() * 80)]);
  try {
    await srv.broam.look();
    await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
    await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 30, covers: [] } });
    await srv.change("budget.add", { budget: { name: "Gamma", product: null, share: 10, covers: [] } });
    await srv.change("lending.save", { budget: "unassigned", lends: false });
    for (const owner of ["alpha", "beta", "gamma"] as const) {
      for (const provider of ["claude", "codex"] as const) {
        const id = `${owner}-seed-${provider}`;
        await srv.thread(id, { conversations: [{ driver: provider === "claude" ? "claudeAgent" : "codex", id }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: id });
      }
    }

    const usedByProvider = { claude: 0, codex: 0 };
    const advanceWithWork = async (intervals: number, work: readonly { readonly provider: "claude" | "codex"; readonly session: string; readonly percent: number }[]): Promise<void> => {
      for (let i = 0; i < intervals; i++) {
        const intervalStart = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
        for (const item of work) {
          const share = item.percent / intervals;
          const agent = item.provider === "claude" ? "claude-code" : "codex";
          srv.xolotl.log.push({
            at: intervalStart + 10,
            client: "agents/build-box",
            provider: item.provider,
            session: sessionDigest(agent, item.session),
            model: item.provider === "claude" ? "claude-opus-5-6" : "gpt-6.2-sol",
            price: share * 10,
          });
          usedByProvider[item.provider] += share;
        }
        for (const provider of ["claude", "codex"] as const) {
          srv.xolotl.reads.push({
            at: intervalStart + INTERVAL - MINUTE,
            provider,
            windows: [{ name: "7d", used: Math.floor(usedByProvider[provider] + 1e-9), resetsAt, length: WEEK }],
          });
        }
        srv.clock.now = intervalStart + INTERVAL;
      }
      await srv.broam.look();
    };

    // Seed 1 full day (288 intervals) ending at MONDAY + 3.5d so lending is active on both providers.
    // Alpha is near its 10% limit on Claude (9.6%) and open on Codex (8.0%); Beta has spare on both; Gamma is near limit on Codex (9.6%).
    await advanceWithWork(DAY / INTERVAL, [
      { provider: "claude", session: "alpha-seed-claude", percent: 9.6 },
      { provider: "claude", session: "beta-seed-claude", percent: 11.0 },
      { provider: "claude", session: "gamma-seed-claude", percent: 8.4 },
      { provider: "codex", session: "alpha-seed-codex", percent: 8.0 },
      { provider: "codex", session: "beta-seed-codex", percent: 11.0 },
      { provider: "codex", session: "gamma-seed-codex", percent: 9.6 },
    ]);
    await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));

    const starts = new Map<string, ManualStart>();
    const activeRuns = new Map<string, { readonly start: ManualStart; readonly provider: "claude" | "codex" }>();
    const reusedThreads = new Map<string, { readonly owner: "alpha" | "beta" | "gamma"; readonly provider: "claude" | "codex"; readonly conv: string }>();
    const neverBegunRuns = new Map<string, string>();
    /** Random server clock skew in seconds (both behind and ahead of Broam's clock). */
    const skewedMs = (at: Seconds): number => (at + one(-25, -12, -5, 5, 12, 25)) * 1000;
    let removedChangeId: string | null = null;
    let seq = 0;
    const wrong: string[] = [];
    const story: string[] = [];

    const readBudgetState = async (owner: "alpha" | "beta" | "gamma", pool: "claude/7d" | "codex/7d"): Promise<{ readonly share: number; readonly used: number; readonly state: string; readonly openNow: number }> => {
      const ov = await srv.person("overview", {});
      const entry = ov.division.budgets.find((b) => b.id === owner)!.pools.find((p) => p.pool === pool)!.own;
      return { share: entry.share, used: entry.used, state: entry.state, openNow: entry.loan?.["open-now"] ?? 0 };
    };

    const liveReservationsFor = (owner: "alpha" | "beta" | "gamma", pool: "claude/7d" | "codex/7d", excludeId?: StartId): number => {
      let sum = 0;
      for (const item of starts.values()) {
        if (item.id === excludeId || item.withdrawn || item.admitted === null || item.reservedPool !== pool || item.owner !== owner) continue;
        if (item.begunAt === null && srv.clock.now >= (item.admittedAt ?? 0) + 10 * MINUTE) continue;
        if (item.endedAt !== null && Math.floor(item.endedAt / INTERVAL) * INTERVAL + INTERVAL <= srv.clock.now) continue;
        sum += 0.5;
      }
      return sum;
    };

    const registerAnswer = (req: StartRequest, owner: "alpha" | "beta" | "gamma", answer: StartAnswer): ManualStart => {
      const existing = starts.get(req["request-id"]);
      if (existing !== undefined) {
        assert.equal(answer.start, existing.id, "idempotency: start ID never changes");
        if (existing.admitted !== null) {
          assert.deepEqual(answer, existing.admitted, "idempotency: admitted start returns exact same answer and IDs");
        } else if (answer.status === "admitted") {
          existing.admitted = answer as AdmittedStart;
          existing.admittedAt = srv.clock.now;
          existing.reservedPool = POOL_BY_INSTANCE[answer.model["provider-instance"]] as "claude/7d" | "codex/7d";
        }
        existing.lastAskedAt = srv.clock.now;
        return existing;
      }
      const created: ManualStart = {
        requestId: req["request-id"],
        id: answer.start,
        owner,
        models: req.models,
        reusedThread: req.thread ?? null,
        admitted: answer.status === "admitted" ? (answer as AdmittedStart) : null,
        admittedAt: answer.status === "admitted" ? srv.clock.now : null,
        withdrawn: false,
        begunAt: null,
        endedAt: null,
        runId: null,
        conv: null,
        runCount: 0,
        lastAskedAt: srv.clock.now,
        reservedPool: answer.status === "admitted" ? (POOL_BY_INSTANCE[answer.model["provider-instance"]] as "claude/7d" | "codex/7d") : null,
      };
      starts.set(req["request-id"], created);
      return created;
    };

    const checkNotClosed = async (owner: "alpha" | "beta" | "gamma", answer: StartAnswer, beforeState: Readonly<Record<"claude/7d" | "codex/7d", { readonly share: number; readonly used: number; readonly state: string; readonly openNow: number }>>, priorReserved: Readonly<Record<"claude/7d" | "codex/7d", number>>): Promise<void> => {
      if (answer.status !== "admitted") return;
      const pool = POOL_BY_INSTANCE[answer.model["provider-instance"]] as "claude/7d" | "codex/7d";
      const snap = beforeState[pool];
      // Oracle: admitted start must have had either share room (after prior reservations) OR positive loan room!
      const shareRoom = snap.share - snap.used - priorReserved[pool];
      if (snap.state === "closed" && shareRoom <= 0.15 && snap.openNow <= 0.05) {
        wrong.push(`start ${answer.start} admitted on closed ${owner}/${pool} (share=${snap.share}, used=${snap.used}, priorRes=${priorReserved[pool]}, openNow=${snap.openNow})`);
      }
    };

    const runManualStep = async (step: number): Promise<void> => {
      const action = one(
        "new-start", "new-start", "reused-thread-start", "slow-read-boundary", "concurrent-pair", "repeat-start", "poll-waiting",
        "withdraw-start", "withdraw-running", "begin-start", "begin-start", "queued-and-cancelled-behind-active",
        "queued-and-cancelled-behind-active", "finish-run", "person-turn",
        "advance-interval", "expire-unbegun", "toggle-lending", "adjust-share", "restart",
        "remove-and-undo",
      );
      story.push(`${step}@${srv.clock.now - startAt}: ${action}`);

      if (removedChangeId !== null && action !== "remove-and-undo") {
        // Undo removal (or rejoin if undo refused) so subsequent steps exercise live workspace again.
        const undone = await srv.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
        if (undone.result === undefined) {
          srv.token = (await srv.join()).token;
          for (const item of starts.values()) item.withdrawn = true;
        }
        removedChangeId = null;
        await until(() => srv.box.isFollowed);
      }

      if (action === "new-start") {
        const owner = one("alpha", "gamma", "beta") as "alpha" | "beta" | "gamma";
        const models = one([MODEL_OF["claude-code"]], [MODEL_OF.codex], [MODEL_OF["claude-code"], MODEL_OF.codex], [MODEL_OF.codex, MODEL_OF["claude-code"]]);
        const beforeState = { "claude/7d": await readBudgetState(owner, "claude/7d"), "codex/7d": await readBudgetState(owner, "codex/7d") };
        const priorRes = { "claude/7d": liveReservationsFor(owner, "claude/7d"), "codex/7d": liveReservationsFor(owner, "codex/7d") };
        const req: StartRequest = { "request-id": `m-${++seq}`, owner, "work-type": "building", ...(random() < 0.3 ? { workflow: `wf-${one("a", "b")}` } : {}), models };
        const ans = await askStart(srv, req);
        registerAnswer(req, owner, ans);
        await checkNotClosed(owner, ans, beforeState, priorRes);
      } else if (action === "reused-thread-start") {
        // Run an earlier turn on a thread with real Xolotl usage in the current interval, then request a start reusing that thread!
        const owner = one("alpha", "gamma") as "alpha" | "gamma";
        const provider = one("claude", "codex") as "claude" | "codex";
        const pool = provider === "claude" ? "claude/7d" : "codex/7d";
        const model = provider === "claude" ? MODEL_OF["claude-code"] : MODEL_OF.codex;
        const threadId = `reused-${owner}-${provider}`;
        const conv = `conv-${threadId}`;
        if (!reusedThreads.has(threadId)) {
          reusedThreads.set(threadId, { owner, provider, conv });
          await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: threadId });
        }
        const runEarlier = `earlier-${++seq}`;
        const intStart = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
        const earlierBegan = srv.clock.now;
        srv.box.setThread({
          id: threadId,
          project: "shop",
          model: { instance: model["provider-instance"], model: model.model },
          runs: [{ id: runEarlier, status: "running", askedAt: skewedMs(earlierBegan), startedAt: skewedMs(earlierBegan), endedAt: null, model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-${runEarlier}` }],
          conversations: [{ driver: model["provider-instance"], id: conv }],
        });
        srv.clock.now = Math.min(intStart + INTERVAL - 30, srv.clock.now + 30);
        const earlierEnded = srv.clock.now;
        srv.box.setThread({
          id: threadId,
          project: "shop",
          model: { instance: model["provider-instance"], model: model.model },
          runs: [{ id: runEarlier, status: "completed", askedAt: skewedMs(earlierBegan), startedAt: skewedMs(earlierBegan), endedAt: skewedMs(earlierEnded), model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-${runEarlier}` }],
          conversations: [{ driver: model["provider-instance"], id: conv }],
        });
        // Log earlier-run work in this interval, then ask for a start reusing this thread.
        srv.xolotl.log.push({
          at: intStart + 15,
          client: "agents/build-box",
          provider,
          session: sessionDigest(provider === "claude" ? "claude-code" : "codex", conv),
          model: model.model,
          price: 1.5,
        });
        usedByProvider[provider] += 0.15;
        const beforeState = { "claude/7d": await readBudgetState(owner, "claude/7d"), "codex/7d": await readBudgetState(owner, "codex/7d") };
        const priorRes = { "claude/7d": liveReservationsFor(owner, "claude/7d"), "codex/7d": liveReservationsFor(owner, "codex/7d") };
        const req: StartRequest = { "request-id": `reuse-${++seq}`, owner, "work-type": "building", thread: threadId, models: [model] };
        const ans = await askStart(srv, req);
        registerAnswer(req, owner, ans);
        await checkNotClosed(owner, ans, beforeState, priorRes);
        void pool;
      } else if (action === "slow-read-boundary") {
        // Delayed #inspectRunSpan read starting 1s before a 5-minute interval boundary and resolving after the boundary with a start's completed run:
        // must date the run's end at the post-answer time (>= boundary), never at the pre-read time (< boundary).
        const owner = one("alpha", "gamma") as "alpha" | "gamma";
        const model = MODEL_OF["claude-code"];
        const tid = `slow-b-${++seq}`;
        const conv = `conv-${tid}`;
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: tid });
        const boundary = Math.ceil((srv.clock.now + 2) / INTERVAL) * INTERVAL;
        srv.clock.now = Math.max(srv.clock.now, boundary - 15);
        const prevBegan = srv.clock.now;
        srv.box.setThread({
          id: tid,
          project: "shop",
          model: { instance: model["provider-instance"], model: model.model },
          runs: [{ id: `prev-${seq}`, status: "running", askedAt: skewedMs(prevBegan), startedAt: skewedMs(prevBegan), endedAt: null, model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-prev-${seq}` }],
          conversations: [{ driver: model["provider-instance"], id: conv }],
        });
        const req: StartRequest = { "request-id": `slow-s-${seq}`, owner, "work-type": "building", thread: tid, models: [model] };
        const ans = await askStart(srv, req);
        const item = registerAnswer(req, owner, ans);
        if (ans.status !== "admitted" || ans.dispatch !== "caller") return;
        let phase: "pre" | "post" = "pre";
        const preGates: PromiseWithResolvers<void>[] = [];
        let finishedReads = 0;
        const prevBefore = srv.box.onBeforeRead;
        const prevAfter = srv.box.onRead;
        srv.box.onBeforeRead = (asked) => {
          if (asked === tid && phase === "pre") {
            const gate = Promise.withResolvers<void>();
            preGates.push(gate);
            return gate.promise;
          }
          return prevBefore(asked);
        };
        srv.box.onRead = (asked) => {
          if (asked === tid) finishedReads++;
          return prevAfter(asked);
        };
        try {
          srv.clock.now = boundary - 1;
          const prevEnd = srv.clock.now;
          srv.box.setThread({
            id: tid,
            project: "shop",
            model: { instance: model["provider-instance"], model: model.model },
            runs: [{ id: `prev-${seq}`, status: "completed", askedAt: skewedMs(prevBegan), startedAt: skewedMs(prevBegan), endedAt: skewedMs(prevEnd), model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-prev-${seq}` }],
            conversations: [{ driver: model["provider-instance"], id: conv }],
          });
          await until(() => preGates.length >= 2, 500).catch(() => undefined);
          phase = "post";
          srv.clock.now = boundary + 1;
          const sBegan = srv.clock.now;
          const sRunId = `run-${item.id}`;
          srv.box.threads.set(tid, {
            id: tid,
            project: "shop",
            model: { instance: model["provider-instance"], model: model.model },
            runs: [
              { id: `prev-${seq}`, status: "completed", askedAt: skewedMs(prevBegan), startedAt: skewedMs(prevBegan), endedAt: skewedMs(prevEnd), model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-prev-${seq}` },
              { id: sRunId, status: "running", askedAt: skewedMs(sBegan), startedAt: skewedMs(sBegan), endedAt: null, model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: ans["message-id"] },
            ],
            conversations: [{ driver: model["provider-instance"], id: conv }],
          });
          await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: tid, model: model.model, "waits-for": 2000 });
          srv.clock.now = boundary + one(4, 8, 12);
          const sEnded = srv.clock.now;
          srv.box.threads.set(tid, {
            id: tid,
            project: "shop",
            model: { instance: model["provider-instance"], model: model.model },
            runs: [
              { id: `prev-${seq}`, status: "completed", askedAt: skewedMs(prevBegan), startedAt: skewedMs(prevBegan), endedAt: skewedMs(prevEnd), model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: `msg-prev-${seq}` },
              { id: sRunId, status: "completed", askedAt: skewedMs(sBegan), startedAt: skewedMs(sBegan), endedAt: skewedMs(sEnded), model: { instance: model["provider-instance"], model: model.model }, conversation: conv, message: ans["message-id"] },
            ],
            conversations: [{ driver: model["provider-instance"], id: conv }],
          });
          const beforeRel = finishedReads;
          for (const gate of [...preGates].reverse()) {
            gate.resolve();
            await sleep(20);
          }
          await until(() => finishedReads >= beforeRel + preGates.length, 500).catch(() => undefined);
          await sleep(25);
          item.begunAt = sBegan;
          item.endedAt = sEnded;
          item.runId = sRunId;
          item.conv = conv;
          item.runCount++;
          // Count interval ending at `boundary` right away and verify the start's runEndedAt stayed >= boundary (not dated to boundary - 1)!
          for (const p of ["claude", "codex"] as const) {
            srv.xolotl.reads.push({ at: boundary - 1, provider: p, windows: [{ name: "7d", used: Math.floor(usedByProvider[p] + 1e-9), resetsAt, length: WEEK }] });
          }
          await srv.broam.look();
          await srv.halt();
          const tsCheck = new TurnStore(srv.dataDir());
          try {
            const row = tsCheck.start(item.id);
            if (row !== null && row.runEndedAt !== null && row.runEndedAt < boundary) {
              wrong.push(`slow boundary read dated ${item.id} runEndedAt=${row.runEndedAt} < boundary=${boundary}`);
            }
            const sp = tsCheck.runSpansOfThread(srv.box.id, tid).find(({ run }) => run === sRunId);
            if (sp !== undefined && sp.endedAt !== null && sp.endedAt < boundary) {
              wrong.push(`slow boundary read dated run_span ${sRunId} endedAt=${sp.endedAt} < boundary=${boundary}`);
            }
          } finally {
            tsCheck.close();
          }
          await srv.restart();
          await until(() => srv.box.isFollowed);
        } finally {
          for (const gate of preGates) gate.resolve();
          srv.box.onBeforeRead = prevBefore;
          srv.box.onRead = prevAfter;
        }
      } else if (action === "concurrent-pair") {
        // Two starts racing at the exact same moment on a tight budget: verify they never double-take a single remaining room!
        const owner = one("alpha", "gamma") as "alpha" | "gamma";
        const pool = owner === "alpha" ? "claude/7d" : "codex/7d";
        const model = pool === "claude/7d" ? MODEL_OF["claude-code"] : MODEL_OF.codex;
        const snap = await readBudgetState(owner, pool);
        const prior = liveReservationsFor(owner, pool);
        const req1: StartRequest = { "request-id": `race-${++seq}`, owner, "work-type": "building", models: [model] };
        const req2: StartRequest = { "request-id": `race-${++seq}`, owner, "work-type": "building", models: [model] };
        const [a1, a2] = await Promise.all([askStart(srv, req1), askStart(srv, req2)]);
        registerAnswer(req1, owner, a1);
        registerAnswer(req2, owner, a2);
        const admittedCount = [a1, a2].filter((x) => x.status === "admitted").length;
        // If share room after prior reservations is strictly < 0.45% and openNow is 0, at most ONE can take the last slice!
        const room = snap.share - snap.used - prior;
        if (snap.openNow === 0 && room > 0 && room < 0.4 && admittedCount > 1) {
          wrong.push(`double room given on ${owner}/${pool}: room=${room.toFixed(2)}, both concurrent starts admitted`);
        }
        if (snap.openNow === 0 && room <= -0.15 && admittedCount > 0) {
          wrong.push(`closed room given on ${owner}/${pool}: room=${room.toFixed(2)}, ${admittedCount} admitted`);
        }
      } else if (action === "repeat-start") {
        const list = [...starts.values()].filter((s) => !s.withdrawn);
        if (list.length === 0) return;
        const chosen = one(...list);
        const ans = await askStart(srv, {
          "request-id": chosen.requestId,
          owner: chosen.owner,
          "work-type": "building",
          ...(chosen.reusedThread === null ? {} : { thread: chosen.reusedThread }),
          models: chosen.models,
        });
        registerAnswer({ "request-id": chosen.requestId, owner: chosen.owner, "work-type": "building", ...(chosen.reusedThread === null ? {} : { thread: chosen.reusedThread }), models: chosen.models }, chosen.owner, ans);
      } else if (action === "poll-waiting") {
        const waiting = [...starts.values()].filter((s) => !s.withdrawn && s.admitted === null);
        if (waiting.length === 0) return;
        const chosen = one(...waiting);
        const ans = await readStart(srv, chosen.id);
        chosen.lastAskedAt = srv.clock.now;
        if (ans.status === "admitted") {
          chosen.admitted = ans as AdmittedStart;
          chosen.admittedAt = srv.clock.now;
          chosen.reservedPool = POOL_BY_INSTANCE[ans.model["provider-instance"]] as "claude/7d" | "codex/7d";
        }
      } else if (action === "withdraw-start") {
        const candidates = [...starts.values()].filter((s) => !s.withdrawn && s.begunAt === null && !s.hadPriorRun);
        if (candidates.length === 0) return;
        const chosen = one(...candidates);
        await deleteStart(srv, chosen.id);
        chosen.withdrawn = true;
        chosen.reservedPool = null;
      } else if (action === "withdraw-running") {
        // Ruling 1 (r5091548388): withdrawing a begun start MUST return 409 start-begun naming its thread and free NOTHING!
        const begun = [...starts.values()].filter((s) => !s.withdrawn && s.begunAt !== null && s.admitted !== null);
        if (begun.length === 0) return;
        const chosen = one(...begun);
        const refused = await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: chosen.id }, 409);
        if (refused.error.code !== "start-begun" || !refused.error.message.includes(chosen.admitted!["thread-id"])) {
          wrong.push(`withdraw of begun start ${chosen.id} returned unexpected 409: ${JSON.stringify(refused)}`);
        }
        const still = await readStart(srv, chosen.id);
        assert.deepEqual(still, chosen.admitted, "begun start stays admitted after refused withdraw");
      } else if (action === "begin-start") {
        // In this play T3 Code keeps its history across the 5-week cleanup, so its command receipt deduplicates the
        // replayed command-id and never starts a second run under that completed run ID (database restores are tracked separately).
        const unbegun = [...starts.values()].filter((s) => !s.withdrawn && s.admitted !== null && s.begunAt === null && !s.hadPriorRun && srv.clock.now < (s.admittedAt ?? 0) + 10 * MINUTE);
        if (unbegun.length === 0) return;
        const chosen = one(...unbegun);
        const adm = chosen.admitted!;
        const agent = AGENT_BY_INSTANCE[adm.model["provider-instance"]]!;
        const provider = agent === "claude-code" ? "claude" : "codex";
        const runId = `run-${chosen.id}`;
        const conv = `conv-${chosen.id}`;
        // Server clock is deliberately skewed by seconds both ways, and half the time delay shell list updates against immediate hook reads!
        const delayShell = random() < 0.5;
        const serverBegan = skewedMs(srv.clock.now);
        const prevRun = chosen.reusedThread !== null ? {
          id: `run-stale-${++seq}`,
          status: "completed" as const,
          askedAt: serverBegan - 20_000,
          startedAt: serverBegan - 20_000,
          endedAt: serverBegan - 5_000,
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          conversation: conv,
          message: `msg-stale-${seq}`,
        } : null;
        if (delayShell) srv.box.listTakes = () => 220;
        if (prevRun !== null) {
          srv.box.setThread({
            id: adm["thread-id"],
            project: "shop",
            model: { instance: adm.model["provider-instance"], model: adm.model.model },
            runs: [prevRun],
            conversations: [{ driver: adm.model["provider-instance"], id: conv }],
          });
        }
        srv.box.setThread({
          id: adm["thread-id"],
          project: "shop",
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          runs: [
            ...(prevRun === null ? [] : [prevRun]),
            { id: runId, status: "running", askedAt: serverBegan, startedAt: serverBegan, endedAt: null, model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: conv, message: adm["message-id"] },
          ],
          conversations: [{ driver: adm.model["provider-instance"], id: conv }],
        });
        const hookAns = await srv.automation<{ readonly action: string }>("POST", "/v1/turns", {
          "coding-agent": agent,
          conversation: conv,
          ...(agent === "claude-code" ? { thread: adm["thread-id"] } : {}),
          model: adm.model.model,
          "waits-for": 2000,
        });
        assert.equal(hookAns.action, "begin");
        if (srv.xolotl.holds.held.includes(sessionDigest(agent, conv))) {
          wrong.push(`admitted start ${chosen.id} held at its own hook while reservation lived (despite skewed server clock)`);
        }
        if (delayShell) {
          await sleep(260);
          srv.box.listTakes = () => 0;
        }
        chosen.begunAt = srv.clock.now;
        chosen.runId = runId;
        chosen.conv = conv;
        chosen.runCount++;
        assert.equal(chosen.runCount, 1, "nothing begun twice");
        activeRuns.set(chosen.id, { start: chosen, provider });
      } else if (action === "queued-and-cancelled-behind-active") {
        // Queue a later run and then cancel it before it starts behind an active run: must never end the active run or create a span!
        const running = [...activeRuns.values()];
        if (running.length === 0) return;
        const { start: chosen } = one(...running);
        const adm = chosen.admitted!;
        const activeRun = {
          id: chosen.runId!,
          status: "running" as const,
          askedAt: skewedMs(chosen.begunAt!),
          startedAt: skewedMs(chosen.begunAt!),
          endedAt: null,
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          conversation: chosen.conv!,
          message: adm["message-id"],
        };
        const qId = `run-q-${++seq}`;
        neverBegunRuns.set(qId, adm["thread-id"]);
        const askedMs = skewedMs(srv.clock.now);
        srv.box.setThread({
          id: adm["thread-id"],
          project: "shop",
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          runs: [
            activeRun,
            { id: qId, status: "queued", askedAt: askedMs, startedAt: null, endedAt: null, model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: null, message: `msg-q-${seq}` },
          ],
          conversations: [{ driver: adm.model["provider-instance"], id: chosen.conv! }],
        });
        await sleep(15);
        srv.box.setThread({
          id: adm["thread-id"],
          project: "shop",
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          runs: [
            activeRun,
            { id: qId, status: "cancelled", askedAt: askedMs, startedAt: null, endedAt: askedMs + 1000, model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: null, message: `msg-q-${seq}` },
          ],
          conversations: [{ driver: adm.model["provider-instance"], id: chosen.conv! }],
        });
        await sleep(15);
        // Active start must still be begun and unwithdrawable.
        const stillRefused = await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: chosen.id }, 409);
        if (stillRefused.error.code !== "start-begun") wrong.push(`active start ${chosen.id} lost begun state after queued/cancelled run behind it`);
      } else if (action === "finish-run") {
        const running = [...activeRuns.values()];
        if (running.length === 0) return;
        const { start: chosen } = one(...running);
        const adm = chosen.admitted!;
        chosen.endedAt = srv.clock.now;
        srv.box.setThread({
          id: adm["thread-id"],
          project: "shop",
          model: { instance: adm.model["provider-instance"], model: adm.model.model },
          runs: [{ id: chosen.runId!, status: "completed", askedAt: skewedMs(chosen.begunAt!), startedAt: skewedMs(chosen.begunAt!), endedAt: skewedMs(chosen.endedAt), model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: chosen.conv!, message: adm["message-id"] }],
          conversations: [{ driver: adm.model["provider-instance"], id: chosen.conv! }],
        });
        activeRuns.delete(chosen.id);
      } else if (action === "person-turn") {
        const owner = one("alpha", "gamma") as "alpha" | "gamma";
        const pool = one("claude/7d", "codex/7d") as "claude/7d" | "codex/7d";
        const snap = await readBudgetState(owner, pool);
        // Half the time reuse a thread that currently holds a start reservation on this owner/pool, to prove openNow never excludes a reservation for a person's turn!
        const reservedOnPool = [...starts.values()].filter((s) => !s.withdrawn && s.admitted !== null && s.owner === owner && s.reservedPool === pool && (s.begunAt === null ? srv.clock.now < (s.admittedAt ?? 0) + 10 * MINUTE : s.endedAt === null));
        const threadId = reservedOnPool.length > 0 && random() < 0.5 ? one(...reservedOnPool).admitted!["thread-id"] : `person-${++seq}`;
        const conv = `conv-person-${++seq}`;
        if (threadId.startsWith("person-")) {
          await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: threadId });
        }
        const serverNow = skewedMs(srv.clock.now);
        srv.box.setThread({
          id: threadId,
          project: "shop",
          model: { instance: pool === "claude/7d" ? "claudeAgent" : "codex", model: pool === "claude/7d" ? "claude-opus-5-6" : "gpt-6.2-sol" },
          runs: [{ id: `run-p-${seq}`, status: "running", askedAt: serverNow, startedAt: serverNow, endedAt: null, model: { instance: pool === "claude/7d" ? "claudeAgent" : "codex", model: pool === "claude/7d" ? "claude-opus-5-6" : "gpt-6.2-sol" }, conversation: conv, message: `msg-p-${seq}` }],
          conversations: [{ driver: pool === "claude/7d" ? "claudeAgent" : "codex", id: conv }],
        });
        const agent = pool === "claude/7d" ? "claude-code" : "codex";
        await srv.automation("POST", "/v1/turns", {
          "coding-agent": agent,
          conversation: conv,
          ...(agent === "claude-code" ? { thread: threadId } : {}),
          model: pool === "claude/7d" ? "claude-opus-5-6" : "gpt-6.2-sol",
          "waits-for": 2000,
        });
        const isHeld = srv.xolotl.holds.held.includes(sessionDigest(agent, conv));
        if (snap.state === "closed" && snap.openNow === 0 && !isHeld) {
          wrong.push(`person turn on closed ${owner}/${pool} (thread=${threadId}) was not held (used=${snap.used}, share=${snap.share})`);
        }
        if (snap.used + 0.15 < snap.share && isHeld && threadId.startsWith("person-")) {
          wrong.push(`person turn within share on ${owner}/${pool} was blocked by start reservations (used=${snap.used}, share=${snap.share})`);
        }
        // End the person run cleanly so no stale running thread sits in T3 Code.
        srv.box.setThread({
          id: threadId,
          project: "shop",
          model: { instance: pool === "claude/7d" ? "claudeAgent" : "codex", model: pool === "claude/7d" ? "claude-opus-5-6" : "gpt-6.2-sol" },
          runs: [{ id: `run-p-${seq}`, status: isHeld ? "failed" : "completed", askedAt: serverNow, startedAt: serverNow, endedAt: serverNow + 1000, model: { instance: pool === "claude/7d" ? "claudeAgent" : "codex", model: pool === "claude/7d" ? "claude-opus-5-6" : "gpt-6.2-sol" }, conversation: conv, message: `msg-p-${seq}`, ...(isHeld ? { failure: { class: "usage_limit", message: "blocked", resetsAt: null } } : {}) }],
          conversations: [{ driver: pool === "claude/7d" ? "claudeAgent" : "codex", id: conv }],
        });
      } else if (action === "advance-interval") {
        const work = [...activeRuns.values()].map(({ start: s, provider }) => ({ provider, session: s.conv!, percent: 0.15 }));
        await advanceWithWork(1, work);
      } else if (action === "expire-unbegun") {
        // Advance 2 intervals (10 min) so unbegun reservations expire while keeping readings fresh.
        const work = [...activeRuns.values()].map(({ start: s, provider }) => ({ provider, session: s.conv!, percent: 0.2 }));
        await advanceWithWork(2, work);
      } else if (action === "toggle-lending") {
        const lends = one(true, false);
        await srv.change("lending.save", { budget: "beta", lends });
      } else if (action === "adjust-share") {
        const owner = one("alpha", "gamma") as "alpha" | "gamma";
        const pool = one("claude/7d", "codex/7d") as "claude/7d" | "codex/7d";
        const share = one(9, 10, 11, 14);
        await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: owner }, pool, share }] });
      } else if (action === "restart") {
        await srv.halt();
        // Verify invariants in TurnStore while halted: no active run ended early, and no queued/cancelled-before-start run created a span!
        const tsCheck = new TurnStore(srv.dataDir());
        try {
          for (const { start: active } of activeRuns.values()) {
            const row = tsCheck.start(active.id);
            if (row !== null && row.runEndedAt !== null) wrong.push(`active start ${active.id} ended early at ${row.runEndedAt}`);
            const span = active.admitted === null || active.runId === null ? null : tsCheck.runSpansOfThread(srv.box.id, active.admitted["thread-id"]).find(({ run }) => run === active.runId) ?? null;
            if (span !== null && span.endedAt !== null) wrong.push(`active run_span ${active.runId} ended early at ${span.endedAt}`);
          }
          for (const [qId, tid] of neverBegunRuns) {
            if (tsCheck.runSpansOfThread(srv.box.id, tid).some(({ run }) => run === qId)) {
              wrong.push(`queued/cancelled-before-start run ${qId} created a run_span`);
            }
          }
        } finally {
          tsCheck.close();
        }
        await srv.restart();
        await until(() => srv.box.isFollowed);
      } else if (action === "remove-and-undo") {
        if (removedChangeId === null) {
          const remId = randomUUID();
          await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
          removedChangeId = remId;
          // Removal ends all waiting starts, active runs, and live reservations in the workspace.
          for (const item of starts.values()) {
            if (item.admitted === null) item.withdrawn = true;
            item.reservedPool = null;
          }
          for (const { start } of activeRuns.values()) start.endedAt ??= srv.clock.now;
          activeRuns.clear();
        } else {
          const undone = await srv.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
          if (undone.result === undefined) {
            srv.token = (await srv.join()).token;
            for (const item of starts.values()) item.withdrawn = true;
          }
          removedChangeId = null;
          await until(() => srv.box.isFollowed);
        }
      }
    };

    // Phase 1: 20 random steps in the initial week.
    for (let step = 0; step < 20; step++) await runManualStep(step);

    // Phase 2: Mid-play 5-week retention cleanup + deterministic replay!
    if (removedChangeId !== null) {
      const undone = await srv.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
      if (undone.result === undefined) {
        srv.token = (await srv.join()).token;
        for (const item of starts.values()) item.withdrawn = true;
      }
      removedChangeId = null;
      await until(() => srv.box.isFollowed);
    }
    for (const { start: chosen } of activeRuns.values()) {
      const adm = chosen.admitted!;
      chosen.endedAt = srv.clock.now;
      srv.box.setThread({
        id: adm["thread-id"],
        project: "shop",
        model: { instance: adm.model["provider-instance"], model: adm.model.model },
        runs: [{ id: chosen.runId!, status: "completed", askedAt: skewedMs(chosen.begunAt!), startedAt: skewedMs(chosen.begunAt!), endedAt: skewedMs(chosen.endedAt), model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: chosen.conv!, message: adm["message-id"] }],
        conversations: [{ driver: adm.model["provider-instance"], id: chosen.conv! }],
      });
    }
    activeRuns.clear();
    const preCleanupSnapshot = [...starts.values()]
      .filter((s) => !s.withdrawn && s.admitted !== null)
      .map((s) => ({
        requestId: s.requestId,
        owner: s.owner,
        models: s.models,
        reusedThread: s.reusedThread,
        id: s.id,
        threadId: s.admitted!["thread-id"],
        commandId: s.admitted!["command-id"],
        messageId: s.admitted!["message-id"],
        hadRun: s.begunAt !== null,
      }));

    // Jump 5 weeks + 1 hour forward into a fresh week so TurnStore.forget and Store.forgetWorkflows purge old starts and workflows!
    const afterCleanupAt = srv.clock.now + 5 * WEEK + HOUR;
    resetsAt = afterCleanupAt + WEEK;
    usedByProvider.claude = 0;
    usedByProvider.codex = 0;
    srv.clock.now = afterCleanupAt;
    srv.xolotl.availableFrom = afterCleanupAt - HOUR;
    for (const provider of ["claude", "codex"] as const) {
      srv.xolotl.reads.push({ at: afterCleanupAt - 60, provider, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
    }
    await srv.broam.look();
    story.push(`cleanup@${srv.clock.now - startAt}: purged=${preCleanupSnapshot.length}`);

    // Verify workflows from before the 5-week jump are gone, and old start rows were forgotten in turns.db.
    if ((await srv.person("overview", {})).workflows.length > 0) {
      wrong.push("workflows from >5 weeks ago survived mid-play cleanup");
    }
    {
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      try {
        for (const snap of preCleanupSnapshot) {
          if (ts.start(snap.id) !== null) wrong.push(`start ${snap.id} was not purged by 5-week cleanup`);
        }
      } finally {
        ts.close();
      }
      await srv.restart();
      await until(() => srv.box.isFollowed);
    }

    // Reset local tracking for the fresh week and replay up to 4 cleaned-up starts: EVERY replay MUST return the EXACT SAME deterministic IDs!
    starts.clear();
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "alpha" }, pool: null, share: 15 },
        { target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: null },
        { target: { kind: "budget", budget: "alpha" }, pool: "codex/7d", share: null },
        { target: { kind: "budget", budget: "gamma" }, pool: null, share: 15 },
        { target: { kind: "budget", budget: "gamma" }, pool: "claude/7d", share: null },
        { target: { kind: "budget", budget: "gamma" }, pool: "codex/7d", share: null },
      ],
    });
    for (const snap of preCleanupSnapshot.slice(0, 4)) {
      const req: StartRequest = {
        "request-id": snap.requestId,
        owner: snap.owner,
        "work-type": "building",
        ...(snap.reusedThread === null ? {} : { thread: snap.reusedThread }),
        models: snap.models,
      };
      const replayed = await askStart(srv, req);
      if (replayed.start !== snap.id) wrong.push(`replay after 5-week cleanup changed start ID: ${replayed.start} !== ${snap.id}`);
      if (replayed.status === "admitted" && replayed.dispatch === "caller") {
        if (replayed["thread-id"] !== snap.threadId || replayed["command-id"] !== snap.commandId || replayed["message-id"] !== snap.messageId) {
          wrong.push(`replay after 5-week cleanup changed T3 Code IDs for ${snap.requestId}`);
        }
      }
      registerAnswer(req, snap.owner, replayed);
      if (snap.hadRun) {
        const item = starts.get(snap.requestId);
        if (item !== undefined) item.hadPriorRun = true;
      }
    }

    // Phase 3: 10 more random steps after the cleanup and replays!
    for (let step = 20; step < 30; step++) await runManualStep(step);

    // Settle: flush any delayed shell updates, restore workspace, finish every active run, open shares wide, advance past expiry, and verify nothing is stuck!
    settledMode = true;
    srv.box.listTakes = () => 0;
    if (removedChangeId !== null) {
      const undone = await srv.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
      if (undone.result === undefined) {
        srv.token = (await srv.join()).token;
        for (const item of starts.values()) item.withdrawn = true;
      }
      await until(() => srv.box.isFollowed);
    }
    for (const { start: chosen } of activeRuns.values()) {
      const adm = chosen.admitted!;
      chosen.endedAt = srv.clock.now;
      srv.box.setThread({
        id: adm["thread-id"],
        project: "shop",
        model: { instance: adm.model["provider-instance"], model: adm.model.model },
        runs: [{ id: chosen.runId!, status: "completed", askedAt: chosen.begunAt! * 1000, startedAt: chosen.begunAt! * 1000, endedAt: chosen.endedAt * 1000, model: { instance: adm.model["provider-instance"], model: adm.model.model }, conversation: chosen.conv!, message: adm["message-id"] }],
        conversations: [{ driver: adm.model["provider-instance"], id: chosen.conv! }],
      });
    }
    activeRuns.clear();
    await advanceWithWork(2, []);
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "alpha" }, pool: null, share: 25 },
        { target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: null },
        { target: { kind: "budget", budget: "alpha" }, pool: "codex/7d", share: null },
        { target: { kind: "budget", budget: "gamma" }, pool: null, share: 25 },
        { target: { kind: "budget", budget: "gamma" }, pool: "claude/7d", share: null },
        { target: { kind: "budget", budget: "gamma" }, pool: "codex/7d", share: null },
        { target: { kind: "budget", budget: "beta" }, pool: null, share: 25 },
        { target: { kind: "budget", budget: "beta" }, pool: "claude/7d", share: null },
        { target: { kind: "budget", budget: "beta" }, pool: "codex/7d", share: null },
      ],
    });
    for (const item of starts.values()) {
      if (item.withdrawn) continue;
      // Re-ask via GET (which also revives any caller whose 10-min window elapsed) -> MUST be admitted now!
      const finalAns = await readStart(srv, item.id);
      if (finalAns.status !== "admitted") {
        wrong.push(`start ${item.id} stuck in status=${finalAns.status} after budgets opened`);
      } else if (item.admitted !== null) {
        assert.deepEqual(finalAns, item.admitted, "admitted start never mutates its IDs");
      }
    }
    assert.deepEqual(wrong, [], `manual oracle violations:\n${wrong.join("\n")}\nStory:\n${story.join("\n")}`);
  } finally {
    await srv.stop();
  }
}

interface LiveStart {
  readonly requestId: string;
  readonly id: StartId;
  readonly owner: "storefront" | "storefront/checkout";
  readonly delegated: boolean;
  readonly reusedThread: string | null;
  readonly models: StartRequest["models"];
  admitted: AdmittedStart | AdmittedDelegation | null;
  withdrawn: boolean;
  launched: boolean;
  threadId: string | null;
}

async function playLive(seed: number, random: Random, broam: Holding, desk: Desk): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...items: readonly Value[]): Value => items[Math.floor(random() * items.length)]!;
  const netRng = randomOf(seed * 97 + 71);
  const takes = (most: number): number => (most <= 0 ? 0 : Math.floor(netRng() * most));
  const baseDelay = 40 + Math.floor(netRng() * 80);
  const baseReply = 80 + Math.floor(netRng() * 140);
  const baseHook = 40 + Math.floor(netRng() * 140);
  let settledMode = false;
  holds.takes = () => (settledMode ? [0, 0] : [takes(holds.delay || baseDelay), takes(holds.answersAfter || baseReply)]);
  desk.hookTransit = () => (settledMode ? 0 : takes(baseHook));

  // Two budgets: Storefront (covers workspace) and its epic Checkout.
  await serving.change("budget.add", { budget: { name: "Checkout", product: "storefront", share: 10, covers: [] } });
  await serving.change("shares.save", {
    changes: [
      { target: { kind: "budget", budget: "storefront" }, pool: null, share: 20 },
      { target: { kind: "budget", budget: "storefront/checkout" }, pool: null, share: 10 },
    ],
  });

  // Person threads + orchestrator thread for delegated starts.
  desk.open("p-claude", "claude-code");
  desk.open("p-codex", "codex");
  desk.open("orch-1", "claude-code");
  const personIds = ["p-claude", "p-codex", "orch-1"];

  const closedAt: Record<"storefront" | "storefront/checkout", Record<Agent, number | null>> = {
    storefront: { "claude-code": null, codex: null, antigravity: null },
    "storefront/checkout": { "claude-code": null, codex: null, antigravity: null },
  };
  let isMeasuredOnly = false;
  let removedChangeId: string | null = null;
  let overrideId: string | null = null;
  let overrideClearedAt = 0;
  let seq = 0;
  const starts = new Map<string, LiveStart>();
  const openedThreads = new Set<string>(personIds);
  const wrong: string[] = [];

  const take = box.onDispatch;
  box.onDispatch = (sent) => {
    if (sent.commandId.startsWith("broam:") && !isMeasuredOnly && removedChangeId === null && overrideId === null && Date.now() - overrideClearedAt > 200) {
      const targetInst = sent.modelSelection?.instanceId ?? desk.model(sent.threadId).instance;
      const targetAgent = AGENT_BY_INSTANCE[targetInst];
      if (targetAgent !== undefined) {
        const bothClosed = closedAt.storefront[targetAgent] !== null && closedAt["storefront/checkout"][targetAgent] !== null;
        const since = bothClosed ? Math.max(closedAt.storefront[targetAgent]!, closedAt["storefront/checkout"][targetAgent]!) : null;
        if (since !== null && Date.now() - since > 250) {
          wrong.push(`Broam dispatched ${sent.commandId} to closed ${targetAgent}`);
        }
      }
    }
    return take(sent);
  };

  const syncClosed = async (agent: Agent): Promise<void> => {
    const ov = await serving.person("overview", {});
    for (const owner of ["storefront", "storefront/checkout"] as const) {
      const ownShare = ov.division.budgets.find((b) => b.id === owner)!.pools.find((p) => p.pool === POOL_OF[agent])!.own.share;
      if (ownShare > 0) closedAt[owner][agent] = null;
      else closedAt[owner][agent] ??= Date.now();
    }
  };

  const setShare = async (owner: "storefront" | "storefront/checkout", agent: Agent, open: boolean): Promise<void> => {
    if (open) closedAt[owner][agent] = null;
    if (owner === "storefront") {
      // Setting storefront's own slice requires keeping checkout <= storefront.
      const ov = await serving.person("overview", {});
      const ck = ov.division.budgets.find((b) => b.id === "storefront/checkout")!.pools.find((p) => p.pool === POOL_OF[agent])!.share;
      await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: POOL_OF[agent], share: open ? ck + 10 : ck }] });
    } else {
      const ov = await serving.person("overview", {});
      const sf = ov.division.budgets.find((b) => b.id === "storefront")!.pools.find((p) => p.pool === POOL_OF[agent])!.share;
      const sfOwn = ov.division.budgets.find((b) => b.id === "storefront")!.pools.find((p) => p.pool === POOL_OF[agent])!.own.share;
      const desired = open ? 10 : 0;
      const sfTarget = desired + (sfOwn > 0 ? 10 : 0);
      // Preserve storefront's own slice when opening or closing its epic (raise parent before child; shrink child before parent).
      const parentChange = { target: { kind: "budget" as const, budget: "storefront" }, pool: POOL_OF[agent], share: sfTarget };
      const childChange = { target: { kind: "budget" as const, budget: "storefront/checkout" }, pool: POOL_OF[agent], share: desired };
      await serving.change("shares.save", { changes: open ? [parentChange, childChange] : [childChange, parentChange] });
      void sf;
    }
    await syncClosed(agent);
  };

  const calm = (): void => {
    [holds.delay, holds.answersAfter, box.loses, serving.xolotl.isSilent] = [0, 0, null, false];
    box.listTakes = () => 0;
    box.readTakes = () => [0, 0];
  };

  const forgottenRefused = new Map<string, string>();
  let rejoinedOnce = false;
  const restoreWorkspace = async (): Promise<void> => {
    if (removedChangeId === null) return;
    const undone = await serving.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
    if (undone.result === undefined) {
      calm();
      await broam.rejoin();
      await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: box.id }] });
      // Rejoin forgets prior starts and waits of the workspace and resets held to true.
      for (const s of starts.values()) s.withdrawn = true;
      for (const id of openedThreads) {
        const last = latestExecuted(desk.runs(id));
        if (last?.failure !== undefined) forgottenRefused.set(id, last.id);
      }
      isMeasuredOnly = false;
      rejoinedOnce = true;
    }
    removedChangeId = null;
    await until(() => box.isFollowed);
  };

  const story: string[] = [];
  for (let i = 0; i < 36; i++) {
    const step = one(
      "toggle-pool", "toggle-pool", "post-start", "post-start", "post-delegated",
      "repeat-start", "launch-admitted", "launch-admitted", "delete-start", "delete-running",
      "queue-and-cancel", "person-send", "person-move", "toggle-override", "toggle-hold", "remove-undo", "chaos", "restart",
    );
    story.push(`${i}: ${step}`);

    if (removedChangeId !== null && step !== "remove-undo") await restoreWorkspace();

    if (step === "toggle-pool") {
      const owner = one("storefront", "storefront/checkout") as "storefront" | "storefront/checkout";
      const agent = one(...AGENTS);
      const open = closedAt[owner][agent] !== null;
      await setShare(owner, agent, open);
    } else if (step === "post-start" || step === "post-delegated") {
      const delegated = step === "post-delegated";
      const owner = delegated ? "storefront" : one("storefront", "storefront/checkout");
      const models = one([MODEL_OF["claude-code"]], [MODEL_OF.codex], [MODEL_OF["claude-code"], MODEL_OF.codex], [MODEL_OF.codex, MODEL_OF.antigravity]);
      const reusable = !delegated ? [...starts.values()].filter((s) => !s.delegated && !s.withdrawn && s.launched && s.threadId !== null && s.owner === owner) : [];
      const reuse = reusable.length > 0 && random() < 0.3 ? one(...reusable).threadId : null;
      const reqId = `live-${++seq}`;
      const body: StartRequest = {
        "request-id": reqId,
        owner,
        "work-type": one("building", "review"),
        ...(delegated ? { delegated: true, "for-thread": "orch-1" } : {}),
        ...(reuse !== null ? { thread: reuse } : {}),
        ...(random() < 0.4 ? { workflow: `wf-${one("a", "b")}` } : {}),
        models,
      };
      const ans = await askStart(serving, body);
      if (ans.status === "admitted" && !isMeasuredOnly) {
        const chosenAgent = AGENT_BY_INSTANCE[ans.model["provider-instance"]]!;
        const closed = closedAt[owner][chosenAgent];
        const coveredByOverride = delegated && overrideId !== null && chosenAgent === "claude-code";
        if (closed !== null && !coveredByOverride && Date.now() - closed > 200) {
          wrong.push(`start ${ans.start} admitted on closed ${owner}/${chosenAgent} without override`);
        }
      }
      starts.set(reqId, {
        requestId: reqId,
        id: ans.start,
        owner,
        delegated,
        reusedThread: reuse,
        models,
        admitted: ans.status === "admitted" ? (ans as AdmittedStart | AdmittedDelegation) : null,
        withdrawn: false,
        launched: false,
        threadId: ans.status === "admitted" && ans.dispatch === "caller" ? ans["thread-id"] : null,
      });
    } else if (step === "repeat-start") {
      const list = [...starts.values()].filter((s) => !s.withdrawn);
      if (list.length === 0) continue;
      const chosen = one(...list);
      const ans = await askStart(serving, {
        "request-id": chosen.requestId,
        owner: chosen.owner,
        "work-type": "building",
        ...(chosen.delegated ? { delegated: true, "for-thread": "orch-1" } : {}),
        ...(chosen.reusedThread !== null ? { thread: chosen.reusedThread } : {}),
        models: chosen.models,
      });
      assert.equal(ans.start, chosen.id, "repeated POST /v1/starts keeps exact start ID");
      if (chosen.admitted !== null) {
        if (chosen.admitted.dispatch === "delegation") {
          assert.equal(ans.status, "admitted");
          assert.equal(ans.dispatch, "delegation");
          assert.deepEqual(ans.model, chosen.admitted.model, "repeated delegated start keeps exact chosen model");
          if (ans["thread-id"] !== undefined) {
            assert.equal(ans["thread-id"], chosen.threadId, "delegated replay thread-id matches the delegate thread");
            chosen.admitted = ans;
          }
        } else {
          assert.deepEqual(ans, chosen.admitted, "repeated POST /v1/starts returns exact same admitted IDs");
        }
      } else if (ans.status === "admitted") {
        chosen.admitted = ans as AdmittedStart | AdmittedDelegation;
        if (ans.dispatch === "caller") chosen.threadId = ans["thread-id"];
      }
    } else if (step === "launch-admitted") {
      // Poll any waiting starts first so freshly opened ones can be launched too.
      for (const s of starts.values()) {
        if (s.withdrawn || s.admitted !== null) continue;
        const cur = await readStart(serving, s.id);
        if (cur.status === "admitted") {
          s.admitted = cur as AdmittedStart | AdmittedDelegation;
          if (cur.dispatch === "caller") s.threadId = cur["thread-id"];
        }
      }
      const ready = [...starts.values()].filter((s) => !s.withdrawn && s.admitted !== null && !s.launched);
      if (ready.length === 0) continue;
      const chosen = one(...ready);
      const adm = chosen.admitted!;
      const agent = AGENT_BY_INSTANCE[adm.model["provider-instance"]]!;
      if (adm.dispatch === "delegation") {
        const childId = delegatedThreadId(chosen.requestId);
        if (!openedThreads.has(childId)) {
          desk.open(childId, agent, { parent: "orch-1" });
          openedThreads.add(childId);
        }
        chosen.threadId = childId;
        chosen.launched = true;
        desk.send(childId, { createdBy: "agent", requests: [one(5, 20)] });
      } else {
        const tid = adm["thread-id"];
        if (!openedThreads.has(tid)) {
          desk.open(tid, agent);
          openedThreads.add(tid);
        }
        chosen.threadId = tid;
        chosen.launched = true;
        desk.send(tid, { messageId: adm["message-id"], model: { instance: adm.model["provider-instance"], model: adm.model.model }, requests: [one(5, 20)] });
      }
    } else if (step === "delete-start") {
      const candidates = [...starts.values()].filter((s) => !s.withdrawn && !s.launched);
      if (candidates.length === 0) continue;
      const chosen = one(...candidates);
      await deleteStart(serving, chosen.id);
      chosen.withdrawn = true;
    } else if (step === "delete-running") {
      // Attempting to withdraw a launched start either returns 409 start-begun (once Broam has seen it begin) or 204 (if still unbegun before hook/shell sighting).
      const candidates = [...starts.values()].filter((s) => !s.withdrawn && s.launched && s.admitted !== null);
      if (candidates.length === 0) continue;
      const chosen = one(...candidates);
      const res = await fetch(`${serving.broam.url}/v1/starts/${encodeURIComponent(chosen.id)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${serving.token}` },
      });
      if (res.status === 409) {
        const err = (await res.json()) as ErrorAnswer;
        if (err.error.code !== "start-begun" || (chosen.threadId !== null && !err.error.message.includes(chosen.threadId))) {
          wrong.push(`live withdraw of begun start ${chosen.id} returned unexpected 409: ${JSON.stringify(err)}`);
        }
      } else if (res.status === 204) {
        chosen.withdrawn = true;
      } else {
        wrong.push(`live withdraw of start ${chosen.id} returned unexpected status ${res.status}`);
      }
    } else if (step === "queue-and-cancel") {
      // Queue a follow-up behind a currently running thread and cancel it before it begins: must leave active run untouched and create no run_span!
      const busy = [...openedThreads].filter((id) => desk.runs(id).some(({ status }) => status === "running"));
      if (busy.length === 0) continue;
      const target = one(...busy);
      desk.send(target, { requests: [one(5, 20)] });
      await sleep(15);
      desk.empty(target);
    } else if (step === "person-send") {
      const id = one(...personIds);
      desk.send(id, { requests: [one(5, 20)] });
    } else if (step === "person-move") {
      const id = one(...openedThreads);
      const heldRun = latestExecuted(desk.runs(id))?.id;
      if (heldRun !== undefined) {
        const target = one(...AGENTS);
        await serving.asked("thread.move", {
          "change-id": randomUUID(),
          thread: { workspace: box.id, thread: id },
          "provider-instance": MODEL_OF[target]["provider-instance"],
          model: MODEL_OF[target].model,
          "held-run": heldRun,
        });
      }
    } else if (step === "toggle-override") {
      if (overrideId === null) {
        const granted = await serving.change("override.grant", {
          thread: { workspace: box.id, thread: "orch-1" },
          "provider-instance": "claudeAgent",
          model: "claude-opus-5-6",
          amount: 5,
        });
        overrideId = granted.override.id;
      } else {
        await serving.change("override.withdraw", { override: overrideId });
        overrideId = null;
        overrideClearedAt = Date.now();
      }
    } else if (step === "toggle-hold") {
      const nextHeld: boolean = isMeasuredOnly;
      await serving.change("workspace.hold", { workspace: box.id, held: nextHeld });
      isMeasuredOnly = !nextHeld;
    } else if (step === "remove-undo") {
      if (removedChangeId === null) {
        const remId = randomUUID();
        const ans = await serving.asked("workspace.remove", { "change-id": remId, revision: (await serving.person("overview", {})).division.revision, workspace: box.id });
        if (ans.result !== undefined) {
          removedChangeId = remId;
          for (const s of starts.values()) if (s.admitted === null) s.withdrawn = true;
        }
      } else {
        await restoreWorkspace();
      }
    } else if (step === "chaos") {
      box.loses = one(null, "answer", "message");
      box.listTakes = () => one(0, 80, 220, 350);
      holds.delay = one(0, 40, 120);
      holds.answersAfter = one(0, 40, 120, 260);
      if (netRng() < 0.25) holds.restart(Math.max(-30_000, holds.behind - [0, 5_000, 15_000, 30_000][Math.floor(netRng() * 4)]!));
      if (random() < 0.3) box.disconnect();
    } else if (step === "restart") {
      await serving.halt();
      await serving.restart();
      await until(() => box.isFollowed);
    }
    await sleep(one(0, 15, 45));
  }

  // Calm everything, flush any delayed shell updates, restore workspace, open every provider on both budgets, and verify nothing is stuck or begun twice!
  settledMode = true;
  calm();
  await sleep(400);
  await restoreWorkspace();
  if (isMeasuredOnly) {
    await serving.change("workspace.hold", { workspace: box.id, held: true });
    isMeasuredOnly = false;
  }
  for (const agent of AGENTS) {
    await setShare("storefront/checkout", agent, true);
    await setShare("storefront", agent, true);
  }
  await until(() => box.isFollowed);

  // Every non-withdrawn start must now be admitted!
  for (const s of starts.values()) {
    if (s.withdrawn) continue;
    await until(async () => (await readStart(serving, s.id)).status === "admitted", 10_000).catch((err: unknown) => {
      wrong.push(`start ${s.id} stuck waiting after opening budgets: ${(err as Error).message}`);
    });
  }

  // Every thread (person + orchestrator + started + delegated) must finish idle with no lingering post-rejoin usage_limit failure or held state!
  await until(async () => {
    const allIds = [...openedThreads];
    const idle = allIds.every((id) => desk.runs(id).every(({ status }) => status !== "running" && status !== "queued"));
    const clear = allIds.every((id) => {
      const last = latestExecuted(desk.runs(id));
      return last?.failure === undefined || forgottenRefused.get(id) === last.id;
    });
    const held = (await broam.heldNames()).length === 0;
    return idle && clear && held && holds.held.length === 0;
  }, 20_000).catch(async (err: unknown) => {
    const summary = [...openedThreads].map((id) => `${id}: ${desk.story(id).join(",")} (${desk.model(id).instance})`).join("\n");
    const heldNow = await broam.heldNames().catch(() => []);
    assert.fail(`Did not settle: ${(err as Error).message}\nrejoinedOnce=${rejoinedOnce} held=${JSON.stringify(heldNow)} xolotlHolds=${holds.held.length}\n${summary}\nStory:\n${story.join("\n")}`);
  });
  await desk.settle();
  // Round-trip over the followed WebSocket so Broam has processed every final thread.updated frame before halting.
  await serving.broam.look();

  // Verify nothing begun twice: no start message-id created more than one run, and no held run was continued twice by Broam.
  for (const s of starts.values()) {
    if (s.admitted === null || s.admitted.dispatch !== "caller" || !openedThreads.has(s.admitted["thread-id"])) continue;
    const matchingRuns = desk.runs(s.admitted["thread-id"]).filter((r) => r.message === s.admitted!["message-id"]);
    if (matchingRuns.length > 1) wrong.push(`start ${s.id} message ${s.admitted["message-id"]} created ${matchingRuns.length} runs`);
  }
  for (const id of openedThreads) {
    const distinct = [...new Map(desk.dispatched.filter(({ threadId, commandId }) => threadId === id && commandId.startsWith("broam:")).map((d) => [d.commandId, d])).values()];
    const byTargetRun = new Map<string, string[]>();
    for (const { commandId } of distinct) {
      const run = /^broam:(?:resume|message|auto-move|queue):(.+?)(?::msg)?$/u.exec(commandId)?.[1] ?? /^broam:(?:move|override):[^:]+:(.+?)(?::msg)?$/u.exec(commandId)?.[1];
      if (run === undefined) continue;
      byTargetRun.getOrInsertComputed(run, () => []).push(commandId);
    }
    for (const [run, commands] of byTargetRun) {
      const accepted = commands.filter((cmd) => desk.commands.get(cmd) === null);
      if (accepted.length > 1) wrong.push(`${id} went on twice after ${run}: ${accepted.join(", ")}`);
    }
    const halfStopped = desk.runs(id).filter(({ hasWorked, status }) => hasWorked && status !== "completed");
    if (halfStopped.length > 0) wrong.push(`${id}: a turn that had begun was stopped in its middle (${halfStopped.map((r) => r.id).join(", ")})`);
  }

  // After halting, TurnStore has no lingering waits and zero run_spans for runs that never began.
  await serving.halt();
  const ts = serving.turns();
  try {
    assert.deepEqual(ts.waits(), [], `lingering waits after settling:\n${story.join("\n")}`);
    for (const id of openedThreads) {
      const spans = new Set(ts.runSpansOfThread(box.id, id).map(({ run }) => run));
      for (const r of desk.runs(id)) {
        if (r.startedAt === null && spans.has(r.id)) {
          wrong.push(`never-begun run ${r.id} (status=${r.status}) on ${id} created a run_span`);
        }
      }
    }
  } finally {
    ts.close();
  }
  assert.deepEqual(wrong, [], `live oracle violations:\n${wrong.join("\n")}\nStory:\n${story.join("\n")}`);
}

const COMBINED_CONVS = ["comb-claude", "comb-codex", "comb-orch", "comb-start-0", "comb-start-1", "comb-start-2"] as const;
const XOLOTL_PROVIDER: Record<Agent, string> = {
  "claude-code": "claude",
  codex: "codex",
  antigravity: "cloudcode-pa.googleapis.com",
};

function prepareCombined(srv: Serving): void {
  srv.askHoldAfter = 120;
  // Align Broam's live clock close to a 5-minute interval boundary so multi-second reads cross interval ends during the play.
  const realNow = Math.floor(Date.now() / 1000);
  srv.clockOffset = Math.ceil((realNow + 4) / INTERVAL) * INTERVAL - 4 - realNow;
  const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
  const resetsAt = srv.clock.now + 3 * DAY + 17;
  srv.xolotl.availableFrom = base - 2 * INTERVAL;
  const at = base - INTERVAL + 10;
  for (const agent of AGENTS) {
    const xolotlProvider = XOLOTL_PROVIDER[agent];
    const { model } = MODEL_OF[agent];
    for (const conv of COMBINED_CONVS) {
      const session = sessionDigest(agent, conv);
      for (let i = 0; i < 4; i++) {
        srv.xolotl.log.push({ at: at + i * 5, client: "agents/build-box", session, provider: xolotlProvider, model, price: 0.5 });
      }
    }
    srv.xolotl.log.push({ at, client: "agents/other", session: `other-${agent}`, provider: xolotlProvider, model, price: 18 });
  }
  srv.xolotl.reads.length = 0;
  for (const p of ["claude", "codex"]) {
    srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
    srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
  }
  srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
}

/**
 * Combined randomized live oracle play where starts (caller, reused-thread, delegated, concurrent pairs), `need.ask`
 * questions, `override.grant` presses (including while answering/owed), person & automatic `thread.move`s, queued and
 * cancelled runs, restarts, and lost answers all meet in one play — enforcing both PR #51's invariants (every owed
 * question goes on without claiming a start reservation, every accepted press is served) and PR #52's invariants (no
 * closed budget spent, no room given twice, no run begun twice, nothing stuck).
 */
async function playCombined(
  seed: number,
  random: Random,
  broam: Holding,
  desk: Desk,
  hit: { starts: number; delegated: number; questions: number; carriedOn: number; moves: number; grants: number; t3cStartOnOwed: number; secondStartBeforeCarryOn: number; cancelledPrepRestart: number; lateHistoryRecount: number; looksBeforeHook: number; looksAfterHook: number; slowBoundaryReads: number },
): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...items: readonly Value[]): Value => items[Math.floor(random() * items.length)]!;
  const netRng = randomOf(seed * 131 + 71);
  const takes = (most: number): number => (most <= 0 ? 0 : Math.floor(netRng() * most));
  const baseDelay = 40 + Math.floor(netRng() * 60);
  const baseReply = 80 + Math.floor(netRng() * 120);
  const baseHook = 40 + Math.floor(netRng() * 120);
  let settledMode = false;
  holds.takes = () => (settledMode ? [0, 0] : [takes(holds.delay || baseDelay), takes(holds.answersAfter || baseReply)]);
  desk.hookTransit = () => (settledMode ? 0 : takes(baseHook));

  // Establish Antigravity rise so all 3 providers have a learned per-request price for need.ask.
  const base = Math.floor(serving.clock.now / INTERVAL) * INTERVAL;
  box.setLimits({ readAt: base - 1, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 20, resetsAt: serving.clock.now + 3 * DAY + 17 }] });

  await serving.change("budget.add", { budget: { name: "Checkout", product: "storefront", share: 10, covers: [] } });
  await serving.change("shares.save", {
    changes: [
      { target: { kind: "budget", budget: "storefront" }, pool: null, share: 30 },
      { target: { kind: "budget", budget: "storefront/checkout" }, pool: null, share: 15 },
    ],
  });

  // Seed person + orchestrator threads with one completed run so all 3 have measured request prices.
  desk.open("p-claude", "claude-code", { conversation: "comb-claude" });
  desk.open("p-codex", "codex", { conversation: "comb-codex" });
  desk.open("orch-1", "claude-code", { conversation: "comb-orch" });
  const personIds = ["p-claude", "p-codex", "orch-1"];
  for (const id of personIds) {
    const r = desk.send(id);
    assert.equal((await desk.over(id, r)).status, "completed");
  }
  await until(async () => {
    await serving.broam.look();
    for (const id of personIds) {
      const view = await serving.asked("thread", { thread: { workspace: box.id, thread: id } });
      if (view.result === undefined || !view.result.used.some((u) => u.thread > 0)) return false;
    }
    return true;
  });

  desk.nextReply = (_t, _r, note) =>
    note?.includes("model requests") ? one("2-4 requests: finish the patch", "1 request: quick fix", "not sure") : undefined;

  const closedAt: Record<"storefront" | "storefront/checkout", Record<Agent, number | null>> = {
    storefront: { "claude-code": null, codex: null, antigravity: null },
    "storefront/checkout": { "claude-code": null, codex: null, antigravity: null },
  };
  let isMeasuredOnly = false;
  let removedChangeId: string | null = null;
  let rejoinedOnce = false;
  const activeOverrides = new Set<string>();
  let overrideClearedAt = 0;
  let seq = 0;
  let startConvIdx = 0;
  const starts = new Map<string, LiveStart>();
  const openedThreads = new Set<string>(personIds);
  const acceptedQuestions: { readonly threadId: string; readonly changeId: string; readonly heldRun: string; readonly messageId: string; readonly atDisp: number; readonly atRuns: number; invalidated: boolean }[] = [];
  const acceptedMoves: { readonly threadId: string; readonly changeId: string; readonly heldRun: string; readonly toInstance: string; readonly toModel: string; readonly atDisp: number; readonly atRuns: number; invalidated: boolean }[] = [];
  const acceptedGrants: { readonly threadId: string; readonly overrideId: string; readonly forHeld: boolean; readonly atDisp: number; readonly atRuns: number; invalidated: boolean; withdrawn: boolean }[] = [];
  const cancelledPreps: { readonly startId: StartId; readonly threadId: string; readonly runId: string }[] = [];
  const slowBoundaryChecks: { readonly startId: StartId; readonly threadId: string; readonly runId: string; readonly boundary: Seconds; readonly completedAt: Seconds; readonly readStartedAt: Seconds }[] = [];
  const wrong: string[] = [];

  const take = box.onDispatch;
  box.onDispatch = (sent) => {
    // Question dispatches (`broam:need:`) are specifically allowed on closed budgets; every other `broam:` dispatch must respect open gates or active overrides.
    if (
      sent.commandId.startsWith("broam:") &&
      !sent.commandId.startsWith("broam:need:") &&
      !isMeasuredOnly &&
      removedChangeId === null &&
      activeOverrides.size === 0 &&
      Date.now() - overrideClearedAt > 250
    ) {
      const targetInst = sent.modelSelection?.instanceId ?? desk.model(sent.threadId).instance;
      const targetAgent = AGENT_BY_INSTANCE[targetInst];
      if (targetAgent !== undefined) {
        const bothClosed = closedAt.storefront[targetAgent] !== null && closedAt["storefront/checkout"][targetAgent] !== null;
        const since = bothClosed ? Math.max(closedAt.storefront[targetAgent]!, closedAt["storefront/checkout"][targetAgent]!) : null;
        if (since !== null && Date.now() - since > 250) {
          wrong.push(`Broam dispatched ${sent.commandId} to closed ${targetAgent}`);
        }
      }
    }
    return take(sent);
  };

  const syncClosed = async (agent: Agent): Promise<void> => {
    const ov = await serving.person("overview", {});
    for (const owner of ["storefront", "storefront/checkout"] as const) {
      const ownShare = ov.division.budgets.find((b) => b.id === owner)!.pools.find((p) => p.pool === POOL_OF[agent])!.own.share;
      if (ownShare > 0) closedAt[owner][agent] = null;
      else closedAt[owner][agent] ??= Date.now();
    }
  };

  const setShare = async (owner: "storefront" | "storefront/checkout", agent: Agent, open: boolean): Promise<void> => {
    if (open) closedAt[owner][agent] = null;
    const ov = await serving.person("overview", {});
    if (owner === "storefront") {
      const ck = ov.division.budgets.find((b) => b.id === "storefront/checkout")!.pools.find((p) => p.pool === POOL_OF[agent])!.share;
      await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: POOL_OF[agent], share: open ? ck + 15 : ck }] });
    } else {
      const sfOwn = ov.division.budgets.find((b) => b.id === "storefront")!.pools.find((p) => p.pool === POOL_OF[agent])!.own.share;
      const desired = open ? 15 : 0;
      const sfTarget = desired + (sfOwn > 0 ? 15 : 0);
      const parentChange = { target: { kind: "budget" as const, budget: "storefront" }, pool: POOL_OF[agent], share: sfTarget };
      const childChange = { target: { kind: "budget" as const, budget: "storefront/checkout" }, pool: POOL_OF[agent], share: desired };
      await serving.change("shares.save", { changes: open ? [parentChange, childChange] : [childChange, parentChange] });
    }
    await syncClosed(agent);
  };

  const calm = (): void => {
    [holds.delay, holds.answersAfter, box.loses, serving.xolotl.isSilent] = [0, 0, null, false];
    box.listTakes = () => 0;
    box.readTakes = () => [0, 0];
  };

  const invalidatePresses = (): void => {
    for (const q of acceptedQuestions) q.invalidated = true;
    for (const m of acceptedMoves) m.invalidated = true;
    for (const g of acceptedGrants) g.invalidated = true;
  };

  const forgottenRefused = new Map<string, string>();
  const restoreWorkspace = async (): Promise<void> => {
    if (removedChangeId === null) return;
    const undone = await serving.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
    if (undone.result === undefined) {
      calm();
      await broam.rejoin();
      await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: box.id }] });
      for (const s of starts.values()) s.withdrawn = true;
      for (const id of openedThreads) {
        const last = latestExecuted(desk.runs(id));
        if (last?.failure !== undefined) forgottenRefused.set(id, last.id);
      }
      isMeasuredOnly = false;
      rejoinedOnce = true;
    }
    invalidatePresses();
    removedChangeId = null;
    await until(() => box.isFollowed);
  };

  // Park undispatched starts on p-claude (open Codex) and p-codex (open Antigravity) so shell updates trigger Starts.#inspectThread,
  // and randomly race each begin hook so a look runs either BEFORE or AFTER the hook (PR #52 Round 7 r5093613330).
  const parkedLookThreads = new Set<string>();
  for (const [tid, model] of [["p-claude", MODEL_OF.codex], ["p-codex", MODEL_OF.antigravity]] as const) {
    const parkReq = `comb-park-look-${tid}-${++seq}`;
    const parkAns = await askStart(serving, { "request-id": parkReq, owner: "storefront", "work-type": "building", thread: tid, models: [model] });
    if (parkAns.status === "admitted" && parkAns.dispatch === "caller") {
      parkedLookThreads.add(tid);
      starts.set(parkReq, { requestId: parkReq, id: parkAns.start, owner: "storefront", delegated: false, reusedThread: tid, models: [model], admitted: parkAns, withdrawn: false, launched: false, threadId: tid });
    }
  }
  const readSeen = new Map<string, number>();
  const origOnRead = box.onRead;
  box.onRead = (tid) => {
    readSeen.set(tid, (readSeen.get(tid) ?? 0) + 1);
    return origOnRead(tid);
  };
  const lookOrderByRun = new Map<string, "before" | "after">();
  const lookRandom = randomOf(seed * 257 + 31);
  desk.onBeforeHook = async (moment, threadId, runId) => {
    if (moment !== "begin" || !parkedLookThreads.has(threadId)) return;
    const lookFirst = lookRandom() < 0.5;
    lookOrderByRun.set(runId, lookFirst ? "before" : "after");
    if (lookFirst) {
      // Wait for Starts.#inspectThread's read (triggered by Desk.#start's thread.updated) to complete and commit before the hook asks.
      const target = (readSeen.get(threadId) ?? 0) + 1;
      const cur = box.threads.get(threadId);
      if (cur !== undefined) box.setThread(cur);
      await until(() => (readSeen.get(threadId) ?? 0) >= target, 120).catch(() => undefined);
      await sleep(15);
      hit.looksBeforeHook++;
    }
  };
  desk.onAfterHook = async (moment, threadId, runId) => {
    if (moment !== "begin" || lookOrderByRun.get(runId) !== "after") return;
    const cur = box.threads.get(threadId);
    if (cur !== undefined) box.setThread(cur);
    hit.looksAfterHook++;
  };

  // Start with Claude closed on Storefront and hold p-claude immediately so questions, moves, grants, and starts meet right away.
  await setShare("storefront", "claude-code", false);
  const initialHeld = desk.send("p-claude");
  assert.equal((await desk.over("p-claude", initialHeld)).failure?.class, "usage_limit");
  await broam.isHeld("p-claude");

  // Seed one deterministic cross-feature opening per seed mod 4 so every 4-seed run exercises owed carry-on,
  // person move, grant-while-answering, and a start-begun thread with need.ask before the 36 random steps.
  const opening = seed % 4;
  if (opening === 1) {
    // Held thread -> need.ask -> owed -> reused-thread t3c start (default createdBy="user") on open Codex -> owed MUST survive and carry on via broam:asked:<n>!
    const view = await serving.person("thread", { thread: { workspace: box.id, thread: "p-claude" } });
    const heldRun = view["held-run"]!;
    const changeId = randomUUID();
    const expectedMsg = `broam:need:${changeId}:${heldRun}:message`;
    const atDisp = desk.dispatched.length;
    const atRuns = desk.runs("p-claude").length;
    const asked = await serving.asked("need.ask", { "change-id": changeId, thread: { workspace: box.id, thread: "p-claude" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun });
    assert.notEqual(asked.result, undefined);
    hit.questions++;
    acceptedQuestions.push({ threadId: "p-claude", changeId, heldRun, messageId: expectedMsg, atDisp, atRuns, invalidated: false });
    await until(() => desk.runs("p-claude").some((r) => r.message === expectedMsg && r.endedAt !== null));
    // Admit and run a separate start on the SAME thread using t3c's default createdBy="user" on open Codex.
    const t3cReq = `comb-t3c-owed-${++seq}`;
    const t3cAns = await askStart(serving, { "request-id": t3cReq, owner: "storefront", "work-type": "building", thread: "p-claude", models: [MODEL_OF.codex] });
    assert.equal(t3cAns.status, "admitted");
    assert.equal(t3cAns.dispatch, "caller");
    hit.starts++;
    hit.t3cStartOnOwed++;
    starts.set(t3cReq, { requestId: t3cReq, id: t3cAns.start, owner: "storefront", delegated: false, reusedThread: "p-claude", models: [MODEL_OF.codex], admitted: t3cAns, withdrawn: false, launched: true, threadId: "p-claude" });
    const t3cRun = desk.send("p-claude", { messageId: t3cAns["message-id"], model: { instance: "codex", model: "gpt-6.2-sol" } });
    assert.equal((await desk.over("p-claude", t3cRun)).status, "completed");
    await setShare("storefront", "claude-code", true);
    await until(() => desk.runs("p-claude").some((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null));
    await setShare("storefront", "claude-code", false);
  } else if (opening === 2) {
    // Held thread -> person thread.move to Codex, plus a cancelled preparation across a restart (r5093405197).
    const view = await serving.person("thread", { thread: { workspace: box.id, thread: "p-claude" } });
    const heldRun = view["held-run"]!;
    const offer = view.blocked?.["another-provider"];
    if (offer !== null && offer !== undefined) {
      const changeId = randomUUID();
      const atDisp = desk.dispatched.length;
      const atRuns = desk.runs("p-claude").length;
      const moved = await serving.asked("thread.move", { "change-id": changeId, thread: { workspace: box.id, thread: "p-claude" }, "provider-instance": offer["provider-instance"], model: offer.model, "held-run": heldRun });
      assert.notEqual(moved.result, undefined);
      hit.moves++;
      acceptedMoves.push({ threadId: "p-claude", changeId, heldRun, toInstance: offer["provider-instance"], toModel: offer.model, atDisp, atRuns, invalidated: false });
      await until(() => desk.dispatched.slice(atDisp).some((d) => d.threadId === "p-claude" && d.commandId.startsWith(`broam:move:${changeId}:`)));
    }
    const prepReq = `comb-prep-${++seq}`;
    const prepAns = await askStart(serving, { "request-id": prepReq, owner: "storefront", "work-type": "building", models: [MODEL_OF.codex] });
    if (prepAns.status === "admitted" && prepAns.dispatch === "caller") {
      hit.starts++;
      const prepTid = prepAns["thread-id"];
      desk.open(prepTid, "codex");
      openedThreads.add(prepTid);
      const prepWait = Promise.withResolvers<void>();
      const prepRunId = desk.send(prepTid, { messageId: prepAns["message-id"], model: { instance: "codex", model: "gpt-6.2-sol" }, prepares: prepWait.promise });
      await serving.halt();
      await serving.restart();
      await until(() => box.isFollowed);
      await serving.broam.look();
      desk.cancelPreparing(prepTid, prepRunId);
      prepWait.resolve();
      await deleteStart(serving, prepAns.start);
      starts.set(prepReq, { requestId: prepReq, id: prepAns.start, owner: "storefront", delegated: false, reusedThread: null, models: [MODEL_OF.codex], admitted: prepAns, withdrawn: true, launched: false, threadId: prepTid });
      cancelledPreps.push({ startId: prepAns.start, threadId: prepTid, runId: prepRunId });
      hit.cancelledPrepRestart++;
    }
  } else if (opening === 3) {
    // Multi-provider Start A [Claude, Codex] -> run -> hold -> need.ask -> intervening Start B [Claude, Antigravity] finishes -> carry-on held on Claude MUST NOT auto-move to Start B's Antigravity, and moves to Start A's Codex!
    await setShare("storefront", "claude-code", true);
    await setShare("storefront", "codex", false);
    await setShare("storefront", "antigravity", false);
    const reqId = `comb-open-${++seq}`;
    const models = [MODEL_OF["claude-code"], MODEL_OF.codex];
    const ans = await askStart(serving, { "request-id": reqId, owner: "storefront", "work-type": "building", models });
    assert.equal(ans.status, "admitted");
    assert.equal(ans.dispatch, "caller");
    hit.starts++;
    const tid = ans["thread-id"];
    desk.open(tid, "claude-code", { conversation: `comb-start-${startConvIdx++}` });
    openedThreads.add(tid);
    starts.set(reqId, { requestId: reqId, id: ans.start, owner: "storefront", delegated: false, reusedThread: null, models, admitted: ans, withdrawn: false, launched: true, threadId: tid });
    const firstRun = desk.send(tid, { messageId: ans["message-id"], model: { instance: ans.model["provider-instance"], model: ans.model.model } });
    assert.equal((await desk.over(tid, firstRun)).status, "completed");
    await until(async () => {
      await serving.broam.look();
      const v = await serving.asked("thread", { thread: { workspace: box.id, thread: tid } });
      return v.result !== undefined && v.result.used.some((u) => u.thread > 0);
    });
    await setShare("storefront", "claude-code", false);
    const heldFollow = desk.resume(tid);
    assert.equal((await desk.over(tid, heldFollow)).failure?.class, "usage_limit");
    await broam.isHeld(tid);
    const v = await serving.person("thread", { thread: { workspace: box.id, thread: tid } });
    const heldRun = v["held-run"]!;
    const changeId = randomUUID();
    const expectedMsg = `broam:need:${changeId}:${heldRun}:message`;
    const atDisp = desk.dispatched.length;
    const atRuns = desk.runs(tid).length;
    const asked = await serving.asked("need.ask", { "change-id": changeId, thread: { workspace: box.id, thread: tid }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun });
    assert.notEqual(asked.result, undefined);
    hit.questions++;
    acceptedQuestions.push({ threadId: tid, changeId, heldRun, messageId: expectedMsg, atDisp, atRuns, invalidated: false });
    await until(() => desk.runs(tid).some((r) => r.message === expectedMsg && r.endedAt !== null));

    // Intervening Start B [Claude, Antigravity] runs on Antigravity between the question and its broam:asked:<n> carry-on!
    const holdCarry = Promise.withResolvers<void>();
    let sawCarry = false;
    desk.onDispatchedScript = (sent) => {
      if (sent.threadId === tid && sent.messageId.startsWith("broam:asked:")) {
        sawCarry = true;
        return { prepares: holdCarry.promise };
      }
      return {};
    };
    await setShare("storefront", "antigravity", true);
    const reqB = `comb-open-b-${++seq}`;
    const modelsB = [MODEL_OF["claude-code"], MODEL_OF.antigravity];
    const ansB = await askStart(serving, { "request-id": reqB, owner: "storefront", "work-type": "building", thread: tid, models: modelsB });
    assert.equal(ansB.status, "admitted");
    assert.equal(ansB.dispatch, "caller");
    hit.starts++;
    starts.set(reqB, { requestId: reqB, id: ansB.start, owner: "storefront", delegated: false, reusedThread: tid, models: modelsB, admitted: ansB, withdrawn: false, launched: true, threadId: tid });
    const runB = desk.send(tid, { messageId: ansB["message-id"], createdBy: "agent", model: { instance: "antigravity", model: "gemini-3.8-flash" } });
    assert.equal((await desk.over(tid, runB)).status, "completed");
    await setShare("storefront", "antigravity", false);
    if (!sawCarry) {
      await setShare("storefront", "claude-code", true);
      await until(() => sawCarry, 10_000);
      await setShare("storefront", "claude-code", false);
    }
    holdCarry.resolve();
    desk.onDispatchedScript = undefined;
    await until(() => desk.runs(tid).some((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null), 10_000);
    await broam.isHeld(tid);
    // Open ONLY Antigravity (Start B's choice) — carry-on MUST NOT move to Antigravity; then open Codex (Start A's choice) -> moves to Codex!
    if (desk.model(tid).instance !== "antigravity") {
      await setShare("storefront", "antigravity", true);
      await sleep(200);
      await serving.broam.look();
      if (desk.dispatched.some((d) => d.threadId === tid && d.commandId.startsWith("broam:auto-move:") && d.modelSelection?.instanceId === "antigravity")) {
        wrong.push(`${tid}: carry-on illegally auto-moved to Start B's Antigravity provider`);
      }
      await setShare("storefront", "antigravity", false);
    }
    await setShare("storefront", "codex", true);
    await until(() => desk.dispatched.some((d) => d.threadId === tid && d.commandId.startsWith("broam:auto-move:") && d.modelSelection?.instanceId === "codex"), 10_000);
    await until(() => desk.runs(tid).every((r) => r.endedAt !== null), 10_000);
    hit.secondStartBeforeCarryOn++;
  } else {
    // Held thread -> need.ask + override.grant while held/answering -> carry-on with OVERRIDE_AFTER_ASK_CARRY_ON.
    const view = await serving.person("thread", { thread: { workspace: box.id, thread: "p-claude" } });
    const heldRun = view["held-run"]!;
    const changeId = randomUUID();
    const expectedMsg = `broam:need:${changeId}:${heldRun}:message`;
    const atDisp = desk.dispatched.length;
    const atRuns = desk.runs("p-claude").length;
    const asked = await serving.asked("need.ask", { "change-id": changeId, thread: { workspace: box.id, thread: "p-claude" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun });
    assert.notEqual(asked.result, undefined);
    hit.questions++;
    acceptedQuestions.push({ threadId: "p-claude", changeId, heldRun, messageId: expectedMsg, atDisp, atRuns, invalidated: false });
    await until(() => desk.runs("p-claude").some((r) => r.message === expectedMsg));
    const granted = await serving.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: box.id, thread: "p-claude" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5, "held-run": heldRun });
    assert.notEqual(granted.result, undefined);
    hit.grants++;
    activeOverrides.add(granted.result!.override.id);
    acceptedGrants.push({ threadId: "p-claude", overrideId: granted.result!.override.id, forHeld: true, atDisp, atRuns, invalidated: false, withdrawn: false });
    await until(() => desk.runs("p-claude").some((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null));
  }

  const pickHeldOrAny = async (): Promise<string> => {
    const held = (await broam.heldNames()).filter((id) => openedThreads.has(id));
    return held.length > 0 && random() < 0.9 ? one(...held) : one(...openedThreads);
  };

  let seedSlowBoundaryReads = 0;
  const runSlowBoundaryRead = async (): Promise<void> => {
    // Exercise a genuine multi-second T3 Code thread read (2.5s–4.1s) starting before a 5-minute interval boundary
    // and resolving after it with a start run's final state, alongside live chaos in the same combined play.
    // Ensure the workspace is gated, followed, and not mid-disconnect so both inspection reads and the hook read fire.
    const prevListTakes = box.listTakes;
    const prevReadTakes = box.readTakes;
    const prevOnRead = box.onRead;
    try {
      if (isMeasuredOnly) {
        await serving.change("workspace.hold", { workspace: box.id, held: true });
        isMeasuredOnly = false;
      }
      box.listTakes = () => 0;
      box.readTakes = () => [0, 0];
      await until(() => box.isFollowed, 5000);
      await setShare("storefront", "claude-code", true);
      const tid = `comb-slow-b-${seed}-${++seq}`;
      const conv = `conv-${tid}`;
      const prevBeganMs = Date.now() - 5000;
      box.setThread({
        id: tid,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: `prev-${tid}`, status: "running", askedAt: prevBeganMs, startedAt: prevBeganMs, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-prev-${tid}` }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      // Drain any prior chaos-delayed shell backlog and ensure Broam has processed `prev` running before jumping the clock or admitting the start.
      await until(async () => (await serving.asked("thread", { thread: { workspace: box.id, thread: tid } })).result !== undefined, 5000);

      const resetsAt = serving.clock.now + 3 * DAY + 17;
      const jumpBeforeBoundary = async (): Promise<Seconds> => {
        const nextBoundary = Math.ceil((serving.clock.now + 2) / INTERVAL) * INTERVAL;
        const jump = nextBoundary - 1 - serving.clock.now;
        if (jump > 0) {
          serving.clockOffset += jump;
          for (const p of ["claude", "codex"]) {
            serving.xolotl.reads.push({ at: serving.clock.now - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
          }
          box.setLimits({ readAt: serving.clock.now - 1, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 20, resetsAt }] });
          await serving.broam.look();
        }
        const b = Math.ceil((serving.clock.now + 1) / INTERVAL) * INTERVAL;
        if (serving.clock.now < b - 1) serving.clockOffset += b - 1 - serving.clock.now;
        return b;
      };
      let boundary = await jumpBeforeBoundary();
      const reqId = `comb-slow-req-${seed}-${seq}`;
      const ans = await askStart(serving, { "request-id": reqId, owner: "storefront", "work-type": "building", thread: tid, models: [MODEL_OF["claude-code"]] });
      if (ans.status !== "admitted" || ans.dispatch !== "caller") return;
      hit.starts++;
      starts.set(reqId, { requestId: reqId, id: ans.start, owner: "storefront", delegated: false, reusedThread: tid, models: [MODEL_OF["claude-code"]], admitted: ans, withdrawn: false, launched: true, threadId: tid });
      if (serving.clock.now >= boundary) boundary = await jumpBeforeBoundary();

      // Make BOTH pre-boundary reads (Starts.#inspectThread and Turns.#inspectRunSpan, triggered by prev completing
      // before `boundary`) take 2.5s–4.1s across `boundary`, with Turns.#inspectRunSpan (2nd read) landing slightly
      // ahead of Starts.#inspectThread (1st read), while keeping the hook's post-boundary read fast.
      const beforeMs = one(2200, 2600, 3000);
      const afterMs = one(300, 600, 800);
      let tidReads = 0;
      let tidFinished = 0;
      box.readTakes = (asked) => {
        if (asked === tid) {
          tidReads++;
          if (tidReads === 1) return [beforeMs + 250, afterMs];
          if (tidReads === 2) return [beforeMs, afterMs];
          return [0, 0];
        }
        return prevReadTakes(asked);
      };
      box.onRead = (asked) => {
        if (asked === tid) tidFinished++;
        return prevOnRead(asked);
      };
      const readStartedAt = serving.clock.now;
      const prevEndMs = Date.now();
      box.setThread({
        id: tid,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: `prev-${tid}`, status: "completed", askedAt: prevBeganMs, startedAt: prevBeganMs, endedAt: prevEndMs, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-prev-${tid}` }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await until(() => tidReads >= 2, 5000);
      // Wait for real wall clock to cross `boundary` while BOTH multi-second reads are still sleeping in `beforeMs`!
      await until(() => serving.clock.now >= boundary, 3000);
      const sRunId = `run-slow-${seed}-${seq}`;
      const sBeganMs = Date.now();
      box.threads.set(tid, {
        id: tid,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: `prev-${tid}`, status: "completed", askedAt: prevBeganMs, startedAt: prevBeganMs, endedAt: prevEndMs, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-prev-${tid}` },
          { id: sRunId, status: "running", askedAt: sBeganMs, startedAt: sBeganMs, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: ans["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      // Hook sees sRunId on the new side of `boundary`; then complete sRunId before the multi-second reads snapshot!
      await serving.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: tid, model: "claude-opus-5-6", "waits-for": 2000 });
      const completedAt = serving.clock.now;
      box.threads.set(tid, {
        id: tid,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: `prev-${tid}`, status: "completed", askedAt: prevBeganMs, startedAt: prevBeganMs, endedAt: prevEndMs, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-prev-${tid}` },
          { id: sRunId, status: "completed", askedAt: sBeganMs, startedAt: sBeganMs, endedAt: Date.now(), model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: ans["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await until(() => tidFinished >= tidReads && tidFinished >= 3, 8000);
      await sleep(30);
      slowBoundaryChecks.push({ startId: ans.start, threadId: tid, runId: sRunId, boundary, completedAt, readStartedAt });
      seedSlowBoundaryReads++;
      hit.slowBoundaryReads++;
    } finally {
      box.readTakes = prevReadTakes;
      box.onRead = prevOnRead;
      box.listTakes = prevListTakes;
    }
  };

  const story: string[] = [];
  for (let i = 0; i < 36; i++) {
    const step = i === 18 && seedSlowBoundaryReads === 0
      ? "slow-read-boundary"
      : one(
        "toggle-pool", "toggle-pool", "post-start", "post-delegated", "post-concurrent-pair", "repeat-start",
        "launch-admitted", "launch-admitted", "delete-start", "delete-running",
        "need-ask", "need-ask", "need-ask", "person-grant", "person-move", "person-move", "withdraw-override",
        "person-send", "person-send", "queue-and-cancel", "chaos", "restart", "toggle-hold", "remove-undo",
      );
    story.push(`${i}: ${step}`);

    if (removedChangeId !== null && step !== "remove-undo") await restoreWorkspace();

    if (step === "slow-read-boundary") {
      await runSlowBoundaryRead();
    } else if (step === "toggle-pool") {
      const owner = one("storefront", "storefront/checkout") as "storefront" | "storefront/checkout";
      const agent = one(...AGENTS);
      await setShare(owner, agent, closedAt[owner][agent] !== null);
    } else if (step === "post-concurrent-pair") {
      const owner = one("storefront", "storefront/checkout") as "storefront" | "storefront/checkout";
      const models = one([MODEL_OF["claude-code"]], [MODEL_OF.codex], [MODEL_OF["claude-code"], MODEL_OF.codex]);
      const req1: StartRequest = { "request-id": `comb-pair-${++seq}`, owner, "work-type": "building", models };
      const req2: StartRequest = { "request-id": `comb-pair-${++seq}`, owner, "work-type": "building", models };
      const [a1, a2] = await Promise.all([askStart(serving, req1), askStart(serving, req2)]);
      for (const [req, ans] of [[req1, a1], [req2, a2]] as const) {
        if (ans.status === "admitted" && !isMeasuredOnly && activeOverrides.size === 0 && Date.now() - overrideClearedAt > 250) {
          const chosenAgent = AGENT_BY_INSTANCE[ans.model["provider-instance"]]!;
          const closed = closedAt[owner][chosenAgent];
          if (closed !== null && Date.now() - closed > 250) {
            wrong.push(`concurrent start ${ans.start} admitted on closed ${owner}/${chosenAgent} without override`);
          }
        }
        starts.set(req["request-id"], {
          requestId: req["request-id"],
          id: ans.start,
          owner,
          delegated: false,
          reusedThread: null,
          models,
          admitted: ans.status === "admitted" ? (ans as AdmittedStart) : null,
          withdrawn: false,
          launched: false,
          threadId: ans.status === "admitted" && ans.dispatch === "caller" ? ans["thread-id"] : null,
        });
      }
    } else if (step === "post-start" || step === "post-delegated") {
      const delegated = step === "post-delegated";
      const owner = delegated ? "storefront" : one("storefront", "storefront/checkout");
      const models = one([MODEL_OF["claude-code"]], [MODEL_OF.codex], [MODEL_OF["claude-code"], MODEL_OF.codex], [MODEL_OF.codex, MODEL_OF.antigravity]);
      const reusable = !delegated ? [...starts.values()].filter((s) => !s.delegated && !s.withdrawn && s.launched && s.threadId !== null && s.owner === owner) : [];
      const reuse = reusable.length > 0 && random() < 0.35 ? one(...reusable).threadId : null;
      const reqId = `comb-${++seq}`;
      const body: StartRequest = {
        "request-id": reqId,
        owner,
        "work-type": one("building", "review"),
        ...(delegated ? { delegated: true, "for-thread": "orch-1" } : {}),
        ...(reuse !== null ? { thread: reuse } : {}),
        ...(random() < 0.4 ? { workflow: `wf-${one("a", "b")}` } : {}),
        models,
      };
      const ans = await askStart(serving, body);
      if (ans.status === "admitted" && !isMeasuredOnly && activeOverrides.size === 0 && Date.now() - overrideClearedAt > 250) {
        const chosenAgent = AGENT_BY_INSTANCE[ans.model["provider-instance"]]!;
        const closed = closedAt[owner][chosenAgent];
        if (closed !== null && Date.now() - closed > 250) {
          wrong.push(`start ${ans.start} admitted on closed ${owner}/${chosenAgent} without override`);
        }
      }
      if (delegated) hit.delegated++;
      else hit.starts++;
      starts.set(reqId, {
        requestId: reqId,
        id: ans.start,
        owner,
        delegated,
        reusedThread: reuse,
        models,
        admitted: ans.status === "admitted" ? (ans as AdmittedStart | AdmittedDelegation) : null,
        withdrawn: false,
        launched: false,
        threadId: ans.status === "admitted" && ans.dispatch === "caller" ? ans["thread-id"] : null,
      });
    } else if (step === "repeat-start") {
      const list = [...starts.values()].filter((s) => !s.withdrawn);
      if (list.length === 0) continue;
      const chosen = one(...list);
      const ans = await askStart(serving, {
        "request-id": chosen.requestId,
        owner: chosen.owner,
        "work-type": "building",
        ...(chosen.delegated ? { delegated: true, "for-thread": "orch-1" } : {}),
        ...(chosen.reusedThread !== null ? { thread: chosen.reusedThread } : {}),
        models: chosen.models,
      });
      assert.equal(ans.start, chosen.id, "repeated start keeps exact start ID");
      if (chosen.admitted !== null) {
        if (chosen.admitted.dispatch === "delegation") {
          assert.equal(ans.status, "admitted");
          assert.equal(ans.dispatch, "delegation");
          assert.deepEqual(ans.model, chosen.admitted.model);
          if (ans["thread-id"] !== undefined) {
            assert.equal(ans["thread-id"], chosen.threadId);
            chosen.admitted = ans;
          }
        } else {
          assert.deepEqual(ans, chosen.admitted);
        }
      } else if (ans.status === "admitted") {
        chosen.admitted = ans as AdmittedStart | AdmittedDelegation;
        if (ans.dispatch === "caller") chosen.threadId = ans["thread-id"];
      }
    } else if (step === "launch-admitted") {
      for (const s of starts.values()) {
        if (s.withdrawn || s.admitted !== null) continue;
        const cur = await readStart(serving, s.id);
        if (cur.status === "admitted") {
          s.admitted = cur as AdmittedStart | AdmittedDelegation;
          if (cur.dispatch === "caller") s.threadId = cur["thread-id"];
        }
      }
      const ready = [...starts.values()].filter((s) => !s.withdrawn && s.admitted !== null && !s.launched);
      if (ready.length === 0) continue;
      const chosen = one(...ready);
      const adm = chosen.admitted!;
      const agent = AGENT_BY_INSTANCE[adm.model["provider-instance"]]!;
      const convOpt = startConvIdx < 3 ? { conversation: `comb-start-${startConvIdx++}` } : {};
      if (adm.dispatch === "delegation") {
        const childId = delegatedThreadId(chosen.requestId);
        if (!openedThreads.has(childId)) {
          desk.open(childId, agent, { parent: "orch-1", ...convOpt });
          openedThreads.add(childId);
        }
        chosen.threadId = childId;
        chosen.launched = true;
        desk.send(childId, { createdBy: "agent", requests: [one(5, 20)] });
      } else {
        const tid = adm["thread-id"];
        if (!openedThreads.has(tid)) {
          desk.open(tid, agent, convOpt);
          openedThreads.add(tid);
        }
        chosen.threadId = tid;
        chosen.launched = true;
        desk.send(tid, { messageId: adm["message-id"], model: { instance: adm.model["provider-instance"], model: adm.model.model }, requests: [one(5, 20)] });
      }
    } else if (step === "delete-start") {
      const candidates = [...starts.values()].filter((s) => !s.withdrawn && !s.launched);
      if (candidates.length === 0) continue;
      const chosen = one(...candidates);
      await deleteStart(serving, chosen.id);
      chosen.withdrawn = true;
    } else if (step === "delete-running") {
      const candidates = [...starts.values()].filter((s) => !s.withdrawn && s.launched && s.admitted !== null);
      if (candidates.length === 0) continue;
      const chosen = one(...candidates);
      const res = await fetch(`${serving.broam.url}/v1/starts/${encodeURIComponent(chosen.id)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${serving.token}` },
      });
      if (res.status === 409) {
        const err = (await res.json()) as ErrorAnswer;
        if (err.error.code !== "start-begun" || (chosen.threadId !== null && !err.error.message.includes(chosen.threadId))) {
          wrong.push(`combined withdraw of begun start ${chosen.id} returned unexpected 409: ${JSON.stringify(err)}`);
        }
      } else if (res.status === 204) {
        chosen.withdrawn = true;
      } else {
        wrong.push(`combined withdraw of start ${chosen.id} returned unexpected status ${res.status}`);
      }
    } else if (step === "need-ask") {
      const id = await pickHeldOrAny();
      const view = await serving.asked("thread", { thread: { workspace: box.id, thread: id } });
      const heldRun = view.result?.["held-run"] ?? null;
      if (heldRun === null) continue;
      const model = desk.model(id);
      const changeId = randomUUID();
      const atDisp = desk.dispatched.length;
      const atRuns = desk.runs(id).length;
      const res = await serving.asked("need.ask", {
        "change-id": changeId,
        thread: { workspace: box.id, thread: id },
        "provider-instance": model.instance,
        model: model.model,
        "held-run": heldRun,
      });
      if (res.result !== undefined) {
        hit.questions++;
        acceptedQuestions.push({
          threadId: id,
          changeId,
          heldRun,
          messageId: `broam:need:${changeId}:${heldRun}:message`,
          atDisp,
          atRuns,
          invalidated: false,
        });
      }
    } else if (step === "person-grant") {
      const id = random() < 0.25 ? "orch-1" : await pickHeldOrAny();
      const view = await serving.asked("thread", { thread: { workspace: box.id, thread: id } });
      const heldRun = view.result?.["held-run"] ?? null;
      const model = desk.model(id);
      const atDisp = desk.dispatched.length;
      const atRuns = desk.runs(id).length;
      const res = await serving.asked("override.grant", {
        "change-id": randomUUID(),
        thread: { workspace: box.id, thread: id },
        "provider-instance": model.instance,
        model: model.model,
        amount: one(3, 5),
        ...(heldRun === null ? {} : { "held-run": heldRun }),
      });
      if (res.result !== undefined) {
        hit.grants++;
        activeOverrides.add(res.result.override.id);
        acceptedGrants.push({ threadId: id, overrideId: res.result.override.id, forHeld: heldRun !== null, atDisp, atRuns, invalidated: false, withdrawn: false });
      }
    } else if (step === "withdraw-override") {
      if (activeOverrides.size === 0) continue;
      const ovId = one(...activeOverrides);
      const res = await serving.asked("override.withdraw", { "change-id": randomUUID(), override: ovId });
      if (res.result !== undefined) {
        activeOverrides.delete(ovId);
        overrideClearedAt = Date.now();
        for (const g of acceptedGrants) if (g.overrideId === ovId) g.withdrawn = true;
      }
    } else if (step === "person-move") {
      const id = await pickHeldOrAny();
      const view = await serving.asked("thread", { thread: { workspace: box.id, thread: id } });
      const heldRun = view.result?.["held-run"] ?? null;
      if (heldRun === null) continue;
      const offer = view.result?.blocked?.["another-provider"] ?? null;
      const fallback = MODEL_OF[one(...AGENTS)];
      const toInstance = offer?.["provider-instance"] ?? fallback["provider-instance"];
      const toModel = offer?.model ?? fallback.model;
      const changeId = randomUUID();
      const atDisp = desk.dispatched.length;
      const atRuns = desk.runs(id).length;
      const res = await serving.asked("thread.move", {
        "change-id": changeId,
        thread: { workspace: box.id, thread: id },
        "provider-instance": toInstance,
        model: toModel,
        "held-run": heldRun,
      });
      if (res.result !== undefined) {
        hit.moves++;
        acceptedMoves.push({
          threadId: id,
          changeId,
          heldRun,
          toInstance,
          toModel,
          atDisp,
          atRuns,
          invalidated: false,
        });
      }
    } else if (step === "person-send") {
      const id = one(...openedThreads);
      desk.send(id, { requests: [one(5, 20)] });
    } else if (step === "queue-and-cancel") {
      // Queue a follow-up behind a running or held/owed thread and cancel it before it begins:
      // must leave active runs untouched, create no run_span, and restore carry-on if it sat behind an owed question!
      const id = one(...openedThreads);
      desk.send(id, { requests: [one(5, 20)] });
      await sleep(15);
      desk.empty(id);
    } else if (step === "toggle-hold") {
      const nextHeld: boolean = isMeasuredOnly;
      await serving.change("workspace.hold", { workspace: box.id, held: nextHeld });
      isMeasuredOnly = !nextHeld;
      if (isMeasuredOnly) invalidatePresses();
    } else if (step === "remove-undo") {
      if (removedChangeId === null) {
        const remId = randomUUID();
        const ans = await serving.asked("workspace.remove", { "change-id": remId, revision: (await serving.person("overview", {})).division.revision, workspace: box.id });
        if (ans.result !== undefined) {
          removedChangeId = remId;
          for (const s of starts.values()) if (s.admitted === null) s.withdrawn = true;
          invalidatePresses();
        }
      } else {
        await restoreWorkspace();
      }
    } else if (step === "chaos") {
      box.loses = one(null, "answer", "message");
      box.listTakes = () => one(0, 80, 220);
      box.readTakes = () => [one(0, 60, 180, 420), one(0, 60, 180, 420)];
      holds.delay = one(0, 40, 120);
      holds.answersAfter = one(0, 40, 120, 260);
      if (netRng() < 0.25) holds.restart(Math.max(-30_000, holds.behind - [0, 5_000, 15_000, 30_000][Math.floor(netRng() * 4)]!));
      if (random() < 0.25) box.disconnect();
    } else if (step === "restart") {
      await serving.halt();
      await serving.restart();
      await until(() => box.isFollowed);
    }
    await sleep(one(0, 15, 40));
  }

  // Calm everything, flush delayed shell updates, restore workspace, open every provider on both budgets, and verify every PR #51 and PR #52 invariant!
  desk.onBeforeHook = undefined;
  desk.onAfterHook = undefined;
  box.onRead = origOnRead;
  settledMode = true;
  calm();
  await sleep(400);
  await restoreWorkspace();
  if (isMeasuredOnly) {
    await serving.change("workspace.hold", { workspace: box.id, held: true });
    isMeasuredOnly = false;
  }
  for (const agent of AGENTS) {
    await setShare("storefront/checkout", agent, true);
    await setShare("storefront", agent, true);
  }
  await until(() => box.isFollowed);

  // 1. Every non-withdrawn start must be admitted (nothing stuck waiting).
  for (const s of starts.values()) {
    if (s.withdrawn) continue;
    await until(async () => (await readStart(serving, s.id)).status === "admitted", 10_000).catch((err: unknown) => {
      wrong.push(`start ${s.id} stuck waiting after opening budgets: ${(err as Error).message}`);
    });
  }

  // 2. Every thread (person, orchestrator, started, delegated) must settle idle with zero held threads, zero Xolotl holds, and no lingering post-rejoin refusal.
  await until(async () => {
    const allIds = [...openedThreads];
    const idle = allIds.every((id) => desk.runs(id).every(({ status }) => status !== "running" && status !== "queued"));
    const clear = allIds.every((id) => {
      const last = latestExecuted(desk.runs(id));
      return last?.failure === undefined || forgottenRefused.get(id) === last.id;
    });
    const held = (await broam.heldNames()).length === 0;
    return idle && clear && held && holds.held.length === 0;
  }, 20_000).catch(async (err: unknown) => {
    const summary = [...openedThreads].map((id) => `${id}: ${desk.story(id).join(",")} (${desk.model(id).instance})`).join("\n");
    const heldNow = await broam.heldNames().catch(() => []);
    assert.fail(`Combined play did not settle: ${(err as Error).message}\nrejoinedOnce=${rejoinedOnce} held=${JSON.stringify(heldNow)} xolotlHolds=${holds.held.length}\n${summary}\nStory:\n${story.join("\n")}`);
  });
  await desk.settle();
  await serving.broam.look();

  // 3. PR #51 Invariant A: every executed `broam:need:` question that was not superseded by a newer person message (never a t3c start, scheduled task, wake, or Broam message!) or workspace removal went on via `broam:asked:<n>` (never resuming the ask run!).
  const startRecordsByThread = new Map<string, { readonly messageId: string | null; readonly runId: string | null }[]>();
  for (const s of starts.values()) {
    if (s.admitted === null || s.admitted.dispatch !== "caller") continue;
    startRecordsByThread.getOrInsertComputed(s.admitted["thread-id"], () => []).push({ messageId: s.admitted["message-id"], runId: null });
  }
  for (const id of openedThreads) {
    const runs = desk.runs(id);
    const threadStarts = startRecordsByThread.get(id) ?? [];
    const dispatches = desk.dispatched.filter((d) => d.threadId === id);
    for (const d of dispatches) {
      if (d.commandId.startsWith("broam:asked:")) {
        if (d.manualContinuationOfRunId !== undefined) {
          wrong.push(`${id}: carry-on ${d.commandId} illegally set manualContinuationOfRunId=${d.manualContinuationOfRunId}`);
        }
        if (d.text !== AFTER_ASK_CARRY_ON && d.text !== OVERRIDE_AFTER_ASK_CARRY_ON) {
          wrong.push(`${id}: carry-on ${d.commandId} used unexpected text "${d.text}"`);
        }
      }
    }
    for (const askRun of runs) {
      if (!askRun.message.startsWith("broam:need:") || askRun.startedAt === null) continue;
      const askIdx = runs.indexOf(askRun);
      const later = runs.slice(askIdx + 1);
      const carriedOn = later.some((r) => r.message.startsWith("broam:asked:") && r.startedAt !== null);
      if (carriedOn) hit.carriedOn++;
      // Skip the missing-carry-on failure check for questions invalidated by a later workspace removal or measured-only toggle.
      const matchingPress = acceptedQuestions.find((q) => q.threadId === id && q.messageId === askRun.message);
      if (rejoinedOnce || matchingPress?.invalidated) continue;
      const supersededByUser = later.some(
        (r) =>
          isPersonMessage(
            { id: r.id, message: r.message, createdBy: r.createdBy ?? "user", scheduledTaskId: r.scheduledTaskId ?? null, ...(r.isWake === true ? { isWake: true } : {}) },
            threadStarts,
          ) &&
          r.askedAt > askRun.startedAt! &&
          (r.startedAt !== null || r.failure !== undefined),
      );
      if (!supersededByUser && !carriedOn) {
        wrong.push(`${id}: owed question run ${askRun.id} (${askRun.message}) never carried on and was not superseded by a newer person message`);
      }
    }
  }

  // 4. PR #51 Invariant B: every accepted press (question, move, grant) was served or superseded by a later run/removal/measured-only/freeing.
  for (const q of acceptedQuestions) {
    if (q.invalidated) continue;
    const dispatched = desk.dispatched.slice(q.atDisp).some((d) => d.threadId === q.threadId && d.messageId === q.messageId);
    const laterRun = desk.runs(q.threadId).slice(q.atRuns).some((r) => r.endedAt !== null && r.status !== "cancelled");
    if (!dispatched && !laterRun) {
      wrong.push(`${q.threadId}: accepted need.ask ${q.changeId} neither dispatched nor superseded by a later run`);
    }
  }
  for (const m of acceptedMoves) {
    if (m.invalidated) continue;
    const dispatched = desk.dispatched.slice(m.atDisp).some((d) => d.threadId === m.threadId && (d.commandId.startsWith(`broam:move:${m.changeId}:`) || (d.commandId.startsWith("broam:asked:") && d.modelSelection?.instanceId === m.toInstance)));
    const laterRun = desk.runs(m.threadId).slice(m.atRuns).some((r) => r.endedAt !== null && r.status !== "cancelled");
    if (!dispatched && !laterRun) {
      wrong.push(`${m.threadId}: accepted thread.move ${m.changeId} neither dispatched nor superseded by a later run`);
    }
  }
  for (const g of acceptedGrants) {
    if (!g.forHeld || g.invalidated || g.withdrawn) continue;
    const dispatched = desk.dispatched.slice(g.atDisp).some((d) => d.threadId === g.threadId);
    const laterRun = desk.runs(g.threadId).slice(g.atRuns).some((r) => r.status !== "queued");
    if (!dispatched && !laterRun) {
      wrong.push(`${g.threadId}: accepted override.grant ${g.overrideId} neither dispatched nor followed by a run`);
    }
  }

  // 5. PR #52 Invariant: nothing begun twice (start messages, held-run continuations, or broam:asked:<n> carry-ons).
  for (const s of starts.values()) {
    if (s.admitted === null || s.admitted.dispatch !== "caller" || !openedThreads.has(s.admitted["thread-id"])) continue;
    const matchingRuns = desk.runs(s.admitted["thread-id"]).filter((r) => r.message === s.admitted!["message-id"]);
    if (matchingRuns.length > 1) wrong.push(`start ${s.id} message ${s.admitted["message-id"]} created ${matchingRuns.length} runs`);
  }
  for (const id of openedThreads) {
    const distinct = [...new Map(desk.dispatched.filter(({ threadId, commandId }) => threadId === id && commandId.startsWith("broam:")).map((d) => [d.commandId, d])).values()];
    const byTargetRun = new Map<string, string[]>();
    for (const { commandId } of distinct) {
      const run = /^broam:(?:resume|message|auto-move|queue):(.+?)(?::msg)?$/u.exec(commandId)?.[1] ?? /^broam:(?:move|override):[^:]+:(.+?)(?::msg)?$/u.exec(commandId)?.[1];
      if (run === undefined) continue;
      byTargetRun.getOrInsertComputed(run, () => []).push(commandId);
    }
    for (const [run, commands] of byTargetRun) {
      const accepted = commands.filter((cmd) => desk.commands.get(cmd) === null);
      if (accepted.length > 1) wrong.push(`${id} went on twice after ${run}: ${accepted.join(", ")}`);
    }
    const askedAccepted = new Map<string, number>();
    for (const { commandId } of distinct) {
      if (commandId.startsWith("broam:asked:") && desk.commands.get(commandId) === null) {
        askedAccepted.set(commandId, (askedAccepted.get(commandId) ?? 0) + 1);
      }
    }
    for (const [cmd, count] of askedAccepted) {
      if (count > 1) wrong.push(`${id}: carry-on ${cmd} accepted ${count} times`);
    }
    const halfStopped = desk.runs(id).filter(({ hasWorked, status, message }) => hasWorked && status !== "completed" && !message.startsWith("broam:need:"));
    if (halfStopped.length > 0) wrong.push(`${id}: a turn that had begun was stopped in its middle (${halfStopped.map((r) => r.id).join(", ")})`);
  }

  // 6. Clean TurnStore invariants after halting: no lingering waits, no lingering asked/owed questions, no never-begun run_spans, and no start bound to a broam: need/asked message!
  await serving.halt();
  const ts = serving.turns();
  try {
    assert.deepEqual(ts.waits(), [], `lingering waits after combined play:\n${story.join("\n")}`);
    const openQuestions = ts.questions().filter((q) => q.state !== "gone");
    assert.deepEqual(openQuestions, [], `lingering non-gone questions after combined play:\n${story.join("\n")}`);
    for (const s of starts.values()) {
      const row = ts.start(s.id);
      if (row !== null && row.messageId !== null && row.messageId.startsWith("broam:")) {
        wrong.push(`start ${s.id} was illegally bound to Broam follow-up message ${row.messageId}`);
      }
      if (row !== null && row.runId !== null && row.threadId !== null && openedThreads.has(row.threadId)) {
        const matchedRun = desk.runs(row.threadId).find((r) => r.id === row.runId);
        if (matchedRun !== undefined && matchedRun.message.startsWith("broam:")) {
          wrong.push(`start ${s.id} was illegally bound to Broam follow-up run ${matchedRun.id} (${matchedRun.message})`);
        }
      }
    }
    for (const prep of cancelledPreps) {
      const row = ts.start(prep.startId);
      if (row !== null && row.runId !== null) wrong.push(`cancelled prep start ${prep.startId} unexpectedly got runId=${row.runId}`);
      if (ts.runSpansOfThread(box.id, prep.threadId).some(({ run }) => run === prep.runId)) {
        wrong.push(`cancelled prep run ${prep.runId} across restart created a run_span`);
      }
    }
    for (const check of slowBoundaryChecks) {
      if (rejoinedOnce) continue;
      const row = ts.start(check.startId);
      if (row !== null && (row.runEndedAt === null || row.runEndedAt < check.boundary || row.runEndedAt < check.completedAt)) {
        wrong.push(`slow boundary read (${check.threadId}) wrote start ${check.startId} runEndedAt=${row.runEndedAt} (expected >= ${Math.max(check.boundary, check.completedAt)}, readStartedAt=${check.readStartedAt})`);
      }
      const sp = ts.runSpansOfThread(box.id, check.threadId).find(({ run }) => run === check.runId);
      if (sp !== undefined && (sp.endedAt === null || sp.endedAt < check.boundary || sp.endedAt < check.completedAt)) {
        wrong.push(`slow boundary read (${check.threadId}) wrote run_span ${check.runId} endedAt=${sp.endedAt} (expected >= ${Math.max(check.boundary, check.completedAt)}, readStartedAt=${check.readStartedAt})`);
      }
    }
    const spanByRun = new Map(ts.runSpans().map((one) => [one.run, one]));
    for (const sp of spanByRun.values()) {
      if (sp.endedAt !== null && sp.endedAt < sp.beganAt) {
        wrong.push(`run_span ${sp.run} on ${sp.thread} has endedAt=${sp.endedAt} < beganAt=${sp.beganAt}`);
      }
    }
    for (const id of openedThreads) {
      const spans = new Set(ts.runSpansOfThread(box.id, id).map(({ run }) => run));
      for (const r of desk.runs(id)) {
        if (r.startedAt === null && spans.has(r.id)) {
          wrong.push(`never-begun run ${r.id} (status=${r.status}) on ${id} created a run_span`);
        }
        // PR #52 Round 7 r5093613330 invariant: every hook-admitted question run must have kind="asked", non-null needNumber,
        // and non-null needAdmittedAt regardless of whether a look came before or after its hook; non-admitted ones must have needAdmittedAt=null.
        if (r.message.startsWith("broam:need:") && r.startedAt !== null && !rejoinedOnce) {
          const dec = ts.decided(box.id, r.id);
          const sp = spanByRun.get(r.id);
          if (dec?.decision === "asked") {
            if (sp === undefined || sp.kind !== "asked" || sp.needNumber == null || sp.needAdmittedAt == null) {
              wrong.push(`${id}: hook-admitted question run ${r.id} has wrong run_span ${JSON.stringify(sp)} (order=${lookOrderByRun.get(r.id) ?? "none"})`);
            }
          } else if (sp !== undefined && sp.needAdmittedAt != null) {
            wrong.push(`${id}: non-admitted question run ${r.id} illegally received needAdmittedAt=${sp.needAdmittedAt}`);
          }
        }
      }
    }
  } finally {
    ts.close();
  }

  // 7. Round 6 r5093405326 randomized oracle check: late markNeedRun / recordNeedAnswer + late span ends between two counts never change an interval's reserve payment.
  {
    const cStore = new Store(null);
    const cTurns = new TurnStore(null);
    try {
      const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
      const limit = { provider: "claude" as const, account: "acc-1", window: "7d", length: WEEK };
      const resetsAt = MONDAY + WEEK;
      const askOffset = 5 + Math.floor(random() * 60);
      const ordOffset = 20 + Math.floor(random() * 120);
      const nowEnd = MONDAY + INTERVAL;
      cStore.join({ workspace: "env-r6", name: "env-r6", address: "http://env-r6", clients: ["c1"], token: "tok", session: "s" }, MONDAY);
      cStore.saveProjects([{ workspace: "env-r6", id: "shop", name: "Shop" }]);
      cStore.saveThreads([{ workspace: "env-r6", id: "t1", project: "shop", title: "T1", parent: null, group: null, latestRun: "r1", latestRunAt: MONDAY }]);
      cStore.saveSessions("env-r6", "t1", "r1", ["s1"], MONDAY);
      cStore.beginAccount("claude", "acc-1", MONDAY);
      cStore.recordReadings([{ ...limit, at: MONDAY - 10, used: 0, resetsAt }], true, MONDAY - 10);
      cStore.recordReadings([{ ...limit, at: nowEnd - 10, used: 20, resetsAt }], true, nowEnd - 10);
      cStore.setState("started-at", MONDAY);
      cStore.setState("intervals-from", MONDAY);
      cStore.setState("intervals-to", nowEnd);
      cStore.addChange({ id: "c-lim", action: "shares.save", at: MONDAY, by, setsLimit: true, answer: {}, replaced: null });
      const press = cStore.addNeed({ changeId: `p-${seed}`, workspace: "env-r6", thread: "t1", heldRun: "h0", messageId: "m0", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: MONDAY + askOffset, by })!;
      // Record ONLY run_span at admission (with needNumber and needAdmittedAt) before counting; hold markNeedRun & recordNeedAnswer!
      cTurns.recordRunBegan("env-r6", "t1", "ask-1", MONDAY + askOffset, { provider: "claude", kind: "asked", needNumber: press.number, needAdmittedAt: MONDAY + askOffset, beganMs: (MONDAY + askOffset) * 1000 });
      cTurns.recordRunBegan("env-r6", "t1", "ord-1", MONDAY + ordOffset, { provider: "claude", kind: "ordinary", beganMs: (MONDAY + ordOffset) * 1000 });
      cStore.recordInterval({ start: MONDAY, usage: [{ account: "acc-1", client: "c1", session: "s1", provider: "claude", model: "claude-opus-5-6", requests: 4, tokens: 4000, price: 200, unpricedTokens: 0 }] });
      const cBudgets = new Budgets(cStore);
      const cLabels = new Labels(cStore, () => cBudgets.now().covers, () => nowEnd);
      const cCounting = new Counting(cStore, { budgets: cBudgets, held: () => [], runSpans: () => cTurns.runSpans() });
      const cPools = new Pools(cStore, { intervals: async () => ({ next: nowEnd, intervals: [] }), accounts: async () => [] }, [], purposesOf(cStore, cLabels), cCounting, () => nowEnd);
      cPools.pass();
      const firstPaid = cStore.paidBack(limit).filter(({ interval }) => interval === MONDAY);
      const firstCounted = cStore.counted(limit).find(({ interval }) => interval === MONDAY);
      const expectedAskMs = (INTERVAL - askOffset) * 1000;
      const expectedOrdMs = (INTERVAL - ordOffset) * 1000;
      const expectedPct = 20 * (expectedAskMs / (expectedAskMs + expectedOrdMs));
      if (firstPaid.length !== 1 || firstPaid[0]!.allowance !== `need-${press.number}` || Math.abs(firstPaid[0]!.percent - expectedPct) > 0.05) {
        wrong.push(`late-history recount pass 1 mismatch: expected ${expectedPct.toFixed(3)}, got ${JSON.stringify(firstPaid)}`);
      }
      // Now deliver late markNeedRun, recordNeedAnswer, and late run_span ends AFTER the interval ended, then recount!
      cStore.markNeedRun(press.number, "ask-1", MONDAY + askOffset);
      cStore.recordNeedAnswer(press.number, "ask-1", MONDAY + askOffset, nowEnd + 15, { kind: "none" });
      cTurns.recordRunEnded("env-r6", "t1", "ask-1", nowEnd + 15, (MONDAY + askOffset + 10) * 1000);
      cTurns.recordRunEnded("env-r6", "t1", "ord-1", nowEnd + 20, (MONDAY + ordOffset + 20) * 1000);
      cStore.uncountFrom(limit, MONDAY);
      cStore.setReached(limit, MONDAY);
      cPools.pass();
      const secondPaid = cStore.paidBack(limit).filter(({ interval }) => interval === MONDAY);
      const secondCounted = cStore.counted(limit).find(({ interval }) => interval === MONDAY);
      assert.deepEqual(secondPaid, firstPaid, "late worker history must not change interval reserve payment");
      assert.deepEqual(secondCounted, firstCounted, "late worker history must not change counted interval");
      hit.lateHistoryRecount++;
    } finally {
      cTurns.close();
      cStore.close();
    }
  }
  assert.deepEqual(wrong, [], `combined oracle violations:\n${wrong.join("\n")}\nStory:\n${story.join("\n")}`);
}
