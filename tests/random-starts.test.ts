import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AdmittedDelegation, AdmittedStart, ErrorAnswer, StartAnswer, StartId, StartRequest } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { TurnStore } from "../src/store/turn-store.ts";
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
    test(`manual-clock room, lending, and reservation oracle (sequence ${seed})`, () => playManual(randomOf(seed * 31 + 7)));
  }
});

suite("random live play of starts with people's turns, held threads, overrides, moves, restarts, lost answers, and removals", { concurrency: 4 }, () => {
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    test(`live holding, delegation, moves, and settlement oracle (sequence ${seed})`, Holding.with((broam, desk) => playLive(randomOf(seed * 97 + 13), broam, desk)));
  }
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

async function playManual(random: Random): Promise<void> {
  const one = <Value>(...items: readonly Value[]): Value => items[Math.floor(random() * items.length)]!;
  const startAt = MONDAY + 5 * DAY + 12 * HOUR;
  let resetsAt = MONDAY + WEEK;
  const srv = await Serving.start(false, (s) => {
    s.clock.now = startAt;
    s.xolotl.availableFrom = startAt;
    for (const provider of ["claude", "codex"] as const) {
      s.xolotl.reads.push({ at: startAt - 60, provider, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
    }
  });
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
        "new-start", "new-start", "reused-thread-start", "concurrent-pair", "repeat-start", "poll-waiting",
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
        const unbegun = [...starts.values()].filter((s) => !s.withdrawn && s.admitted !== null && s.begunAt === null && srv.clock.now < (s.admittedAt ?? 0) + 10 * MINUTE);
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

async function playLive(random: Random, broam: Holding, desk: Desk): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...items: readonly Value[]): Value => items[Math.floor(random() * items.length)]!;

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
  };

  const restoreWorkspace = async (): Promise<void> => {
    if (removedChangeId === null) return;
    const undone = await serving.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
    if (undone.result === undefined) {
      calm();
      await broam.rejoin();
      await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: box.id }] });
      // Rejoin forgets prior starts of the workspace and resets held to true.
      for (const s of starts.values()) s.withdrawn = true;
      isMeasuredOnly = false;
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
      if (random() < 0.3) box.disconnect();
    } else if (step === "restart") {
      await serving.halt();
      await serving.restart();
      await until(() => box.isFollowed);
    }
    await sleep(one(0, 15, 45));
  }

  // Calm everything, flush any delayed shell updates, restore workspace, open every provider on both budgets, and verify nothing is stuck or begun twice!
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

  // Every thread (person + orchestrator + started + delegated) must finish idle with no lingering usage_limit failure or held state!
  await until(async () => {
    const allIds = [...openedThreads];
    const idle = allIds.every((id) => desk.runs(id).every(({ status }) => status !== "running" && status !== "queued"));
    const clear = allIds.every((id) => latestExecuted(desk.runs(id))?.failure === undefined);
    const held = (await broam.heldNames()).length === 0;
    return idle && clear && held && holds.held.length === 0;
  }, 20_000).catch((err: unknown) => {
    const summary = [...openedThreads].map((id) => `${id}: ${desk.story(id).join(",")} (${desk.model(id).instance})`).join("\n");
    assert.fail(`Did not settle: ${(err as Error).message}\n${summary}\nStory:\n${story.join("\n")}`);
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
