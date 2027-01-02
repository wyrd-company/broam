import assert from "node:assert/strict";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { UNASSIGNED } from "../budgets/division.ts";
import type { ReadyEvent, ResetEvent } from "../interface/gate-events.generated.ts";
import { isKnownEvent } from "../interface/gate-events.ts";
import { DAY, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { TurnStore, type StoredGateState } from "../store/turn-store.ts";
import { assertGateEvent } from "../../tests/definition.ts";
import { NatsStandIn } from "../../tests/stand-ins/nats.ts";
import { CLAUDE, divided, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { until } from "../../tests/until.ts";
import { GateEvents, gateEventId } from "./gates.ts";

const A = "bdg_01K0AAAAAAAAAAAAAAAAAAAAAA";
const B = "bdg_01K0BBBBBBBBBBBBBBBBBBBBBB";
/** The ID of an event about a budget. */
const idOfGate = (budget: string, state: StoredGateState["state"], number: number): string => gateEventId({ budget, pool: "", state, number });
const SILENT_LOG = { good: () => undefined, bad: () => undefined, plain: () => undefined };

const keeping = (...given: Parameters<typeof divided>): ReturnType<typeof divided> => {
  const division = divided(...given);
  return { ...division, keeps: new Set([...division.budgets.keys(), UNASSIGNED]) };
};

suite("gate events persistence and publisher", () => {
  test("seeds initial open gates without publishing, publishes initial closed/narrowed gates, and increments deterministically on state changes", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    const week = keeping({ [A]: 40, [B]: 40 });
    let now: Seconds = MONDAY;
    let current = standing(week, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 10, none: 5 }, resetsIn: 3.5 * DAY })]);
    const events = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    try {
      events.start();
      await until(() => nats.readyCount === 1);
      await sleep(30);
      assert.equal(nats.stream.length, 0, "initial open gates invent no opened events");
      assert.equal(store.gateStates().length, 4);

      // Budget a is close to its share, while all together are close to the reserve.
      now += 60;
      current = standing(week, [poolOf(CLAUDE, { by: { [A]: 37, [B]: 35, none: 8 }, resetsIn: 3.5 * DAY })]);
      events.sync();
      await until(() => nats.stream.length === 1);
      const e1 = nats.stream[0]!;
      assert.equal(e1.subject, "broam.gate.narrowed");
      assert.equal(e1.msgId, idOfGate(A, "narrowed", 1));
      assert.equal(e1.event.id, e1.msgId);
      assert.equal(isKnownEvent(e1.event), true);
      assertGateEvent(e1.event);
      assert.notEqual(e1.event.type, "broam.gate.removed");
      if ("gate" in e1.event) {
        assert.equal(e1.event.gate.state, "narrowed");
        assert.equal(e1.event.gate.reopens, null);
      }

      // Syncing again with the same state invents nothing and does not change the row's sequence number.
      now += 60;
      events.sync();
      await sleep(30);
      assert.equal(nats.stream.length, 1);

      // Close budget a (all together are far from the reserve then, so b stays open).
      now += 60;
      current = standing(week, [poolOf(CLAUDE, { by: { [A]: 40, [B]: 18, none: 5 }, resetsIn: 3.5 * DAY })]);
      events.sync();
      await until(() => nats.stream.length === 2);
      const e2 = nats.stream[1]!;
      assert.equal(e2.subject, "broam.gate.closed");
      assert.equal(e2.msgId, idOfGate(A, "closed", 2));
      assertGateEvent(e2.event);

      // Open budget a again.
      now += 60;
      current = standing(week, [poolOf(CLAUDE, { by: { [A]: 5, [B]: 5, none: 5 }, resetsIn: 3.5 * DAY })]);
      events.sync();
      await until(() => nats.stream.length === 3);
      const e3 = nats.stream[2]!;
      assert.equal(e3.subject, "broam.gate.opened");
      assert.equal(e3.msgId, idOfGate(A, "open", 3));
      assertGateEvent(e3.event);
      assert.equal(nats.consumerState().get(A), "open");
    } finally {
      await events.stop();
      store.close();
    }
  });

  test("re-sends the exact same event and Nats-Msg-Id after lost ack and restart without duplicating on JetStream", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    const week = keeping({ [A]: 40, [B]: 40 });
    let now: Seconds = MONDAY;
    let current = standing(week, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 10 }, resetsIn: 3.5 * DAY })]);

    const first = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    first.start();
    await until(() => nats.readyCount === 1);

    // Lose acknowledgements while closing budget a.
    nats.loseAck = true;
    now += 60;
    current = standing(week, [poolOf(CLAUDE, { by: { [A]: 40, [B]: 10 }, resetsIn: 3.5 * DAY })]);
    first.sync();
    await until(() => nats.attempts.length >= 2);
    // Stop Broam before any ack succeeds (simulating crash/restart right after lost ack!).
    await first.stop();
    assert.equal(nats.stream.length, 1, "JetStream deduplicated repeated attempts by Nats-Msg-Id");
    assert.equal(nats.attempts[0]!.msgId, nats.attempts[1]!.msgId);
    assert.deepEqual(nats.attempts[0]!.event, nats.attempts[1]!.event);
    assert.equal(store.pendingGateStates().length, 1, "unacked state persists in TurnStore across restart");

    // Restart with NATS now acknowledging, and with a later clock (must keep original event timestamp and ID!).
    nats.loseAck = false;
    now += 300;
    const second = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    try {
      second.start();
      await until(() => store.pendingGateStates().length === 0);
      assert.equal(nats.stream.length, 1, "post-restart retry carries exact same Nats-Msg-Id and deduplicates");
      assert.equal(nats.attempts.at(-1)!.msgId, nats.stream[0]!.msgId);
      assert.equal(nats.attempts.at(-1)!.event.at, nats.stream[0]!.event.at);
      assert.equal(nats.consumerState().get(A), "closed");
    } finally {
      await second.stop();
      store.close();
    }
  });

  test("silent NATS never blocks sync() and coalesces multiple transitions into one present-state event", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    nats.isSilent = true;
    const week = keeping({ [A]: 40, [B]: 40 });
    let now: Seconds = MONDAY;
    let current = standing(week, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 10 }, resetsIn: 3.5 * DAY })]);
    const events = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 25 });
    try {
      events.start();
      // Bounce open -> closed -> open -> narrowed while NATS is completely unreachable.
      for (const next of [
        standing(week, [poolOf(CLAUDE, { by: { [A]: 40, [B]: 10 }, resetsIn: 3.5 * DAY })]),
        standing(week, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 10 }, resetsIn: 3.5 * DAY })]),
        standing(week, [poolOf(CLAUDE, { by: { [A]: 37, [B]: 35, none: 8 }, resetsIn: 3.5 * DAY })]),
      ]) {
        now += 30;
        current = next;
        const started = performance.now();
        events.sync();
        assert.ok(performance.now() - started < 100, "sync() never blocks on silent NATS");
      }
      assert.equal(store.pendingGateStates().length, 1, "one row per gate — nothing piles up without end");
      assert.equal(store.pendingGateStates()[0]!.number, 3);
      assert.equal(store.pendingGateStates()[0]!.state, "narrowed");

      // Bring NATS back -> only the single present-state event (number 3, narrowed) goes out!
      nats.isSilent = false;
      await until(() => store.pendingGateStates().length === 0);
      assert.equal(nats.stream.length, 1);
      assert.equal(nats.stream[0]!.subject, "broam.gate.narrowed");
      assert.equal(nats.stream[0]!.msgId, idOfGate(A, "narrowed", 3));
      assertGateEvent(nats.stream[0]!.event);
      assert.equal(nats.consumerState().get(A), "narrowed");
    } finally {
      await events.stop();
      store.close();
    }
  });

  test("publishes broam.gate.removed with retry and dedup for a removed budget, and announces the gate anew when undone", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    let now: Seconds = MONDAY;
    const withB = keeping({ [A]: 40, [B]: 40 });
    const withoutB = keeping({ [A]: 40 });
    let current = standing(withB, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 40 }, resetsIn: 3.5 * DAY })]);
    const first = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    first.start();
    await until(() => nats.stream.length === 1);
    assert.equal(nats.stream[0]!.subject, "broam.gate.closed");
    assert.equal(nats.consumerState().get(B), "closed");

    // Remove budget b while NATS loses acks; restart must retry the exact same broam.gate.removed ID.
    nats.loseAck = true;
    now += 30;
    current = standing(withoutB, [poolOf(CLAUDE, { by: { [A]: 10 }, resetsIn: 3.5 * DAY })]);
    first.sync();
    await until(() => nats.attempts.filter(({ subject }) => subject === "broam.gate.removed").length >= 2);
    await first.stop();
    const removedAttempts = nats.attempts.filter(({ subject }) => subject === "broam.gate.removed");
    assert.equal(removedAttempts[0]!.msgId, idOfGate(B, "removed", 2));
    assert.equal(removedAttempts[0]!.msgId, removedAttempts[1]!.msgId);
    assert.equal(store.pendingGateStates().length, 1);

    nats.loseAck = false;
    now += 120;
    const second = new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    try {
      second.start();
      await until(() => store.pendingGateStates().length === 0);
      assert.equal(nats.stream.length, 2, "JetStream deduplicates broam.gate.removed across restart");
      const removed = nats.stream[1]!;
      assert.equal(removed.subject, "broam.gate.removed");
      assert.equal(removed.msgId, idOfGate(B, "removed", 2));
      assert.equal(isKnownEvent(removed.event), true);
      assertGateEvent(removed.event);
      assert.equal(nats.consumerState().has(B), false, "consumer drops removed budget's gate");

      // Undo removal (even if b returns open!): announces present state anew with monotonic number 3.
      now += 30;
      current = standing(withB, [poolOf(CLAUDE, { by: { [A]: 10, [B]: 5 }, resetsIn: 3.5 * DAY })]);
      second.sync();
      await until(() => nats.stream.length === 3);
      const restored = nats.stream[2]!;
      assert.equal(restored.subject, "broam.gate.opened");
      assert.equal(restored.msgId, idOfGate(B, "open", 3));
      assertGateEvent(restored.event);
      assert.equal(nats.consumerState().get(B), "open");
    } finally {
      await second.stop();
      store.close();
    }
  });

  test("retires a removed budget's gate also while its limit is absent, across a lost answer, a restart and an undo, and leaves the guard of that limit alone", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    let now: Seconds = MONDAY;
    const withB = keeping({ [A]: 40, [B]: 40 });
    const withoutB = keeping({ [A]: 40 });
    let current = standing(withB, [poolOf(CLAUDE, { by: { [A]: 10 }, used: 95, resetsIn: 3.5 * DAY })]);
    const make = (): GateEvents => new GateEvents({ store, sink: nats, standing: () => current, notices: () => [], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    const first = make();
    first.start();
    await until(() => nats.stream.length === 1);
    assert.deepEqual([nats.stream[0]!.msgId, [...nats.consumerState()]], ["gate:claude/7d:closed:1", [["claude/7d", "closed"]]]);

    now += 30;
    current = standing(withB, []);
    first.sync();
    await sleep(60);
    assert.equal(nats.stream.length, 1, "a limit that nothing was read of for a while keeps its guard as it was");

    nats.loseAck = true;
    now += 30;
    current = standing(withoutB, []);
    first.sync();
    await until(() => nats.attempts.filter(({ subject }) => subject === "broam.gate.removed").length >= 2, 1000);
    await first.stop();
    assert.deepEqual(new Set(nats.attempts.slice(1).map(({ msgId }) => msgId)), new Set([idOfGate(B, "removed", 1)]));
    assert.deepEqual(store.pendingGateStates().map(({ budget, state }) => [budget, state]), [[B, "removed"]]);

    nats.loseAck = false;
    now += 120;
    const second = make();
    try {
      second.start();
      await until(() => store.pendingGateStates().length === 0, 1000);
      assert.equal(nats.stream.length, 2, "the same ID again is no second event");
      assertGateEvent(nats.stream[1]!.event);

      now += 30;
      current = standing(withB, []);
      second.sync();
      await until(() => nats.stream.length === 3, 1000);
      assert.equal(nats.stream[2]!.msgId, idOfGate(B, "open", 2), "a budget that is back is announced anew, whatever is known of any limit");
      assertGateEvent(nats.stream[2]!.event);
      assert.deepEqual([...nats.consumerState()], [["claude/7d", "closed"], [B, "open"]]);
    } finally {
      await second.stop();
      store.close();
    }
  });

  test("says a notice once, with the same ID after a lost answer, and never one that is not so any more", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    const notice = (id: string): ResetEvent => ({ id, type: "broam.reset.due", at: "2027-03-01T09:00:00Z", provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: null, because: "expires", "claim-by": "2027-03-02T09:00:00Z", "expires-at": "2027-03-02T09:00:00Z", pool: null });
    let [now, notices]: [Seconds, ResetEvent[]] = [MONDAY, [notice("one"), notice("two")]];
    const events = new GateEvents({ store, sink: nats, standing: () => standing(keeping({ [A]: 40 }), []), notices: () => notices, now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    nats.isSilent = true;
    try {
      events.start();
      notices = [notice("two")];
      events.sync();
      nats.loseAck = 1;
      nats.isSilent = false;
      await until(() => nats.attempts.length === 2 && store.pendingNotices().length === 0);
      assert.deepEqual([nats.stream.map(({ msgId }) => msgId), nats.attempts.map(({ msgId }) => msgId)], [["two"], ["two", "two"]]);
      for (const next of [[], [notice("two")], []]) {
        notices = next;
        events.sync();
      }
      now += 6 * WEEK;
      events.sync();
      assert.deepEqual([store.pendingNotices(), nats.attempts.length], [[], 2]);
    } finally {
      await events.stop();
      store.close();
    }
  });

  test("says since when no event goes out once that has lasted a minute, also when NATS answers and takes none or went away unnoticed", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    const notice = (id: string): ResetEvent => ({ id, type: "broam.reset.due", at: "2027-03-01T09:00:00Z", provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: null, because: "expires", "claim-by": "2027-03-02T09:00:00Z", "expires-at": "2027-03-02T09:00:00Z", pool: null });
    let [now, worked, notices]: [Seconds, number, ResetEvent[]] = [MONDAY, 0, [notice("one")]];
    const events = new GateEvents({ store, sink: nats, standing: () => standing(keeping({ [A]: 40 }), []), notices: () => notices, now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 5, checkMs: 10, onWorks: () => void worked++ });
    const said = (): unknown[] => [events.works, events.stoppedSince, worked];
    nats.loseAck = true;
    try {
      assert.deepEqual(said(), [false, null, 0], "nobody knows yet");
      events.start();
      await until(() => nats.attempts.length > 1);
      now += MINUTE - 1;
      assert.deepEqual(said(), [false, null, 0]);
      now += 1;
      assert.deepEqual(said(), [false, MONDAY, 0], "it answers, and takes nothing");
      nats.loseAck = false;
      await until(() => events.works);
      assert.deepEqual(said(), [true, null, 1]);
      // It goes away while there is nothing to say.
      nats.isSilent = true;
      await until(() => !events.works);
      const since = now;
      now += 2 * MINUTE;
      assert.deepEqual(said(), [false, since, 1]);
      nats.isSilent = false;
      await until(() => events.works);
      assert.deepEqual(said(), [true, null, 2]);
    } finally {
      await events.stop();
      store.close();
    }
  });

  test("no event goes out for as long as one waits, also when NATS takes one of another kind", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    nats.refuses.add("broam.ready.released");
    let [now, worked, share]: [Seconds, number, number] = [MONDAY, 0, 40];
    const ready: ReadyEvent = { id: "ready:release-1", type: "broam.ready.released", at: "2027-03-01T09:00:00Z", "launch-id": "launch-1", owner: A, budget: A, item: { kind: "owner" } };
    const events = new GateEvents({ store, sink: nats, standing: () => standing(keeping({ [A]: share }), [poolOf(CLAUDE, { by: { [A]: 40 }, resetsIn: 3.5 * DAY })]), notices: () => [ready], now: () => now, log: SILENT_LOG, url: "nats://test", retryMs: 5, onWorks: () => void worked++ });
    try {
      events.start();
      await until(() => nats.stream.some(({ subject }) => subject === "broam.gate.closed"));
      now += MINUTE;
      assert.deepEqual([events.works, events.stoppedSince, worked], [false, MONDAY, 0]);
      share = 60;
      events.sync();
      await until(() => nats.stream.some(({ subject }) => subject === "broam.gate.opened"));
      assert.deepEqual([events.works, events.stoppedSince, worked], [false, MONDAY, 0], "a gate that is said changes nothing for the ready work");
      nats.refuses.clear();
      await until(() => events.works);
      assert.deepEqual([store.pendingNotices().length, events.stoppedSince, worked], [0, null, 1]);
    } finally {
      await events.stop();
      store.close();
    }
  });

  test("reads what there is to say when it says it: a notice that went meanwhile is not sent, and one that waits has its latest text", async () => {
    const store = new TurnStore(null);
    const nats = new NatsStandIn();
    const notice = (id: string, claimBy: string, at = "2027-03-01T09:00:00Z"): ResetEvent => ({ id, type: "broam.reset.due", at, provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: null, because: "expires", "claim-by": claimBy, "expires-at": claimBy, pool: null });
    let notices = [notice("one", "2027-03-02T09:00:00Z"), notice("two", "2027-03-02T09:00:00Z")];
    // A gate is closed, and is said first. While NATS takes its time with that, the first reset is claimed.
    const events = new GateEvents({ store, sink: nats, standing: () => standing(keeping({ [A]: 40 }), [poolOf(CLAUDE, { by: { [A]: 40 }, resetsIn: 3.5 * DAY })]), notices: () => notices, now: () => MONDAY, log: SILENT_LOG, url: "nats://test", retryMs: 20 });
    nats.isSilent = true;
    nats.onPublish = (event) => {
      if (event.type !== "broam.gate.closed") return;
      notices = [notice("two", "2027-03-02T07:00:00Z", "2027-03-01T10:00:00Z")];
      events.sync();
    };
    try {
      events.start();
      notices = [notice("one", "2027-03-02T09:00:00Z"), notice("two", "2027-03-02T08:00:00Z")];
      events.sync();
      nats.isSilent = false;
      await until(() => nats.stream.length === 2 && store.pendingNotices().length === 0);
      await sleep(50);
      assert.deepEqual(nats.attempts.map(({ msgId }) => msgId).slice(1), ["two"]);
      const said = nats.stream[1]!.event as ResetEvent;
      assert.deepEqual([said["claim-by"], said.at], ["2027-03-02T07:00:00Z", "2027-03-01T09:00:00Z"], "since when it was so stays");
    } finally {
      await events.stop();
      store.close();
    }
  });
});
