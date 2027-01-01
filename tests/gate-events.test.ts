import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { isKnownEvent } from "../src/interface/gate-events.ts";
import type { AdmittedStart, GateList, StartAnswer, StartRequest, TurnAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, intervalAt, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { assertGateEvent } from "./definition.ts";
import { Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const CLAUDE_MODEL = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const POOL = "claude/7d";

const askStart = (srv: Serving, body: StartRequest): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("POST", "/v1/starts", body);

const deleteStart = (srv: Serving, id: string): Promise<void> =>
  srv.automation<void>("DELETE", "/v1/starts/{start}", undefined, { start: id }, 204);

const gatesOf = (srv: Serving): Promise<GateList> =>
  srv.automation<GateList>("GET", "/v1/gates");

async function setupBase(srv: Serving, before = 0): Promise<void> {
  const half = MONDAY + 3.5 * DAY;
  const resetsAt = MONDAY + WEEK;
  srv.clock.now = MONDAY + DAY;
  srv.xolotl.availableFrom = MONDAY + DAY;
  srv.xolotl.reads.push({ at: MONDAY + DAY - MINUTE, provider: "claude", windows: [{ name: "7d", used: before, resetsAt, length: WEEK }] });
  await srv.broam.look();

  await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [] } });
  await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
  await srv.change("lending.save", { budget: "storefront", lends: false });
  await srv.change("lending.save", { budget: "billing", lends: false });
  await srv.change("lending.save", { budget: "unassigned", lends: false });

  for (const [id, owner, title] of [["t-sf", "storefront", "SECRET-THREAD-TITLE-SF"], ["t-bill", "billing", "SECRET-THREAD-TITLE-BILL"], ["t-un", null, "SECRET-THREAD-TITLE-UN"]] as const) {
    await srv.thread(id, { title, conversations: [{ driver: "claudeAgent", id }] });
    if (owner !== null) await srv.automation("PUT", "/v1/threads/{thread}/label", { owner }, { thread: id });
  }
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
  }
  srv.clock.now = half;
  await srv.broam.look();
  await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
}

suite("gate events end to end", () => {
  test("publishes valid open, narrowed, and closed gate events with zero person, prompt, or thread-title leakage", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    try {
      await setupBase(srv, 0);
      await until(() => nats.readyCount >= 1);
      await sleep(30);
      assert.equal(nats.stream.length, 0, "all gates start open — no events invented");

      // Narrow storefront by adding outside use (15% reading jump -> withoutLoans > 92).
      const resetsAt = MONDAY + WEEK;
      srv.clock.now += INTERVAL;
      srv.xolotl.reads.push({ at: srv.clock.now - MINUTE, provider: "claude", windows: [{ name: "7d", used: 68, resetsAt, length: WEEK }] });
      await srv.broam.look();
      await until(() => nats.stream.some((m) => m.subject === "broam.gate.narrowed" && "gate" in m.event && m.event.gate.budget === "storefront"));

      // Close storefront via share reduction.
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 30 }] });
      await until(() => nats.stream.some((m) => m.subject === "broam.gate.closed" && "gate" in m.event && m.event.gate.budget === "storefront"));

      // Reopen storefront via weekly reset (checkGates without a pass!).
      srv.clock.now = resetsAt + 10;
      srv.broam.checkGates();
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "open");

      // Validate every emitted message against JSON Schema, isKnownEvent, and privacy rules.
      assert.ok(nats.stream.length >= 3);
      for (const msg of nats.stream) {
        assert.equal(msg.stream, "BROAM");
        assert.equal(msg.subject, msg.event.type);
        assert.equal(msg.msgId, msg.event.id);
        assert.equal(isKnownEvent(msg.event), true);
        assertGateEvent(msg.event);
        // Zero person, prompt, or thread title leakage!
        assert.doesNotMatch(msg.body, /SECRET-THREAD-TITLE|Ana Lee|issuer|subject|prompt/iu);
      }
      const apiGates = await gatesOf(srv);
      for (const g of apiGates.gates) {
        const seen = nats.consumerState().get(`${g.budget}\n${g.pool}`) ?? "open";
        assert.equal(seen, g.state, `consumer matches GET /v1/gates for ${g.budget} on ${g.pool}`);
      }
    } finally {
      await srv.stop();
    }
  });

  test("publishes gate transitions immediately when a start reservation or loan claim exhausts or frees room between refreshes", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    try {
      const half = MONDAY + 3.5 * DAY;
      const resetsAt = MONDAY + WEEK;
      srv.clock.now = MONDAY + MINUTE;
      srv.xolotl.availableFrom = MONDAY;
      srv.xolotl.reads.push({ at: MONDAY, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      await srv.broam.look();

      // Storefront 20% (lends off), Billing 30% (lends ON, spare at half-week lets storefront borrow ~1.0%).
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 20, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      await srv.thread("t-sf", { conversations: [{ driver: "claudeAgent", id: "t-sf" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-sf" });
      await srv.thread("t-bill", { conversations: [{ driver: "claudeAgent", id: "t-bill" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "billing" }, { thread: "t-bill" });

      // Storefront uses 20% (full share), Billing uses 12.6% (heading to 25.2%, spare = 4.8%, at half-week lends 4.8 * 0.25 = 1.2% >= 1% STEP).
      const from = half - 4 * INTERVAL;
      for (let i = 0; i < 4; i++) {
        const start = from + i * INTERVAL;
        srv.xolotl.log.push({ at: start + 10, client: "agents/build-box", provider: "claude", session: sessionDigest("claude-code", "t-sf"), model: "claude-opus-5-6", price: 50 });
        srv.xolotl.log.push({ at: start + 10, client: "agents/build-box", provider: "claude", session: sessionDigest("claude-code", "t-bill"), model: "claude-opus-5-6", price: 31.5 });
        srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used: Math.round((32.6 * (i + 1)) / 4 * 10) / 10, resetsAt, length: WEEK }] });
      }
      srv.clock.now = half;
      await srv.broam.look();
      await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));

      // Take first 1.0% of the 1.2% loan room via two starts (0.5% each), leaving ~0.2% open.
      const s1 = (await askStart(srv, { "request-id": "loan-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted", "s1 admitted on first 0.5% of loan");
      const s2 = (await askStart(srv, { "request-id": "loan-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s2.status, "admitted", "s2 admitted on second 0.5% of loan");
      assert.equal((await gatesOf(srv)).gates.find((g) => g.budget === "storefront" && g.pool === POOL)!.state, "open", "0.2% loan room remains open");

      // Now admit s3 taking the LAST ~0.2% of the 1.2% loan -> gate MUST close and publish broam.gate.closed WITHOUT calling broam.look()!
      const s3 = (await askStart(srv, { "request-id": "loan-3", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s3.status, "admitted");
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "closed");
      assert.equal(nats.consumerState().get(`storefront\n${POOL}`), "closed", "start reservation taking last loan room publishes closed event without pass");

      // Withdraw s3, s2, s1 (unbegun) -> frees all 1.2% (>= 1% STEP) -> publishes broam.gate.opened immediately!
      await deleteStart(srv, s3.start);
      await deleteStart(srv, s2.start);
      await deleteStart(srv, s1.start);
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "open");
      assert.equal(nats.consumerState().get(`storefront\n${POOL}`), "open", "withdrawing starts frees loan room and publishes opened event");

      // Take first 1.0% again with two starts, leaving ~0.2%, then exhaust the last ~0.2% via a TURN HOOK loan claim (no start!) -> publishes broam.gate.closed immediately!
      const s4 = (await askStart(srv, { "request-id": "loan-4", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      const s5 = (await askStart(srv, { "request-id": "loan-5", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s4.status, "admitted");
      assert.equal(s5.status, "admitted");
      srv.box.setThread({
        id: "t-claim",
        project: "shop",
        title: "loan-claim-turn",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-claim" }],
        runs: [],
      });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "t-claim" });
      srv.box.setThread({
        id: "t-claim",
        project: "shop",
        title: "loan-claim-turn",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        ranAt: srv.clock.now,
        conversations: [{ driver: "claudeAgent", id: "conv-claim" }],
        runs: [{ id: "r-claim", status: "running", askedAt: srv.clock.now, startedAt: srv.clock.now, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-claim", message: "m-claim" }],
      });
      const turn = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-claim", thread: "t-claim", model: "claude-opus-5-6", "waits-for": 1500 });
      assert.equal(turn.action, "begin");
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "closed");
      assert.equal(nats.consumerState().get(`storefront\n${POOL}`), "closed", "turn hook loan claim taking last room publishes closed event immediately");
    } finally {
      await srv.stop();
    }
  });

  test("the live clock opens borrowing when a reset is due and closes it two hours later without another reading", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(true, (one) => {
      one.events = nats;
      one.box.limits = undefined;
      const end = intervalAt(one.clock.now);
      one.clockOffset = end + MINUTE - one.clock.now;
      const start = end - 4 * DAY;
      one.xolotl.availableFrom = start;
      const read = (at: number, used: number) => ({ at, provider: "claude", windows: [{ name: "7d", used, resetsAt: start + WEEK, length: WEEK }] });
      one.xolotl.reads.length = 0;
      one.xolotl.reads.push(read(start, 0), read(end - MINUTE, 89));
      one.xolotl.log.push({ at: end - 2 * INTERVAL + 10, price: 890 });
    });
    try {
      // Unassigned has used 89% on a share of 50%. Only when Store lends all 40% can it borrow one more point.
      await srv.change("budget.add", { budget: { name: "Store", product: null, share: 40, covers: [] } });
      const state = () => nats.consumerState().get(`unassigned\n${POOL}`);
      const gate = async () => (await gatesOf(srv)).gates.find((one) => one.budget === "unassigned" && one.pool === POOL)!;
      await until(() => state() === "closed");
      const at = srv.clock.now + 2;
      await srv.change("reset.expect", { resets: [{ pool: POOL, at: new Date(at * 1000).toISOString() }] });
      assert.equal((await gate()).state, "closed");
      await until(() => state() === "open", 3500);
      assert.equal((await gate()).state, "open");

      // Restart just before the second deadline. During each wait only the event consumer runs.
      await srv.halt();
      srv.clockOffset += at + 2 * HOUR - 3 - srv.clock.now;
      await srv.restart();
      await until(async () => state() === "open" && (await gate()).state === "open", 2000);
      await until(() => state() === "closed", 4500);
      assert.equal((await gate()).state, "closed");
      const latest = nats.stream.findLast(({ event }) => "gate" in event && event.gate.budget === "unassigned" && event.gate.pool === POOL)!;
      assert.equal(latest.subject, "broam.gate.closed");
      assert.ok(Date.parse(latest.event.at) >= (at + 2 * HOUR) * 1000);
    } finally {
      await srv.stop();
    }
  });

  test("automatically publishes broam.gate.opened at a live week reset without any pass or HTTP call", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(true, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
      const now = Math.floor(Date.now() / 1000);
      // Start with claude measured (before the week began) without resetsAt yet, so #watchResets parks until #wakeResetWatch wakes it.
      one.xolotl.reads.length = 0;
      one.xolotl.reads.push({ at: now - 2 * INTERVAL, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: null, length: WEEK }] });
      one.box.limits = undefined;
    });
    try {
      const now = Math.floor(Date.now() / 1000);
      const resetAt = now + 2;
      srv.xolotl.reads.push({ at: now, provider: "claude", windows: [{ name: "7d", used: 100, resetsAt: resetAt, length: WEEK }] });
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [] } });
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "closed");
      // Do NOT call broam.look() or any endpoint — #watchResets wakes promptly at resetAt (well before #renew's 5 s tick).
      await until(() => nats.consumerState().get(`storefront\n${POOL}`) === "open", 3500);
      assert.ok(Date.now() < resetAt * 1000 + 1500, "#watchResets published opened event promptly at resetAt without waiting for #renew");
      assert.equal(nats.consumerState().get(`storefront\n${POOL}`), "open", "#watchResets published opened event at weekly reset with nobody acting");
      const opened = nats.stream.findLast((m) => "gate" in m.event && m.event.gate.budget === "storefront" && m.event.gate.pool === POOL)!;
      assert.equal(opened.subject, "broam.gate.opened");
      assertGateEvent(opened.event);
    } finally {
      await srv.stop();
    }
  });

  test("silent/slow NATS never delays hooks, starts, or passes; coalesces rapid changes; retries same Nats-Msg-Id across lost ack and restart", async () => {
    const nats = new NatsStandIn();
    nats.isSilent = true;
    nats.delayMs = 500;
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 25;
    });
    try {
      await setupBase(srv, 0);
      // Hook, start, and pass all complete swiftly despite slow/unreachable NATS!
      const t0 = performance.now();
      const s = await askStart(srv, { "request-id": "fast-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s.status, "admitted");
      await srv.broam.look();
      assert.ok(performance.now() - t0 < 400, "silent/slow NATS never blocks starts or passes");

      // Toggle storefront closed -> open -> closed while NATS is away: nothing piles up!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 30 }] });
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 45 }] });
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 30 }] });
      assert.equal(nats.stream.length, 0);

      // Bring NATS back with lost acknowledgements -> stores once on stream, loses ack -> restart Broam -> allow ack -> exact same Nats-Msg-Id deduplicates!
      nats.delayMs = 0;
      nats.loseAck = true;
      nats.isSilent = false;
      await until(() => nats.stream.some((m) => "gate" in m.event && m.event.gate.budget === "storefront" && m.event.gate.state === "closed"));
      const beforeRestart = nats.stream.find((m) => "gate" in m.event && m.event.gate.budget === "storefront")!;
      assert.equal(nats.stream.filter((m) => "gate" in m.event && m.event.gate.budget === "storefront").length, 1, "coalesced rapid transitions into single present-state event");

      await srv.restart();
      nats.loseAck = false;
      await until(() => nats.attempts.some((a) => a.msgId === beforeRestart.msgId && a.duplicate));
      await sleep(50);
      assert.equal(nats.stream.filter((m) => "gate" in m.event && m.event.gate.budget === "storefront").length, 1, "post-restart retry used exact same Nats-Msg-Id and deduplicated");
      assert.equal(nats.consumerState().get(`storefront\n${POOL}`), "closed");
    } finally {
      await srv.stop();
    }
  });

  test("Round 1 r5093120982: budget.remove emits broam.gate.removed with retry and restart dedup, and change.undo announces the gate anew", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    try {
      await setupBase(srv, 0);
      await until(() => nats.readyCount >= 1);

      // Close billing so consumers see billing as closed on claude/7d.
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "billing" }, pool: null, share: 18 }] });
      await until(() => nats.consumerState().get(`billing\n${POOL}`) === "closed");

      // Remove billing while NATS loses acknowledgements, restart Broam, then allow acks -> single deduplicated broam.gate.removed!
      nats.loseAck = true;
      const removeId = "remove-billing-event-1";
      await srv.change("budget.remove", { budget: "billing" }, removeId);
      await until(() => nats.attempts.filter((a) => a.subject === "broam.gate.removed" && a.event.type === "broam.gate.removed" && a.event.budget === "billing").length >= 2);
      const beforeRestart = nats.stream.find((m) => m.subject === "broam.gate.removed" && m.event.type === "broam.gate.removed" && m.event.budget === "billing")!;
      assert.ok(beforeRestart !== undefined);

      await srv.restart();
      nats.loseAck = false;
      await until(() => nats.attempts.some((a) => a.msgId === beforeRestart.msgId && a.duplicate));
      await sleep(50);

      const removedMsgs = nats.stream.filter((m) => m.subject === "broam.gate.removed" && m.event.type === "broam.gate.removed" && m.event.budget === "billing");
      assert.equal(removedMsgs.length, 1, "broam.gate.removed deduplicates by Nats-Msg-Id across restart");
      assert.equal(isKnownEvent(removedMsgs[0]!.event), true);
      assertGateEvent(removedMsgs[0]!.event);
      assert.doesNotMatch(removedMsgs[0]!.body, /SECRET-THREAD-TITLE|Ana Lee|issuer|subject|prompt/iu);
      assert.equal(nats.consumerState().has(`billing\n${POOL}`), false, "consumer drops removed budget's gate");
      assert.equal((await gatesOf(srv)).gates.some((g) => g.budget === "billing"), false);

      // Undo the removal -> announces billing's present gate state anew with a fresh monotonic ID!
      await srv.change("change.undo", { undo: removeId });
      await until(() => nats.consumerState().has(`billing\n${POOL}`));
      const expectedBilling = (await gatesOf(srv)).gates.find((g) => g.budget === "billing" && g.pool === POOL)!;
      assert.equal(nats.consumerState().get(`billing\n${POOL}`), expectedBilling.state, "change.undo announces restored budget's present gate state");
      const lastBilling = nats.stream.findLast((m) => "gate" in m.event && m.event.gate.budget === "billing" && m.event.gate.pool === POOL)!;
      assert.notEqual(lastBilling.msgId, beforeRestart.msgId);
      assertGateEvent(lastBilling.event);
    } finally {
      await srv.stop();
    }
  });

  test("logs Events off and works cleanly when nats is not configured", async () => {
    const srv = await Serving.start(false);
    try {
      assert.ok(srv.noted.some((line) => line === "Events: off, because nats is not set"), `expected off log, got: ${JSON.stringify(srv.noted)}`);
      await setupBase(srv, 0);
      const s = await askStart(srv, { "request-id": "no-nats-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s.status, "admitted");
    } finally {
      await srv.stop();
    }
  });
});
