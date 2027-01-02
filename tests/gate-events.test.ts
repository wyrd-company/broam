import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { isKnownEvent } from "../src/interface/gate-events.ts";
import type { GateList, StartAnswer, StartRequest, TurnAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, INTERVAL, intervalAt, MINUTE, WEEK } from "../src/pools/types.ts";
import type { StreamEvent } from "../src/sources/nats.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { assertGateEvent } from "./definition.ts";
import { rules, Serving } from "./serving.ts";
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

/** What a reader of the events knows of the gate of a budget. */
const heard = (nats: NatsStandIn, srv: Serving, nameOrId: string): string | undefined => {
  const id = nameOrId === "unassigned" || nameOrId === "bdg_unassigned" ? "bdg_unassigned" : nameOrId.startsWith("bdg_") ? nameOrId : srv.budgetId(nameOrId);
  return nats.consumerState().get(id);
};
const isAbout = (id: string) => ({ event }: { readonly event: StreamEvent }): boolean => "gate" in event && event.gate.kind === "budget" && event.gate.budget === id;
const isRemovalOf = (id: string) => ({ event }: { readonly event: StreamEvent }): boolean => event.type === "broam.gate.removed" && "budget" in event && event.budget === id;

/** Has threads use some of Claude's week, in percent of it, in the next five minutes. */
async function spend(srv: Serving, used: number, by: Readonly<Record<string, number>>): Promise<void> {
  const start = intervalAt(srv.clock.now);
  for (const [thread, percent] of Object.entries(by)) srv.xolotl.log.push({ at: start + 10, client: "agents/build-box", provider: "claude", session: sessionDigest("claude-code", thread), model: "claude-opus-5-6", price: percent * 10 });
  srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used, resetsAt: MONDAY + WEEK, length: WEEK }] });
  srv.clock.now = start + INTERVAL;
  await srv.broam.look();
}

/** Storefront has 40% and used 30, Billing has 30% and used 18, and work without a budget has the other 20% and used 5. */
async function setupBase(srv: Serving): Promise<void> {
  const half = MONDAY + 3.5 * DAY;
  const resetsAt = MONDAY + WEEK;
  srv.clock.now = MONDAY + DAY;
  srv.xolotl.availableFrom = MONDAY + DAY;
  srv.xolotl.reads.push({ at: MONDAY + DAY - MINUTE, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
  await srv.broam.look();

  await srv.apply([
    { op: "budget.create", ref: "storefront", name: "Storefront", kind: "ongoing", share: 40, lends: false, rules: rules({ projects: [{ workspace: srv.box.id, project: "shop" }] }) },
    { op: "budget.create", ref: "billing", name: "Billing", kind: "ongoing", share: 30, lends: false, rules: rules({ projects: [{ workspace: srv.box.id, project: "billing" }] }) },
    { op: "budget.update", budget: "bdg_unassigned", lends: false },
  ]);

  for (const [id, project, title] of [["t-sf", "shop", "SECRET-THREAD-TITLE-SF"], ["t-bill", "billing", "SECRET-THREAD-TITLE-BILL"], ["t-un", "other", "SECRET-THREAD-TITLE-UN"]] as const) {
    await srv.thread(id, { project, title, conversations: [{ driver: "claudeAgent", id }] });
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
    const stepUsed = Math.round(((53 * (i + 1)) / 4) * 10) / 10;
    srv.xolotl.reads.push({ at: start + INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d", used: stepUsed, resetsAt, length: WEEK }] });
  }
  srv.clock.now = half;
  await srv.broam.look();
  await srv.learn();
  await until(async () => (await srv.broam.look(), (await srv.overview()).workspaces[0]!["without-thread-7d-usd"] === 0));
}

suite("gate events end to end", () => {
  test("publishes valid open, narrowed, and closed gate events with zero person, prompt, or thread-title leakage", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    try {
      await setupBase(srv);
      await until(() => nats.readyCount >= 1);
      await sleep(30);
      assert.equal(nats.stream.length, 0, "all gates start open — no events invented");

      // Storefront comes close to its share while all together come close to the reserve.
      await spend(srv, 81, { "t-sf": 8, "t-bill": 8, "t-un": 12 });
      await until(() => heard(nats, srv, "Storefront") === "narrowed");
      await spend(srv, 83.5, { "t-sf": 2.5 });
      await until(() => heard(nats, srv, "Storefront") === "closed");
      await srv.apply([{ op: "budget.update", budget: srv.budgetId("Storefront"), share: 50 }]);
      await until(() => heard(nats, srv, "Storefront") === "open");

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
      for (const g of apiGates.budgets) {
        if (g.kind === "budget") {
          assert.equal(heard(nats, srv, g.budget) ?? "open", g.state, `a reader knows of ${g.budget} what GET /v1/gates says`);
        }
      }
    } finally {
      await srv.stop();
    }
  });

  test("says at once, without a pass, that what starts and turns set aside fills a budget or the last that it can borrow, and that it is given back", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    const start = async (id: string): Promise<string> => {
      const answer = await askStart(srv, { "request-id": id, owner: srv.budgetId("Storefront"), "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(answer.status, "admitted", id);
      return answer.start;
    };
    try {
      await setupBase(srv);
      await spend(srv, 72, { "t-sf": 9.2, "t-bill": 9.8 });
      assert.equal(heard(nats, srv, "Storefront") ?? "open", "open");

      // Each is expected to use half a percent, and 0.8 are left of the share.
      const first = await start("first");
      await sleep(30);
      assert.equal(heard(nats, srv, "Storefront") ?? "open", "open");
      const second = await start("second");
      await until(() => heard(nats, srv, "Storefront") === "closed");
      await deleteStart(srv, second);
      await until(() => heard(nats, srv, "Storefront") === "open");
      await start("second again");
      await until(() => heard(nats, srv, "Storefront") === "closed");
      await deleteStart(srv, first);
      await until(() => heard(nats, srv, "Storefront") === "open");

      // The share is used up, and half of what Billing has left can be borrowed, which a start has done. A turn takes the rest.
      await srv.apply([{ op: "budget.update", budget: srv.budgetId("Billing"), lends: true }]);
      await spend(srv, 73, { "t-sf": 1 });
      const model = { instance: "claudeAgent", model: "claude-opus-5-6" };
      const storefrontId = srv.budgetId("Storefront");
      const thread = { id: "t-claim", project: "shop", title: "a turn on a loan", model, ranAt: srv.clock.now, conversations: [{ driver: "claudeAgent", id: "conv-claim" }], runs: [] };
      srv.box.setThread(thread);
      const gate = async (): Promise<string> => (await gatesOf(srv)).budgets.find((one) => one.kind === "budget" && one.budget === storefrontId)!.state;
      srv.broam.checkGates();
      await until(() => heard(nats, srv, "Storefront") === "open");
      assert.equal(await gate(), "open", "on a loan");
      srv.box.setThread({ ...thread, runs: [{ id: "r-claim", status: "running", askedAt: srv.clock.now, startedAt: srv.clock.now, endedAt: null, model, conversation: "conv-claim", message: "m-claim" }] });
      const turn = await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-claim", thread: "t-claim", model: "claude-opus-5-6", "waits-for": 1500 });
      assert.equal(turn.action, "begin");
      await until(() => heard(nats, srv, "Storefront") === "closed");
      assert.equal(await gate(), "closed");
    } finally {
      await srv.stop();
    }
  });

  test("publishes that a provider's limit lets work through again at its reset without any pass or HTTP call", async () => {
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
      await srv.apply([{ op: "budget.create", name: "Storefront", kind: "ongoing", share: 40, rules: rules() }]);
      await until(() => nats.consumerState().get(POOL) === "closed");
      // Nothing is asked and no pass is made. Broam wakes by itself at the reset, well before its next look.
      await until(() => nats.consumerState().get(POOL) === "open", 3500);
      assert.ok(Date.now() < resetAt * 1000 + 1500, "it is said at the reset and not at the next look");
      const opened = nats.stream.findLast((m) => "gate" in m.event && m.event.gate.kind === "provider" && m.event.gate.pool === POOL)!;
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
      await setupBase(srv);
      // Hook, start, and pass all complete swiftly despite slow/unreachable NATS!
      const t0 = performance.now();
      const s = await askStart(srv, { "request-id": "fast-1", owner: srv.budgetId("Storefront"), "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s.status, "admitted");
      await srv.broam.look();
      assert.ok(performance.now() - t0 < 400, "silent/slow NATS never blocks starts or passes");

      // The gate closes, opens and closes while NATS is away: nothing piles up.
      await spend(srv, 64, { "t-sf": 11 });
      await srv.apply([{ op: "budget.update", budget: srv.budgetId("Storefront"), share: 45 }]);
      await spend(srv, 70, { "t-sf": 6 });
      assert.equal(nats.stream.length, 0);

      // Bring NATS back with lost acknowledgements -> stores once on stream, loses ack -> restart Broam -> allow ack -> exact same Nats-Msg-Id deduplicates!
      nats.delayMs = 0;
      nats.loseAck = true;
      nats.isSilent = false;
      const isStorefront = isAbout(srv.budgetId("Storefront"));
      await until(() => nats.stream.some(isStorefront));
      const beforeRestart = nats.stream.find(isStorefront)!;
      assert.equal(nats.stream.filter(isStorefront).length, 1, "coalesced rapid transitions into single present-state event");

      await srv.restart();
      nats.loseAck = false;
      await until(() => nats.attempts.some((a) => a.msgId === beforeRestart.msgId && a.duplicate));
      await sleep(50);
      assert.equal(nats.stream.filter(isStorefront).length, 1, "post-restart retry used exact same Nats-Msg-Id and deduplicated");
      assert.equal(heard(nats, srv, "Storefront"), "closed");
    } finally {
      await srv.stop();
    }
  });

  test("Round 1 r5093120982: budget.close emits broam.gate.removed with retry and restart dedup, and budget.reopen announces the gate anew", async () => {
    const nats = new NatsStandIn();
    const srv = await Serving.start(false, (one) => {
      one.events = nats;
      one.eventRetryMs = 20;
    });
    try {
      await setupBase(srv);
      await until(() => nats.readyCount >= 1);

      await spend(srv, 66, { "t-bill": 13 });
      const billing = srv.budgetId("Billing");
      await until(() => nats.consumerState().get(billing) === "closed");

      // Close billing while NATS loses acknowledgements, restart Broam, then allow acks -> single deduplicated broam.gate.removed!
      nats.loseAck = true;
      await srv.apply([{ op: "budget.close", budget: billing }]);
      await until(() => nats.attempts.filter(isRemovalOf(billing)).length >= 2);
      const beforeRestart = nats.stream.find(isRemovalOf(billing))!;
      assert.ok(beforeRestart !== undefined);

      await srv.restart();
      nats.loseAck = false;
      await until(() => nats.attempts.some((a) => a.msgId === beforeRestart.msgId && a.duplicate));
      await sleep(50);

      const removedMsgs = nats.stream.filter(isRemovalOf(billing));
      assert.equal(removedMsgs.length, 1, "broam.gate.removed deduplicates by Nats-Msg-Id across restart");
      assert.equal(isKnownEvent(removedMsgs[0]!.event), true);
      assertGateEvent(removedMsgs[0]!.event);
      assert.doesNotMatch(removedMsgs[0]!.body, /SECRET-THREAD-TITLE|Ana Lee|issuer|subject|prompt/iu);
      assert.equal(nats.consumerState().has(billing), false, "consumer drops removed budget's gate");
      assert.equal((await gatesOf(srv)).budgets.some((g) => g.kind === "budget" && g.budget === billing), false);

      // Reopen billing -> announces billing's present gate state anew with a fresh monotonic ID!
      await srv.apply([{ op: "budget.reopen", budget: billing, share: 30 }]);
      await until(() => nats.consumerState().has(billing));
      const expectedBilling = (await gatesOf(srv)).budgets.find((g) => g.kind === "budget" && g.budget === billing)!;
      assert.equal(nats.consumerState().get(billing), expectedBilling.state, "budget.reopen announces restored budget's present gate state");
      const lastBilling = nats.stream.findLast(isAbout(billing))!;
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
      await setupBase(srv);
      const s = await askStart(srv, { "request-id": "no-nats-1", owner: srv.budgetId("Storefront"), "work-type": "building", models: [CLAUDE_MODEL] });
      assert.equal(s.status, "admitted");
    } finally {
      await srv.stop();
    }
  });
});
