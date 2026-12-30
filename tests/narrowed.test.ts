import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AdmittedStart, GateList, StartAnswer, StartRequest, TurnAnswer, WaitingStart } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import type { Dispatched } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const CLAUDE_MODEL = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const CODEX_MODEL = { "provider-instance": "codex", model: "gpt-6.2-sol" } as const;

const askStart = (srv: Serving, body: StartRequest): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("POST", "/v1/starts", body);

const readStart = (srv: Serving, id: string, wait?: number): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("GET", "/v1/starts/{start}", undefined, { start: id }, 200, srv.token, wait === undefined ? "" : `?wait=${wait}`);

const deleteStart = (srv: Serving, id: string): Promise<void> =>
  srv.automation<void>("DELETE", "/v1/starts/{start}", undefined, { start: id }, 204);

const gatesOf = (srv: Serving): Promise<GateList> =>
  srv.automation<GateList>("GET", "/v1/gates");

const gate = (all: GateList, budget: string, pool: string) =>
  all.gates.find((one) => one.budget === budget && one.pool === pool)!;

/**
 * Sets up a half-week Claude + Codex environment where `storefront` (40%), `billing` (30%), `unassigned` (20%),
 * reserve 10% (`ceiling = 90%`), with `before`% used before Broam began measuring plus `storefront` at 30% (+10 ahead),
 * `billing` at 18% (+3 ahead), and `unassigned` at 5% (-5 behind) on Claude (0 on Codex).
 * With `before = 15`: `withoutLoans = 15 + 40 + 30 + 10 = 95 > 92` -> `storefront` narrows (`95 - 10 = 85 <= 90`),
 * `billing` and `unassigned` stay open!
 */
async function setupNarrowed(srv: Serving, before = 15): Promise<void> {
  const half = MONDAY + 3.5 * DAY;
  const resetsAt = MONDAY + WEEK;
  srv.clock.now = MONDAY + DAY;
  srv.xolotl.availableFrom = MONDAY + DAY;
  srv.xolotl.reads.push({ at: MONDAY + DAY - MINUTE, provider: "claude", windows: [{ name: "7d", used: before, resetsAt, length: WEEK }] });
  srv.xolotl.reads.push({ at: MONDAY + DAY - MINUTE, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
  await srv.broam.look();

  await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [] } });
  await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
  await srv.change("lending.save", { budget: "storefront", lends: false });
  await srv.change("lending.save", { budget: "billing", lends: false });
  await srv.change("lending.save", { budget: "unassigned", lends: false });

  // Create one thread per budget so measured intervals attribute cleanly to each budget.
  for (const [id, owner] of [["t-sf", "storefront"], ["t-bill", "billing"], ["t-un", null]] as const) {
    await srv.thread(id, { conversations: [{ driver: "claudeAgent", id }] });
    if (owner !== null) await srv.automation("PUT", "/v1/threads/{thread}/label", { owner }, { thread: id });
  }

  // Log 4 intervals leading up to half-week so workPerPercent = 10 is learned cleanly on top of `before`%.
  const entries = [
    { thread: "t-sf", percent: 30 },
    { thread: "t-bill", percent: 18 },
    { thread: "t-un", percent: 5 },
  ];
  const from = half - 4 * INTERVAL;
  for (let i = 0; i < 4; i++) {
    const start = from + i * INTERVAL;
    for (const entry of entries) {
      srv.xolotl.log.push({
        at: start + 10,
        client: "agents/build-box",
        provider: "claude",
        session: sessionDigest("claude-code", entry.thread),
        model: "claude-opus-5-6",
        price: (entry.percent / 4) * 10,
      });
    }
    const stepUsed = Math.round((before + (53 * (i + 1)) / 4) * 10) / 10;
    srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used: stepUsed, resetsAt, length: WEEK }] });
    srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
  }
  srv.clock.now = half;
  await srv.broam.look();
  await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
}

/** Sets a Claude run in T3 Code and asks Broam's turn hook for it. */
async function askTurn(
  srv: Serving,
  thread: string,
  runId: string,
  opts: {
    readonly message?: string;
    readonly owner?: string;
    readonly createdBy?: "user" | "agent" | "system";
    readonly scheduledTaskId?: string | null;
    readonly isWake?: boolean;
    readonly agent?: "claude-code" | "codex" | "antigravity";
    readonly model?: string;
    readonly prevRuns?: readonly { readonly id: string; readonly status: "completed" | "failed"; readonly message?: string; readonly createdBy?: "user" | "agent" | "system"; readonly scheduledTaskId?: string | null }[];
  } = {},
): Promise<TurnAnswer> {
  const agent = opts.agent ?? "claude-code";
  const driver = agent === "codex" ? "codex" : agent === "antigravity" ? "antigravity" : "claudeAgent";
  const model = opts.model ?? (agent === "codex" ? "gpt-6.2-sol" : agent === "antigravity" ? "gemini-3.8-flash" : "claude-opus-5-6");
  const conv = `conv-${thread}`;
  const nowSec = srv.clock.now;
  const prior = (opts.prevRuns ?? []).map((r, i) => ({
    id: r.id,
    status: r.status,
    askedAt: nowSec - (opts.prevRuns!.length - i + 1) * 60,
    startedAt: nowSec - (opts.prevRuns!.length - i + 1) * 60,
    endedAt: nowSec - (opts.prevRuns!.length - i) * 60,
    model: { instance: driver, model },
    conversation: conv,
    message: r.message ?? `msg-${r.id}`,
    ...(r.createdBy === undefined ? {} : { createdBy: r.createdBy }),
    ...(r.scheduledTaskId == null ? {} : { scheduledTaskId: r.scheduledTaskId }),
  }));
  const current = {
    id: runId,
    status: "running" as const,
    askedAt: nowSec,
    startedAt: nowSec,
    endedAt: null,
    model: { instance: driver, model },
    conversation: conv,
    message: opts.message ?? `msg-${runId}`,
    ...(opts.createdBy === undefined ? {} : { createdBy: opts.createdBy }),
    ...(opts.scheduledTaskId == null ? {} : { scheduledTaskId: opts.scheduledTaskId }),
    ...(opts.isWake === true ? { isWake: true } : {}),
  };
  if (opts.owner !== undefined) {
    srv.box.setThread({
      id: thread,
      project: "shop",
      title: thread,
      model: { instance: driver, model },
      ranAt: nowSec,
      conversations: [{ driver, id: conv }],
      runs: prior,
    });
    await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: opts.owner }, { thread });
  }
  srv.box.setThread({
    id: thread,
    project: "shop",
    title: thread,
    model: { instance: driver, model },
    ranAt: nowSec,
    conversations: [{ driver, id: conv }],
    runs: [...prior, current],
  });
  return srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": agent, conversation: conv, thread, model, "waits-for": 1500 });
}

suite("narrowed gates end to end", () => {
  test("two concurrent starts for a narrowed gate get one place; person passes freely; run end immediately admits waiter before interval count; withdraw and 10m expiry free place", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      const gates = await gatesOf(srv);
      assert.equal(gate(gates, "storefront", "claude/7d").state, "narrowed");
      assert.equal(gate(gates, "storefront", "claude/7d").reopens, null);
      assert.equal(gate(gates, "storefront", "claude/7d").reasons[0]!.kind, "narrowed");
      assert.equal(gate(gates, "billing", "claude/7d").state, "open");

      // Two concurrent starts for narrowed storefront on Claude: exactly one admitted, one waits with kind "narrowed".
      const [a1, a2] = await Promise.all([
        askStart(srv, { "request-id": "nar-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }),
        askStart(srv, { "request-id": "nar-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }),
      ]);
      const admitted = [a1, a2].filter((one): one is AdmittedStart => one.status === "admitted");
      const waiting = [a1, a2].filter((one): one is WaitingStart => one.status === "waiting");
      assert.equal(admitted.length, 1);
      assert.equal(waiting.length, 1);
      assert.equal(waiting[0]!.reasons[0]!.kind, "narrowed");

      // A person's turn in storefront passes freely while the narrowed place is held by admitted[0].
      const personTurn = await askTurn(srv, "person-1", "r-person", { owner: "storefront", createdBy: "user" });
      assert.equal(personTurn.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 0, "person turn is never held by a narrowed gate");

      // Admitted start's own run passes freely through its hook.
      const ownTurn = await askTurn(srv, admitted[0]!["thread-id"], "r-s1", { message: admitted[0]!["message-id"] });
      assert.equal(ownTurn.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 0, "own start run is admitted on its own narrowed place");

      // Long-poll the waiting start, then end r-s1 in T3 Code WITHOUT counting any new interval -> waiter wakes and admits immediately!
      const poll = readStart(srv, waiting[0]!.start, 5);
      await sleep(30);
      const t1 = srv.box.threads.get(admitted[0]!["thread-id"])!;
      srv.box.setThread({
        ...t1,
        runs: [{ ...t1.runs![0]!, status: "completed", endedAt: srv.clock.now + 1 }],
      });
      const woke = (await poll) as AdmittedStart;
      assert.equal(woke.status, "admitted", "ending first run immediately frees the narrowed place before interval counting");

      // Queue a third start behind woke (unbegun), then DELETE woke -> third admits immediately!
      const a3 = (await askStart(srv, { "request-id": "nar-3", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a3.status, "waiting");
      assert.equal(a3.reasons[0]!.kind, "narrowed");
      await deleteStart(srv, woke.start);
      const woke3 = (await readStart(srv, a3.start, 0)) as AdmittedStart;
      assert.equal(woke3.status, "admitted", "withdrawing unbegun start frees the narrowed place");

      // Queue a fourth start behind woke3 (unbegun), advance 10 minutes without woke3 beginning -> fourth admits!
      const a4 = (await askStart(srv, { "request-id": "nar-4", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a4.status, "waiting");
      srv.clock.now += 10 * MINUTE;
      const woke4 = (await readStart(srv, a4.start, 0)) as AdmittedStart;
      assert.equal(woke4.status, "admitted", "10-minute expiry of unbegun start frees the narrowed place");
    } finally {
      await srv.stop();
    }
  });

  test("persists narrowed hysteresis across restart and widens when forecast returns to reserve or week resets", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      assert.equal(gate(await gatesOf(srv), "storefront", "claude/7d").state, "narrowed");

      // Admit S1 and begin its run so it holds the narrowed place across the 24h advance and restart.
      const s1 = (await askStart(srv, { "request-id": "hys-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      assert.equal((await askTurn(srv, s1["thread-id"], "r-hys-1", { message: s1["message-id"] })).action, "begin");

      // Lower forecast into hysteresis band (between 90 and 92) by advancing time with zero use so unassigned's forecast shrinks.
      const resetsAt = MONDAY + WEEK;
      srv.clock.now += 24 * HOUR;
      srv.xolotl.reads.push({ at: srv.clock.now - 60, provider: "claude", windows: [{ name: "7d", used: 68, resetsAt, length: WEEK }] });
      await srv.broam.look();

      // Restart Broam and confirm narrowed state AND S1's running narrowed place both survive!
      await srv.restart();
      const afterRestart = await gatesOf(srv);
      assert.equal(gate(afterRestart, "storefront", "claude/7d").state, "narrowed", "narrowed hysteresis survives restart");
      const s2 = (await askStart(srv, { "request-id": "hys-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");
      assert.equal(s2.reasons[0]!.kind, "narrowed", "S1's active run still holds the narrowed place across restart");

      // Advance past the weekly reset -> gate opens immediately by asTimePasses and S2 admits!
      srv.clock.now = resetsAt + 10;
      const afterReset = await gatesOf(srv);
      assert.equal(gate(afterReset, "storefront", "claude/7d").state, "open", "weekly reset widens narrowed gate");
      const s2Admitted = (await readStart(srv, s2.start, 0)) as AdmittedStart;
      assert.equal(s2Admitted.status, "admitted");
    } finally {
      await srv.stop();
    }
  });

  test("unstarted automation runs (scheduled task, agent-authored, automation wake) and held automated threads share the single narrowed place while persons pass", async () => {
    const srv = await Serving.start(false);
    const dispatches: Dispatched[] = [];
    srv.box.onDispatch = (sent) => (dispatches.push(sent), null);
    try {
      await setupNarrowed(srv, 15);

      // 1. T3 Code scheduled task begins without a start and takes storefront's narrowed place.
      const sched1 = await askTurn(srv, "sched-1", "r-sched-1", { owner: "storefront", scheduledTaskId: "task-nightly" });
      assert.equal(sched1.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 0);

      // 2. A POST /v1/starts now waits behind sched-1!
      const s1 = (await askStart(srv, { "request-id": "behind-sched", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s1.status, "waiting");
      assert.equal(s1.reasons[0]!.kind, "narrowed");

      // 3. A second scheduled task (Claude Code) is held by Xolotl with narrowed reason, AND stays held across refresh/review!
      const sched2 = await askTurn(srv, "sched-2", "r-sched-2", { owner: "storefront", scheduledTaskId: "task-nightly-2" });
      assert.equal(sched2.action, "begin");
      assert.deepEqual(srv.xolotl.holds.held, [sessionDigest("claude-code", "conv-sched-2")], "second scheduled task gets held in Xolotl");
      // Mark sched-2 as failed on usage limit (simulating Xolotl refusal) and run a pass/review: hold MUST stay up!
      const t2 = srv.box.threads.get("sched-2")!;
      srv.box.setThread({
        ...t2,
        runs: [{ ...t2.runs![0]!, status: "failed", endedAt: srv.clock.now + 1, failure: { class: "usage_limit", message: "Another automated run holds Storefront's one place on Claude's week", resetsAt: MONDAY + WEEK } }],
      });
      await srv.broam.look();
      assert.equal(srv.xolotl.holds.held.length, 1, "review must keep narrowed automation hold up while sched-1 runs");

      // 4. A person's turn passes freely without taking or being blocked by a narrowed place!
      const personTurn = await askTurn(srv, "person-2", "r-p2", { owner: "storefront", createdBy: "user" });
      assert.equal(personTurn.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 1, "person turn adds no hold");

      // 5. A wake following an agent-authored run inherits automation and is held on the narrowed gate!
      const wakeAuto = await askTurn(srv, "wake-auto", "r-wake-2", {
        owner: "storefront",
        isWake: true,
        prevRuns: [{ id: "r-wake-1", status: "completed", createdBy: "agent" }],
      });
      assert.equal(wakeAuto.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 2, "wake of an agent-authored run is held on narrowed gate");

      // 6. End sched-1 -> s1 (waiting start) is admitted AND takes the freed narrowed place, keeping sched-2 held until s1 ends!
      const t1 = srv.box.threads.get("sched-1")!;
      srv.box.setThread({
        ...t1,
        runs: [{ ...t1.runs![0]!, status: "completed", endedAt: srv.clock.now + 2 }],
      });
      await until(async () => (await readStart(srv, s1.start, 0)).status === "admitted");
      const s1Done = (await readStart(srv, s1.start, 0)) as AdmittedStart;
      assert.equal(s1Done.status, "admitted", "ending scheduled task immediately admits waiting start");
      assert.equal(dispatches.some((d) => d.threadId === "sched-2"), false, "sched-2 still waits while s1 holds the narrowed place");

      // Withdraw s1 (unbegun) -> now held automated thread sched-2 is continued by Broam!
      await deleteStart(srv, s1Done.start);
      await until(() => dispatches.some((d) => d.threadId === "sched-2"));
      assert.ok(dispatches.some((d) => d.threadId === "sched-2"), "held automated thread continues once narrowed place is free");
    } finally {
      await srv.stop();
    }
  });

  test("override, ready release, and multi-provider routing pass or route around an occupied narrowed gate", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      // Take the one narrowed place on Claude for storefront.
      const s1 = (await askStart(srv, { "request-id": "route-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");

      // 1. Multi-provider start shifts to open Codex instead of waiting on occupied narrowed Claude.
      const multi = (await askStart(srv, { "request-id": "route-multi", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL, CODEX_MODEL] })) as AdmittedStart;
      assert.equal(multi.status, "admitted");
      assert.equal(multi.model["provider-instance"], "codex", "routes around occupied narrowed Claude to open Codex");

      // 2. Ready release (launch-id) passes the narrowed gate on Claude.
      srv.launch = (id) => (id === "launch-nar" ? { id, owner: "storefront", workflow: null, providers: ["claude"], openPools: new Set(["claude/7d"]) } : null);
      const ready = (await askStart(srv, { "request-id": "route-ready", owner: "storefront", "work-type": "building", "launch-id": "launch-nar", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(ready.status, "admitted");
      assert.equal(ready.model["provider-instance"], "claudeAgent", "ready release passes narrowed gate");

      // 3. Delegated start under an overridden parent thread passes the narrowed gate on Claude.
      await srv.thread("orch", { conversations: [{ driver: "claudeAgent", id: "conv-orch" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "orch" });
      await srv.change("override.grant", {
        thread: { workspace: srv.box.id, thread: "orch" },
        "provider-instance": "claudeAgent",
        model: "claude-opus-5-6",
        amount: 3,
      });
      const del = await askStart(srv, { "request-id": "route-del", owner: "storefront", "work-type": "building", "for-thread": "orch", delegated: true, models: [CLAUDE_MODEL] });
      assert.equal(del.status, "admitted", "override on for-thread passes narrowed gate for delegated start");
    } finally {
      await srv.stop();
    }
  });

  test("an automated run begun while open holds the narrowed place once the gate narrows, and a held multi-provider automated thread moves around a narrowed gate", async () => {
    const srv = await Serving.start(false);
    const dispatches: Dispatched[] = [];
    srv.box.onDispatch = (sent) => (dispatches.push(sent), null);
    try {
      // Start open (before = 0 -> withoutLoans = 80 <= 92).
      await setupNarrowed(srv, 0);
      assert.equal(gate(await gatesOf(srv), "storefront", "claude/7d").state, "open");

      // Admit S1 while open and begin its run.
      const s1 = (await askStart(srv, { "request-id": "open-then-narrow-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      assert.equal((await askTurn(srv, s1["thread-id"], "r-otn-1", { message: s1["message-id"] })).action, "begin");

      // Add outside usage (15% reading jump with no Xolotl log -> outside = 15%, heading ~30% -> withoutLoans > 92) so storefront narrows while r-otn-1 is still running!
      const resetsAt = MONDAY + WEEK;
      srv.clock.now += INTERVAL;
      srv.xolotl.reads.push({ at: srv.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 68, resetsAt, length: WEEK }] });
      await srv.broam.look();
      assert.equal(gate(await gatesOf(srv), "storefront", "claude/7d").state, "narrowed");

      // Now S2 arrives -> blocked because S1's already-running run holds storefront's one place!
      const s2 = (await askStart(srv, { "request-id": "open-then-narrow-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");
      assert.equal(s2.reasons[0]!.kind, "narrowed");

      // Also test a held automated thread whose start listed [Claude, Codex] blocked by narrowed on Claude -> automatically moves to open Codex!
      srv.broam.recordStart(srv.box.id, "multi-held", [{ instance: "claudeAgent", model: "claude-opus-5-6" }, { instance: "codex", model: "gpt-6.2-sol" }], ["msg-multi-1"]);
      const heldTurn = await askTurn(srv, "multi-held", "r-multi-1", { owner: "storefront", message: "msg-multi-1" });
      assert.equal(heldTurn.action, "begin");
      assert.ok(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-multi-held")), "multi-held blocked by narrowed on Claude");
      const tm = srv.box.threads.get("multi-held")!;
      srv.box.setThread({
        ...tm,
        runs: [{ ...tm.runs![0]!, status: "failed", endedAt: srv.clock.now + 1, failure: { class: "usage_limit", message: "Another automated run holds Storefront's one place on Claude's week", resetsAt } }],
      });
      await until(() => dispatches.some((d) => d.threadId === "multi-held" && d.modelSelection?.instanceId === "codex"));
      const moved = dispatches.find((d) => d.threadId === "multi-held")!;
      assert.equal(moved.modelSelection?.instanceId, "codex", "held multi-provider automated thread moves around occupied narrowed Claude to open Codex");

      // Ending S1's run admits S2 immediately.
      const t1 = srv.box.threads.get(s1["thread-id"])!;
      srv.box.setThread({
        ...t1,
        runs: [{ ...t1.runs![0]!, status: "completed", endedAt: srv.clock.now + 2 }],
      });
      await until(async () => (await readStart(srv, s2.start, 0)).status === "admitted");
    } finally {
      await srv.stop();
    }
  });

  test("an archived unstarted automated thread keeps its narrowed place across snapshots, while deleting it via thread.removed frees the place", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      // Begin an unstarted scheduled-task run holding storefront's single narrowed place.
      assert.equal((await askTurn(srv, "t-sched-arch", "r-sa-1", { owner: "storefront", scheduledTaskId: "sched-arch" })).action, "begin");
      const waiter = (await askStart(srv, { "request-id": "after-arch-del", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(waiter.status, "waiting");

      // Archive t-sched-arch (live thread.updated + omitted from full snapshot) while r-sa-1 is still running -> narrowed place stays held!
      const sched = srv.box.threads.get("t-sched-arch")!;
      srv.box.setThread({ ...sched, isArchived: true });
      await srv.broam.look();
      await sleep(80);
      assert.equal((await readStart(srv, waiter.start, 0)).status, "waiting", "archiving active scheduled run must not free narrowed place");

      // Hold a long-poll on waiter, then actually delete t-sched-arch (server.read returns 404, thread.removed emitted) -> immediate wakeup admits waiter without waiting out the 10s poll!
      const waking = readStart(srv, waiter.start, 10);
      await sleep(30);
      const deletedAt = performance.now();
      srv.box.deleteThread("t-sched-arch");
      const woken = await waking;
      assert.equal(woken.status, "admitted", "deleting active unstarted automated thread wakes long-polling waiter immediately");
      assert.ok(performance.now() - deletedAt < 2000, "deleting active unstarted automated thread wakes long-polling waiter before poll expiry");
    } finally {
      await srv.stop();
    }
  });
});
