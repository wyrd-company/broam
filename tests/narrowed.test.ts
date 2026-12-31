import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AdmittedStart, GateList, StartAnswer, StartRequest, TurnAnswer, WaitingStart } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import { T3CodeStandIn, type Dispatched } from "./stand-ins/t3code.ts";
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
      assert.equal(waiting[0]!.reopens, null, "nobody knows when the run that holds the place ends");

      // So does a start that also names a model on a provider whose limit is reached, because the place can be free long before that resets.
      srv.xolotl.reads.push({ at: srv.clock.now, provider: "codex", windows: [{ name: "7d", used: 100, resetsAt: MONDAY + WEEK, length: WEEK }] });
      await srv.broam.look();
      const either = (await askStart(srv, { "request-id": "nar-either", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL, CODEX_MODEL] })) as WaitingStart;
      assert.deepEqual([either.status, either.reopens, either.reasons.map(({ kind }) => kind).includes("provider-limit")], ["waiting", null, true]);
      await deleteStart(srv, either.start);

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
      const [listed] = (await srv.person("overview", {}))["held-threads"];
      assert.deepEqual([listed?.thread.thread, listed?.state, listed?.reasons[0]?.kind, listed?.reopens], ["sched-2", "waiting", "narrowed", null], "the page lists it, with no time");

      // The thread itself says the same, and what a person can do about it. Its agent has nothing to be asked.
      const ref = { workspace: srv.box.id, thread: "sched-2" };
      const view = await srv.person("thread", { thread: ref });
      assert.deepEqual([view.state, view["held-run"], view.blocked?.reasons, view.blocked?.reopens, view.blocked?.ask], ["held", "r-sched-2", listed!.reasons, null, null]);
      assert.deepEqual(view.blocked?.override?.amounts, [1, 3, 5]);
      const checked = await srv.person("turn.check", { thread: ref, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
      assert.equal(checked.blocked, null, "a person's message to that thread goes");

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

  test("a person's override lets an automated thread go on while another run holds the place", async () => {
    const srv = await Serving.start(false);
    const dispatches: Dispatched[] = [];
    srv.box.onDispatch = (sent) => (dispatches.push(sent), null);
    try {
      await setupNarrowed(srv, 15);
      await askTurn(srv, "sched-1", "r-sched-1", { owner: "storefront", scheduledTaskId: "task-nightly" });
      await askTurn(srv, "sched-2", "r-sched-2", { owner: "storefront", scheduledTaskId: "task-nightly-2" });
      const t2 = srv.box.threads.get("sched-2")!;
      srv.box.setThread({ ...t2, runs: [{ ...t2.runs![0]!, status: "failed", endedAt: srv.clock.now + 1, failure: { class: "usage_limit", message: "Held", resetsAt: MONDAY + WEEK } }] });
      await srv.broam.look();
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "sched-2" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1, "held-run": "r-sched-2" });
      await until(() => dispatches.some((d) => d.threadId === "sched-2"));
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
      srv.launch = (id) => (id === "launch-nar" ? { id, owner: "storefront", workflow: null, providers: ["claude"], openPools: new Map([["claude/7d", "release-1"]]) } : null);
      const ready = (await askStart(srv, { "request-id": "route-ready", owner: "storefront", "work-type": "building", "launch-id": "launch-nar", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(ready.status, "admitted");
      assert.equal(ready.model["provider-instance"], "claudeAgent", "ready release passes narrowed gate");

      // A launch without a release there waits for one, whatever becomes of the place.
      srv.launch = (id) => (id === "launch-none" ? { id, owner: "storefront", workflow: null, providers: null, openPools: new Map([["codex/7d", "release-2"]]) } : null);
      const without = (await askStart(srv, { "request-id": "route-none", owner: "storefront", "work-type": "building", "launch-id": "launch-none", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.deepEqual([without.status, without.reopens, without.reasons.map(({ text }) => text)], ["waiting", null, ["Another automated run holds Storefront's one place on Claude's week", "No ready release is open on this provider right now"]]);
      await deleteStart(srv, s1.start);
      await deleteStart(srv, ready.start);
      const still = (await readStart(srv, without.start)) as WaitingStart;
      assert.deepEqual([still.status, still.reopens, still.reasons.map(({ text }) => text)], ["waiting", null, ["No ready release is open on this provider right now"]]);
      await deleteStart(srv, without.start);
      assert.equal((await askStart(srv, { "request-id": "route-again", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })).status, "admitted");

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

  test("Round 1 r5093120742: active run begun during Broam outage holds narrowed place before detail read and stays held for automation or wakes for person", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      // Cover a project under storefront so even brand-new threads created during an outage belong to storefront immediately on reconnect.
      await srv.thread("t-outage-seed", { project: "outage-proj", conversations: [] });
      await srv.change("budget.edit", {
        budget: "storefront",
        name: "Storefront",
        covers: [{ kind: "project", workspace: srv.box.id, project: "outage-proj" }],
      });

      // 1. Halt Broam, start an unhooked scheduled-task run during the outage, and gate its detail read on reconnect.
      await srv.halt();
      const gateAutoRead = Promise.withResolvers<void>();
      const autoReadStarted = Promise.withResolvers<void>();
      srv.box.onRead = (thread) => {
        if (thread === "t-outage-auto") {
          autoReadStarted.resolve();
          return gateAutoRead.promise;
        }
        return undefined;
      };
      srv.box.setThread({
        id: "t-outage-auto",
        project: "outage-proj",
        title: "outage-scheduled",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-outage-auto" }],
        runs: [{ id: "r-outage-auto", status: "running", askedAt: srv.clock.now, startedAt: srv.clock.now, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-outage-auto", message: "m-outage-auto", scheduledTaskId: "nightly-outage" }],
      });
      await srv.restart();
      await autoReadStarted.promise;

      // Before the detail read arrives, the unknown active run counts as taken on the narrowed gate!
      const s1 = (await askStart(srv, { "request-id": "outage-wait-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s1.status, "waiting");
      assert.equal(s1.reasons[0]!.kind, "narrowed", "active unknown run holds narrowed place before detail read completes");

      // Release detail read: Broam confirms scheduledTaskId -> automation -> place stays taken even across a second restart!
      gateAutoRead.resolve();
      await sleep(60);
      assert.equal((await readStart(srv, s1.start, 0)).status, "waiting", "confirmed automation run keeps narrowed place");

      srv.box.onRead = () => undefined;
      await srv.restart();
      assert.equal((await readStart(srv, s1.start, 0)).status, "waiting", "persisted automation run_span keeps narrowed place across restart");

      // End r-outage-auto -> s1 admits immediately!
      const tAuto = srv.box.threads.get("t-outage-auto")!;
      srv.box.setThread({
        ...tAuto,
        runs: [{ ...tAuto.runs![0]!, status: "completed", endedAt: srv.clock.now + 2 }],
      });
      await until(async () => (await readStart(srv, s1.start, 0)).status === "admitted");
      await deleteStart(srv, s1.start);

      // 2. Now start a PERSON's turn during an outage and gate its detail read on reconnect:
      //    place counts as taken before the read arrives, then immediately frees and wakes waiting start once person origin is confirmed!
      await srv.halt();
      const gatePersonRead = Promise.withResolvers<void>();
      const personReadStarted = Promise.withResolvers<void>();
      srv.box.onRead = (thread) => {
        if (thread === "t-outage-person") {
          personReadStarted.resolve();
          return gatePersonRead.promise;
        }
        return undefined;
      };
      srv.box.setThread({
        id: "t-outage-person",
        project: "outage-proj",
        title: "outage-person",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now + 5,
        conversations: [{ driver: "claudeAgent", id: "conv-outage-person" }],
        runs: [{ id: "r-outage-person", status: "running", askedAt: srv.clock.now + 5, startedAt: srv.clock.now + 5, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-outage-person", message: "m-outage-person", createdBy: "user" }],
      });
      await srv.restart();
      await personReadStarted.promise;

      const s2 = (await askStart(srv, { "request-id": "outage-wait-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");
      assert.equal(s2.reasons[0]!.kind, "narrowed", "unknown active run holds place until origin read returns");

      const poll2 = readStart(srv, s2.start, 5);
      await sleep(25);
      gatePersonRead.resolve();
      const woke2 = (await poll2) as AdmittedStart;
      assert.equal(woke2.status, "admitted", "confirming active run is a person's immediately frees narrowed place while person still runs");
    } finally {
      await srv.stop();
    }
  });

  test("Round 1 r5093127814: pending Broam continuation is keyed strictly by message ID across intervening person runs, hands off to its own run, and expires after 10m if unbegun", async () => {
    const srv = await Serving.start(false);
    const dispatches: Dispatched[] = [];
    srv.box.onDispatch = (sent) => (dispatches.push(sent), null);
    try {
      await setupNarrowed(srv, 15);
      // Take the one narrowed place with s1, then hold a scheduled-task run on t-msgkey.
      const s1 = (await askStart(srv, { "request-id": "msgkey-s1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      assert.equal((await askTurn(srv, "t-msgkey", "r-held-auto", { owner: "storefront", scheduledTaskId: "sched-msgkey" })).action, "begin");
      const tInit = srv.box.threads.get("t-msgkey")!;
      srv.box.setThread({
        ...tInit,
        runs: [{ ...tInit.runs![0]!, status: "failed", endedAt: srv.clock.now + 1, failure: { class: "usage_limit", message: "Another automated run holds Storefront's one place on Claude's week", resetsAt: MONDAY + WEEK } }],
      });
      await srv.broam.look();

      // Withdraw s1 -> Broam dispatches its continuation (pending_send keyed by dispatched.messageId), but T3 Code has not started it yet.
      await deleteStart(srv, s1.start);
      await until(() => dispatches.some((d) => d.threadId === "t-msgkey"));
      const sent = dispatches.find((d) => d.threadId === "t-msgkey")!;
      assert.ok(sent.messageId.length > 0);

      // An intervening person run starts AND finishes on t-msgkey before Broam's continuation begins.
      const heldRun = srv.box.threads.get("t-msgkey")!.runs![0]!;
      const personRun = {
        id: "r-person-between",
        status: "running" as const,
        askedAt: srv.clock.now + 2,
        startedAt: srv.clock.now + 2,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-t-msgkey",
        message: "msg-person-between",
        createdBy: "user" as const,
      };
      srv.box.setThread({ ...srv.box.threads.get("t-msgkey")!, runs: [heldRun, personRun] });
      assert.equal((await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-t-msgkey", thread: "t-msgkey", model: "claude-opus-5-6", "waits-for": 1500 })).action, "begin");
      const personDone = { ...personRun, status: "completed" as const, endedAt: srv.clock.now + 3 };
      srv.box.setThread({ ...srv.box.threads.get("t-msgkey")!, runs: [heldRun, personDone] });
      await sleep(60);

      // Intervening person run must NOT have stolen or freed pending_send! Second start must still wait.
      const s2 = (await askStart(srv, { "request-id": "msgkey-s2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");
      assert.equal(s2.reasons[0]!.kind, "narrowed", "unrelated person run must not steal or clear message-keyed pending send");

      // Now Broam's delayed continuation finally begins carrying sent.messageId -> passes hook on its own place and hands off to its run_span!
      const followRun = {
        id: "r-broam-follow",
        status: "running" as const,
        askedAt: srv.clock.now + 4,
        startedAt: srv.clock.now + 4,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-t-msgkey",
        message: sent.messageId,
        ...(sent.manualContinuationOfRunId === undefined ? {} : { continues: sent.manualContinuationOfRunId }),
      };
      srv.box.setThread({ ...srv.box.threads.get("t-msgkey")!, runs: [heldRun, personDone, followRun] });
      const followHook = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-t-msgkey", thread: "t-msgkey", model: "claude-opus-5-6", "waits-for": 1500 });
      assert.equal(followHook.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 0, "delayed continuation passes on its own message-keyed place");
      assert.equal((await readStart(srv, s2.start, 0)).status, "waiting", "handover to r-broam-follow keeps narrowed place held");

      // Only when r-broam-follow reaches its own final state does s2 admit!
      srv.box.setThread({ ...srv.box.threads.get("t-msgkey")!, runs: [heldRun, personDone, { ...followRun, status: "completed", endedAt: srv.clock.now + 5 }] });
      await until(async () => (await readStart(srv, s2.start, 0)).status === "admitted");

      // Also verify an unbegun pending_send expires cleanly after 10 minutes without a begin.
      const s2Admitted = (await readStart(srv, s2.start, 0)) as AdmittedStart;
      assert.equal((await askTurn(srv, "t-expire-send", "r-exp-auto", { owner: "storefront", scheduledTaskId: "sched-exp" })).action, "begin");
      const tExp = srv.box.threads.get("t-expire-send")!;
      srv.box.setThread({
        ...tExp,
        runs: [{ ...tExp.runs![0]!, status: "failed", endedAt: srv.clock.now + 6, failure: { class: "usage_limit", message: "Another automated run holds Storefront's one place on Claude's week", resetsAt: MONDAY + WEEK } }],
      });
      await srv.broam.look();
      await deleteStart(srv, s2Admitted.start);
      await until(() => dispatches.some((d) => d.threadId === "t-expire-send"));

      const s3 = (await askStart(srv, { "request-id": "msgkey-s3", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s3.status, "waiting");
      assert.equal(s3.reasons[0]!.kind, "narrowed");
      srv.clock.now += 10 * MINUTE + 1;
      assert.equal((await readStart(srv, s3.start, 0)).status, "admitted", "unbegun pending send expires after 10 minutes");
    } finally {
      await srv.stop();
    }
  });

  test("Round 1 r5093120865: hook arriving before T3 Code shows its run passes narrowed gate like a person's, then counts once shown as automation", async () => {
    const srv = await Serving.start(false);
    try {
      await setupNarrowed(srv, 15);
      // Take storefront's narrowed place with s1.
      const s1 = (await askStart(srv, { "request-id": "early-s1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");

      // Thread whose last completed run was agent-authored, with NO present run shown by T3 Code yet (`present === null`).
      const prevAgentRun = {
        id: "r-prev-agent",
        status: "completed" as const,
        askedAt: srv.clock.now - 60,
        startedAt: srv.clock.now - 60,
        endedAt: srv.clock.now - 30,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-early",
        message: "m-prev-agent",
        createdBy: "agent" as const,
      };
      srv.box.setThread({
        id: "t-early",
        project: "shop",
        title: "early-hook",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now - 30,
        conversations: [{ driver: "claudeAgent", id: "conv-early" }],
        runs: [prevAgentRun],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-early" });

      // 1. Hook asks before T3 Code creates the new run -> origin unknown -> must pass narrowed gate with zero holds!
      const earlyHook = await srv.automation<TurnAnswer>("POST", "/v1/turns", {
        "coding-agent": "claude-code",
        conversation: "conv-early",
        thread: "t-early",
        model: "claude-opus-5-6",
        "waits-for": 1500,
      });
      assert.equal(earlyHook.action, "begin");
      assert.equal(srv.xolotl.holds.held.length, 0, "hook with unknown run must not be narrowed even after an agent-authored run");

      // 2. Now T3 Code shows that run as automation (scheduled task) -> withdraw s1 -> the run now holds storefront's narrowed place!
      const earlyAutoRun = {
        id: "r-early-auto",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-early",
        message: "m-early-auto",
        scheduledTaskId: "sched-early",
      };
      srv.box.setThread({ ...srv.box.threads.get("t-early")!, runs: [prevAgentRun, earlyAutoRun] });
      await sleep(60);
      await deleteStart(srv, s1.start);

      const s2 = (await askStart(srv, { "request-id": "early-s2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");
      assert.equal(s2.reasons[0]!.kind, "narrowed", "once T3 Code shows the early-hooked run as automation, it counts for the narrowed place");

      // End r-early-auto -> s2 admits immediately!
      srv.box.setThread({ ...srv.box.threads.get("t-early")!, runs: [prevAgentRun, { ...earlyAutoRun, status: "completed", endedAt: srv.clock.now + 2 }] });
      await until(async () => (await readStart(srv, s2.start, 0)).status === "admitted");
    } finally {
      await srv.stop();
    }
  });

  test("Round 2 r5094504688: T3 Code reconnect holds narrowed place until the new snapshot arrives, preventing a second start", async () => {
    const srv = await Serving.start(false);
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      const joined2 = await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed);
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      box2.setThread({
        id: "t-sched-b2",
        project: "shop",
        title: "sched-on-box2",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now - 30,
        conversations: [{ driver: "claudeAgent", id: "conv-sched-b2" }],
        runs: [],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-sched-b2" }, 200, joined2.token);
      await sleep(30);

      let releaseSnapshot!: () => void;
      const snapshotGate = new Promise<void>((resolve) => {
        releaseSnapshot = resolve;
      });
      box2.onSubscribeShell = () => snapshotGate;
      box2.disconnect();
      await sleep(40);

      const schedRun = {
        id: "r-sched-b2",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-sched-b2",
        message: "m-sched-b2",
        scheduledTaskId: "sched-b2",
      };
      box2.setThread({ ...box2.threads.get("t-sched-b2")!, runs: [schedRun] });

      const s1 = await askStart(srv, { "request-id": "r2-reconn-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s1.status, "waiting", "start on box1 must wait while reconnecting box2 has not delivered its new snapshot");
      assert.equal((s1 as WaitingStart).reasons[0]!.kind, "narrowed");

      releaseSnapshot();
      await until(() => box2.isFollowed);
      await sleep(80);
      assert.equal((await readStart(srv, (s1 as WaitingStart).start, 0)).status, "waiting", "once snapshot arrives with active scheduled run, s1 stays waiting");

      box2.setThread({ ...box2.threads.get("t-sched-b2")!, runs: [{ ...schedRun, status: "completed", endedAt: srv.clock.now + 5 }] });
      await until(async () => (await readStart(srv, (s1 as WaitingStart).start, 0)).status === "admitted");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });

  test("Round 2 r5094504779: offline workspace after restart becomes out-of-reach after catch-up timeout and wakes waiting start by timer", async () => {
    const srv = await Serving.start(false, (one) => {
      one.catchUpMs = 250;
    });
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed);
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      await srv.halt();
      await box2.stop();
      await srv.restart();
      await until(() => srv.box.isFollowed);

      // Healthy box1 asks for a start -> waits while offline box2 is catching up, then wakes purely by the catch-up timer with NO other event!
      const s1 = await askStart(srv, { "request-id": "r2-offline-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s1.status, "waiting", "during initial catch-up window, offline box2 holds narrowed place");
      assert.equal((s1 as WaitingStart).reasons[0]!.kind, "narrowed");

      // Long-poll GET /v1/starts/{start}?wait=3 with NO broam.look(), NO refresh, and NO socket event: woken solely by the catch-up timer!
      const woken = await readStart(srv, (s1 as WaitingStart).start, 3);
      assert.equal(woken.status, "admitted", "waiting start is woken solely by the catch-up timer without any other event");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });

  test("Round 2 ruling 1: replay-to-synchronized reconnect (without a whole snapshot) holds narrowed place until synchronized", async () => {
    const srv = await Serving.start(false);
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      box2.replayOnResume = true;
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      const joined2 = await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed);
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      box2.setThread({
        id: "t-replay-b2",
        project: "shop",
        title: "replay-on-box2",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now - 30,
        conversations: [{ driver: "claudeAgent", id: "conv-replay-b2" }],
        runs: [],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-replay-b2" }, 200, joined2.token);
      await sleep(30);

      // Disconnect box2 with replay delayed; start scheduled run during outage; box1 MUST wait before synchronized!
      let releaseReplay!: () => void;
      const replayGate = new Promise<void>((resolve) => {
        releaseReplay = resolve;
      });
      let sawAfterSequence: number | undefined;
      box2.onSubscribeShell = (payload) => {
        sawAfterSequence = payload.afterSequence;
        return replayGate;
      };
      box2.disconnect();
      await sleep(40);

      const schedRun = {
        id: "r-replay-sched",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-replay-b2",
        message: "m-replay-sched",
        scheduledTaskId: "sched-replay",
      };
      box2.setThread({ ...box2.threads.get("t-replay-b2")!, runs: [schedRun] });

      const s1 = await askStart(srv, { "request-id": "r2-replay-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s1.status, "waiting", "start waits while replaying workspace is catching up");

      // Release delta replay ending in `synchronized` (no full snapshot!): active scheduled run keeps s1 waiting.
      releaseReplay();
      await until(() => sawAfterSequence !== undefined);
      await sleep(80);
      assert.equal((await readStart(srv, (s1 as WaitingStart).start, 0)).status, "waiting", "replayed active run holds narrowed place after synchronized");

      // End scheduled run -> s1 admits!
      box2.setThread({ ...box2.threads.get("t-replay-b2")!, runs: [{ ...schedRun, status: "completed", endedAt: srv.clock.now + 5 }] });
      await until(async () => (await readStart(srv, (s1 as WaitingStart).start, 0)).status === "admitted");
      await deleteStart(srv, (s1 as WaitingStart).start);

      // Now reconnect again with NO new run via empty replay + synchronized -> box1 start admits once synchronized arrives!
      let releaseEmpty!: () => void;
      const emptyGate = new Promise<void>((resolve) => {
        releaseEmpty = resolve;
      });
      box2.onSubscribeShell = () => emptyGate;
      box2.disconnect();
      await sleep(40);
      const s2 = await askStart(srv, { "request-id": "r2-replay-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s2.status, "waiting");
      releaseEmpty();
      const s2Admitted = await readStart(srv, (s2 as WaitingStart).start, 5);
      assert.equal(s2Admitted.status, "admitted", "empty replay ending in synchronized marks workspace current and admits waiting start");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });

  test("Round 2 ruling 1: silent open socket, repeated failed reconnects, exclusion of prior runs when out-of-reach, return with active run, and 10m unbegun start limit", async () => {
    const srv = await Serving.start(false, (one) => {
      one.catchUpMs = 350;
    });
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      const joined2 = await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed);
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      // 1. Silent socket after open: box2 accepts WS & subscribeShell but sends nothing -> timer admits waiting start without any other event.
      box2.onSubscribeShell = () => "silent";
      box2.disconnect();
      await sleep(40);
      const sSilent = await askStart(srv, { "request-id": "r2-silent-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(sSilent.status, "waiting", "silent socket holds narrowed place while catching up");
      const tSilentStart = performance.now();
      // Disconnect again mid-window to verify repeated failed reconnects NEVER restart the catch-up window!
      await sleep(150);
      box2.disconnect();
      const silentAdmitted = await readStart(srv, (sSilent as WaitingStart).start, 2);
      assert.equal(silentAdmitted.status, "admitted", "silent socket / repeated reconnects become out-of-reach at original deadline and wake waiting start");
      assert.ok(performance.now() - tSilentStart < 900, "repeated disconnect did not restart the catch-up window");
      await deleteStart(srv, silentAdmitted.start);

      // Bring box2 back to current.
      box2.onSubscribeShell = () => undefined;
      box2.disconnect();
      await until(() => box2.isFollowed);
      await sleep(60);

      // 2. Start a confirmed active automated run on box2, then take box2 offline:
      // during catch-up it blocks; at catchUpMs (out-of-reach), NEITHER placeholder NOR prior run counts!
      const b2Run = {
        id: "r-b2-active",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-b2-active",
        message: "m-b2-active",
        scheduledTaskId: "sched-b2-active",
      };
      box2.setThread({
        id: "t-b2-active",
        project: "shop",
        title: "b2-active",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-b2-active" }],
        runs: [b2Run],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-b2-active" }, 200, joined2.token);
      await sleep(60);

      // Confirm b2Run blocks box1 while box2 is current.
      const sBlocked = await askStart(srv, { "request-id": "r2-prior-run", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(sBlocked.status, "waiting");

      // Shut down box2 -> catch-up expires -> prior active run r-b2-active stops counting -> sBlocked admits on timer!
      await box2.stop();
      const sBox1Admitted = (await readStart(srv, (sBlocked as WaitingStart).start, 2)) as AdmittedStart;
      assert.equal(sBox1Admitted.status, "admitted", "prior active run in out-of-reach workspace stops holding narrowed place");

      // Begin sBox1Admitted's run on box1.
      const b1Run = {
        id: "r-b1-side",
        status: "running" as const,
        askedAt: srv.clock.now + 2,
        startedAt: srv.clock.now + 2,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-b1-side",
        message: sBox1Admitted["message-id"],
      };
      srv.box.setThread({
        id: sBox1Admitted["thread-id"],
        project: "shop",
        title: "b1-side",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now + 2,
        conversations: [{ driver: "claudeAgent", id: "conv-b1-side" }],
        runs: [b1Run],
      });
      const b1Hook = await srv.automation<TurnAnswer>("POST", "/v1/turns", {
        "coding-agent": "claude-code",
        conversation: "conv-b1-side",
        thread: sBox1Admitted["thread-id"],
        model: "claude-opus-5-6",
        "waits-for": 1500,
      });
      assert.equal(b1Hook.action, "begin");

      // 3. Return of box2 with r-b2-active STILL in progress: BOTH runs continue side by side, neither is stopped, and a THIRD start waits!
      await box2.start();
      await until(() => box2.isFollowed, 8000);
      await sleep(80);
      // Repeated hook on box1's already-admitted run still passes (neither run is stopped).
      const b1Repeat = await srv.automation<TurnAnswer>("POST", "/v1/turns", {
        "coding-agent": "claude-code",
        conversation: "conv-b1-side",
        thread: sBox1Admitted["thread-id"],
        model: "claude-opus-5-6",
        "waits-for": 1500,
      });
      assert.equal(b1Repeat.action, "begin", "already-admitted run on box1 is not stopped when box2 returns with a run in progress");
      assert.equal(srv.xolotl.holds.held.length, 0);

      const sThird = await askStart(srv, { "request-id": "r2-third", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(sThird.status, "waiting", "third start waits while both runs are in progress");

      // End box1's run ONLY -> box2's returned run STILL holds the place!
      srv.box.setThread({ ...srv.box.threads.get(sBox1Admitted["thread-id"])!, runs: [{ ...b1Run, status: "completed", endedAt: srv.clock.now + 10 }] });
      await sleep(80);
      assert.equal((await readStart(srv, (sThird as WaitingStart).start, 0)).status, "waiting", "returned box2 run counts again immediately and holds narrowed place after box1 finishes");

      // End box2's run -> third start admits!
      box2.setThread({ ...box2.threads.get("t-b2-active")!, runs: [{ ...b2Run, status: "completed", endedAt: srv.clock.now + 12 }] });
      const sThirdAdmitted = (await readStart(srv, (sThird as WaitingStart).start, 3)) as AdmittedStart;
      assert.equal(sThirdAdmitted.status, "admitted");
      await deleteStart(srv, sThirdAdmitted.start);

      // 4. A begun START run on box2 also stops holding narrowed place once box2 is out-of-reach!
      const sB2Begun = (await srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": "r2-b2-begun", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }, {}, 200, joined2.token)) as AdmittedStart;
      assert.equal(sB2Begun.status, "admitted");
      const b2StartRun = {
        id: "r-b2-start-run",
        status: "running" as const,
        askedAt: srv.clock.now + 15,
        startedAt: srv.clock.now + 15,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-b2-start",
        message: sB2Begun["message-id"],
      };
      box2.setThread({
        id: sB2Begun["thread-id"],
        project: "shop",
        title: "b2-start",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now + 15,
        conversations: [{ driver: "claudeAgent", id: "conv-b2-start" }],
        runs: [b2StartRun],
      });
      await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-b2-start", thread: sB2Begun["thread-id"], model: "claude-opus-5-6", "waits-for": 1500 }, {}, 200, joined2.token);
      await box2.stop();
      const sAfterBegunOut = await askStart(srv, { "request-id": "r2-after-begun-out", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(sAfterBegunOut.status, "waiting");
      const sAfterBegunAdmitted = (await readStart(srv, (sAfterBegunOut as WaitingStart).start, 2)) as AdmittedStart;
      assert.equal(sAfterBegunAdmitted.status, "admitted", "begun start run on out-of-reach workspace stops counting for narrowed place");
      await deleteStart(srv, sAfterBegunAdmitted.start);
      await box2.start();
      await until(() => box2.isFollowed, 8000);
      box2.setThread({ ...box2.threads.get(sB2Begun["thread-id"])!, runs: [{ ...b2StartRun, status: "completed", endedAt: srv.clock.now + 18 }] });
      await sleep(80);

      // 5. Unbegun admitted start on an out-of-reach workspace keeps its 10-minute limit unchanged!
      const sB2Unbegun = (await srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": "r2-b2-unbegun", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }, {}, 200, joined2.token)) as AdmittedStart;
      assert.equal(sB2Unbegun.status, "admitted");
      await box2.stop();
      await sleep(450); // past catchUpMs -> box2 is out-of-reach
      const sBehindUnbegun = await askStart(srv, { "request-id": "r2-behind-unbegun", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(sBehindUnbegun.status, "waiting", "unbegun admitted start on out-of-reach workspace keeps its 10-minute limit");
      srv.clock.now += 10 * MINUTE + 1;
      assert.equal((await readStart(srv, (sBehindUnbegun as WaitingStart).start, 0)).status, "admitted", "unbegun start expires at 10 minutes");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });

  test("Round 2 r5094504858: active automated run that spans a weekly reset keeps holding the narrowed place when the new week narrows", async () => {
    const srv = await Serving.start(false);
    try {
      // Week 1: start a begun start run on storefront before the weekly reset.
      const week1Reset = MONDAY + WEEK;
      srv.xolotl.availableFrom = MONDAY;
      srv.xolotl.reads.push({ at: MONDAY, provider: "claude", windows: [{ name: "7d", used: 10, resetsAt: week1Reset, length: WEEK }] });
      srv.clock.now = week1Reset - 120;
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
      await srv.change("lending.save", { budget: "storefront", lends: false });
      await srv.change("lending.save", { budget: "billing", lends: false });
      await srv.change("lending.save", { budget: "unassigned", lends: false });

      const s1 = (await askStart(srv, { "request-id": "cross-reset-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const crossRun = {
        id: "r-cross-reset",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-cross",
        message: s1["message-id"],
      };
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        title: "cross-reset",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-cross" }],
        runs: [crossRun],
      });
      assert.equal(
        (await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-cross", thread: s1["thread-id"], model: "claude-opus-5-6", "waits-for": 1500 })).action,
        "begin",
      );

      // Cross into Week 2 while r-cross-reset is STILL running, and push Week 2's forecast into narrowed state for storefront!
      const week2Start = week1Reset;
      const week2Reset = week2Start + WEEK;
      const week2Half = week2Start + 3.5 * DAY;
      await srv.thread("t-sf-w2", { conversations: [{ driver: "claudeAgent", id: "t-sf-w2" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-sf-w2" });
      await srv.thread("t-bill-w2", { conversations: [{ driver: "claudeAgent", id: "t-bill-w2" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "billing" }, { thread: "t-bill-w2" });
      await srv.thread("t-none-w2", { conversations: [{ driver: "claudeAgent", id: "t-none-w2" }] });
      srv.xolotl.reads.push({ at: week2Start + DAY - MINUTE, provider: "claude", windows: [{ name: "7d", used: 15, resetsAt: week2Reset, length: WEEK }] });
      const from = week2Half - 4 * INTERVAL;
      for (let i = 0; i < 4; i++) {
        const start = from + i * INTERVAL;
        for (const [thread, pct] of [["t-sf-w2", 30], ["t-bill-w2", 18], ["t-none-w2", 5]] as const) {
          srv.xolotl.log.push({ at: start + 10, client: "agents/build-box", provider: "claude", session: sessionDigest("claude-code", thread), model: "claude-opus-5-6", price: (pct / 4) * 10 });
        }
        const stepUsed = Math.round((15 + (53 * (i + 1)) / 4) * 10) / 10;
        srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used: stepUsed, resetsAt: week2Reset, length: WEEK }] });
      }
      srv.clock.now = week2Half;
      await srv.broam.look();
      await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
      assert.equal((await gatesOf(srv)).gates.find((g) => g.budget === "storefront" && g.pool === "claude/7d")!.state, "narrowed");

      // Second start in Week 2 MUST wait while r-cross-reset (begun in Week 1) is still running!
      const s2 = await askStart(srv, { "request-id": "cross-reset-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s2.status, "waiting", "active run spanning weekly reset still holds narrowed place in new week");
      assert.equal((s2 as WaitingStart).reasons[0]!.kind, "narrowed");

      // Once r-cross-reset ends, s2 admits immediately!
      srv.box.setThread({ ...srv.box.threads.get(s1["thread-id"])!, runs: [{ ...crossRun, status: "completed", endedAt: srv.clock.now + 5 }] });
      await until(async () => (await readStart(srv, (s2 as WaitingStart).start, 0)).status === "admitted");
    } finally {
      await srv.stop();
    }
  });

  test("Round 3 r5094740055: subscribeServerConfig RPC failure alone leaves a healthy shell picture current past the catch-up deadline", async () => {
    const srv = await Serving.start(false, (one) => {
      one.catchUpMs = 250;
    });
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      const joined2 = await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed && box2.isSubscribed("subscribeServerConfig"));
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      const schedRun = {
        id: "r-cfg-fail-sched",
        status: "running" as const,
        askedAt: srv.clock.now,
        startedAt: srv.clock.now,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-cfg-fail",
        message: "m-cfg-fail",
        scheduledTaskId: "sched-cfg-fail",
      };
      box2.setThread({
        id: "t-cfg-fail",
        project: "shop",
        title: "cfg-fail-sched",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-cfg-fail" }],
        runs: [schedRun],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-cfg-fail" }, 200, joined2.token);
      await sleep(60);

      // Start on box1 waits behind box2's active scheduled run.
      const s1 = await askStart(srv, { "request-id": "r3-cfg-fail-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s1.status, "waiting");
      assert.equal((s1 as WaitingStart).reasons[0]!.kind, "narrowed");

      // Fail ONLY subscribeServerConfig with an RPC error while keeping the WebSocket and orchestration.subscribeShell open.
      assert.equal(box2.endSubscription("subscribeServerConfig", "config stream reset"), 1);
      assert.equal(box2.isFollowed, true, "shell stream remains open");
      // Wait for subscribeServerConfig to reconnect and past catchUpMs (250 ms).
      await until(() => box2.isSubscribed("subscribeServerConfig"), 5000);
      await sleep(400);

      assert.equal((await readStart(srv, (s1 as WaitingStart).start, 0)).status, "waiting", "existing waiting start must stay waiting past catch-up deadline when only config failed");
      const s2 = await askStart(srv, { "request-id": "r3-cfg-fail-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s2.status, "waiting", "fresh start must still see box2's running scheduled task after a config-only failure");
      assert.equal((s2 as WaitingStart).reasons[0]!.kind, "narrowed");

      // Ending the scheduled run admits s1 (and keeps s2 waiting behind s1).
      box2.setThread({ ...box2.threads.get("t-cfg-fail")!, runs: [{ ...schedRun, status: "completed", endedAt: srv.clock.now + 5 }] });
      await until(async () => (await readStart(srv, (s1 as WaitingStart).start, 0)).status === "admitted");
      assert.equal((await readStart(srv, (s2 as WaitingStart).start, 0)).status, "waiting");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });

  test("Round 3 r5094740055 counterpart: ending only orchestration.subscribeShell while subscribeServerConfig stays open moves the picture to catching-up", async () => {
    const srv = await Serving.start(false, (one) => {
      one.catchUpMs = 250;
    });
    const box2 = await new T3CodeStandIn("build-box-2").start();
    try {
      srv.xolotl.keys.set("xol_box2", "agents/build-box-2");
      const joined2 = await srv.join(box2, "xol_box2");
      await until(() => box2.isFollowed && box2.isSubscribed("subscribeServerConfig"));
      await setupNarrowed(srv, 15);
      await srv.change("workspace.hold", { workspace: box2.id, held: true });

      // Hold the upcoming shell resubscription so we observe catching-up -> out-of-reach -> current cleanly while config keeps flowing.
      let releaseShell!: () => void;
      const shellGate = new Promise<void>((resolve) => {
        releaseShell = resolve;
      });
      box2.onSubscribeShell = () => shellGate;

      // End ONLY orchestration.subscribeShell with an RPC failure; WebSocket and subscribeServerConfig stay open!
      assert.equal(box2.endSubscription("orchestration.subscribeShell", "shell stream ended"), 1);
      assert.equal(box2.isSubscribed("subscribeServerConfig"), true, "config stream stays open on the same socket");
      await sleep(40);
      // Config updates on the open stream must NOT mark the shell picture current.
      box2.pushProviders();
      await sleep(30);

      // Even with no active run on box2, box1's start waits because box2's shell picture is catching-up.
      const s1 = await askStart(srv, { "request-id": "r3-shell-only-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s1.status, "waiting", "ending only the shell subscription moves the workspace picture to catching-up");
      assert.equal((s1 as WaitingStart).reasons[0]!.kind, "narrowed");

      // After catchUpMs (250 ms), box2 expires to out-of-reach and wakes s1 by timer alone.
      const s1Admitted = (await readStart(srv, (s1 as WaitingStart).start, 2)) as AdmittedStart;
      assert.equal(s1Admitted.status, "admitted", "shell-only failure expires to out-of-reach at catchUpMs");
      await deleteStart(srv, s1Admitted.start);

      // Once the shell subscription recovers with a snapshot containing an active run, box2 becomes current again immediately.
      const schedRun = {
        id: "r-shell-recover",
        status: "running" as const,
        askedAt: srv.clock.now + 5,
        startedAt: srv.clock.now + 5,
        endedAt: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversation: "conv-shell-recover",
        message: "m-shell-recover",
        scheduledTaskId: "sched-shell-recover",
      };
      box2.threads.set("t-shell-recover", {
        id: "t-shell-recover",
        project: "shop",
        title: "shell-recover",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now + 5,
        conversations: [{ driver: "claudeAgent", id: "conv-shell-recover" }],
        runs: [schedRun],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-shell-recover" }, 200, joined2.token);
      box2.onSubscribeShell = () => undefined;
      releaseShell();
      await until(() => box2.isFollowed, 5000);
      await sleep(80);

      const s2 = await askStart(srv, { "request-id": "r3-shell-only-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s2.status, "waiting", "recovered shell snapshot restores current state and counts active run");
      assert.equal((s2 as WaitingStart).reasons[0]!.kind, "narrowed");

      // Clean shell stream end (without RPC failure) while config stays open also moves the picture to catching-up.
      box2.setThread({ ...box2.threads.get("t-shell-recover")!, runs: [{ ...schedRun, status: "completed", endedAt: srv.clock.now + 8 }] });
      const s2Admitted = (await readStart(srv, (s2 as WaitingStart).start, 2)) as AdmittedStart;
      assert.equal(s2Admitted.status, "admitted");
      await deleteStart(srv, s2Admitted.start);
      box2.onSubscribeShell = () => "silent";
      assert.equal(box2.endSubscription("orchestration.subscribeShell"), 1);
      assert.equal(box2.isSubscribed("subscribeServerConfig"), true);
      await sleep(40);
      const s3 = await askStart(srv, { "request-id": "r3-shell-clean-eof", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s3.status, "waiting", "clean shell stream end alone moves the workspace picture to catching-up");
      assert.equal((s3 as WaitingStart).reasons[0]!.kind, "narrowed");
    } finally {
      await box2.stop().catch(() => undefined);
      await srv.stop();
    }
  });
});
