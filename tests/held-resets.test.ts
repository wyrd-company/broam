import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { ResetEvent } from "../src/interface/gate-events.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { assertGateEvent } from "./definition.ts";
import { Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

test("a held reset is on the page with when to claim it, and is announced once for each reason, also after a lost answer and a restart", async () => {
  const nats = new NatsStandIn();
  const broam = await Serving.start(false, (one) => {
    [one.events, one.eventRetryMs] = [nats, 20];
  });
  try {
    const expires = MONDAY + 5.5 * DAY;
    const said = (): ResetEvent[] => nats.stream.flatMap(({ event }) => (event.type === "broam.reset.due" ? [event as ResetEvent] : []));
    let [count, resetsAt] = [2, MONDAY + WEEK];
    const reads = (used: number): void => void broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", heldResets: [{ expiresAt: expires, count, refills: ["7d"] }], windows: [{ name: "7d", used, resetsAt, length: WEEK }] });
    const look = async (used: number): Promise<void> => {
      broam.clock.now += INTERVAL;
      reads(used);
      await broam.broam.look();
    };
    const held = async () => (await broam.person("overview", {})).resets;
    await broam.thread("one");
    await broam.work(MONDAY + DAY, { one: 0.25 });
    await look(6);
    const iso = new Date(expires * 1000).toISOString().replace(".000Z", "Z");
    assert.deepEqual(await held(), [{ provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: ["claude/7d"], count: 2, "expires-at": iso, "claim-by": null, because: null, pool: null }]);

    // One percent an hour comes to its reserve before the week and the held reset end, and until then a claim would throw away what is left.
    await broam.work(MONDAY + 2.5 * DAY, { one: 1.2 });
    await look(49);
    assert.ok((await broam.person("overview", {})).division.pools[0]!["reaches-reserve-at"] !== null);
    assert.deepEqual([(await held())[0]!["claim-by"], said()], [null, []]);
    nats.loseAck = 1;
    await look(90);
    const [due] = await held();
    assert.deepEqual([due!.because, due!.pool, Date.parse(due!["claim-by"]!) / 1000], ["runs-out", "claude/7d", broam.clock.now]);
    await until(() => said().length === 1 && nats.attempts.filter(({ event }) => event.type === "broam.reset.due").length === 2);
    assertGateEvent(said()[0]!);
    assert.deepEqual([said()[0]!.because, said()[0]!.pool, said()[0]!["expires-at"]], ["runs-out", "claude/7d", iso]);
    await look(91);
    await broam.restart();
    await look(91);

    // Somebody claims one, so the week begins anew. Then the other is about to go.
    [count, resetsAt] = [1, broam.clock.now + WEEK];
    await look(0);
    assert.equal((await held())[0]!["claim-by"], null);
    await broam.work(expires - DAY + HOUR, {});
    await look(0);
    await until(() => nats.stream.some(({ event }) => event.type === "broam.reset.due" && (event as ResetEvent).because === "expires") || nats.attempts.length > 50);
    assert.deepEqual(said().map(({ because }) => because), ["runs-out", "expires"]);
  } finally {
    await broam.stop();
  }
});

test("after a start nothing is said to be claimed before the provider's present list was read, and what is gone by then is never said", async () => {
  const nats = new NatsStandIn();
  const broam = await Serving.start(false, (one) => {
    [one.events, one.eventRetryMs] = [nats, 20];
  });
  try {
    const { xolotl, clock } = broam;
    const reads = (heldResets: { readonly expiresAt: number; readonly count: number }[]): void => void xolotl.reads.push({ at: clock.now - MINUTE, provider: "claude", heldResets, windows: [{ name: "7d", used: 3, resetsAt: MONDAY + WEEK, length: WEEK }] });
    const resets = async () => (await broam.person("overview", {})).resets.map(({ because }) => because);
    const said = (): number => nats.attempts.filter(({ event }) => event.type === "broam.reset.due").length;
    nats.isSilent = true;
    clock.now = MONDAY + HOUR;
    reads([{ expiresAt: clock.now + 10 * HOUR, count: 1 }]);
    await broam.broam.look();
    assert.deepEqual(await resets(), ["expires"]);
    await broam.halt();

    // Somebody claims it while Broam is stopped. Broam starts before it can ask Xolotl.
    reads([]);
    nats.isSilent = false;
    xolotl.isSilent = true;
    await broam.restart();
    await broam.broam.look().catch(() => undefined);
    await until(() => nats.readyCount > 0);
    await sleep(60);
    assert.deepEqual([await resets(), said()], [[null], 0], "it is remembered, and nobody is told to claim it");
    xolotl.isSilent = false;
    await broam.broam.look();
    await sleep(60);
    assert.deepEqual([await resets(), said()], [[], 0]);

    // While Xolotl does not answer, the list is as old as its last answer.
    reads([{ expiresAt: clock.now + 9 * HOUR, count: 1 }]);
    await broam.broam.look();
    await until(() => said() === 1);
    xolotl.isSilent = true;
    await broam.broam.look().catch(() => undefined);
    assert.deepEqual(await resets(), [null]);
    clock.now += 9 * HOUR;
    assert.deepEqual(await resets(), [], "it has expired");
  } finally {
    await broam.stop();
  }
});

for (const [name, isPlaced] of [["Xolotl 0.9.6", true], ["an older Xolotl", false]] as const) {
  test(`two Fable resets that expire together are never offered for Claude's week, with ${name}`, async () => {
    const nats = new NatsStandIn();
    const broam = await Serving.start(false, (one) => {
      [one.events, one.eventRetryMs] = [nats, 20];
    });
    try {
      const expires = MONDAY + 6.5 * DAY;
      const iso = new Date(expires * 1000).toISOString().replace(".000Z", "Z");
      const reset = { expiresAt: expires, count: 1, ...(isPlaced ? { refills: ["7d-fable"], givesBackWeekly: true } : {}) };
      let held = [reset, reset];
      let fableResets = MONDAY + WEEK;
      const look = async (claude: number, fable: number): Promise<void> => {
        broam.clock.now += INTERVAL;
        broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", heldResets: held, windows: [{ name: "7d", used: claude, resetsAt: MONDAY + WEEK, length: WEEK }, { name: "7d-fable", used: fable, resetsAt: fableResets, length: WEEK }] });
        await broam.broam.look();
      };
      const resets = async () => (await broam.person("overview", {})).resets.map(({ name: called, refills, count, "expires-at": expiry, because, pool }) => ({ called, refills, count, expiry, because, pool }));
      const said = (): ResetEvent[] => nats.stream.flatMap(({ event }) => (event.type === "broam.reset.due" ? [event as ResetEvent] : []));
      const listed = { called: isPlaced ? "Fable reset" : "Claude reset", refills: isPlaced ? ["claude/7d-fable"] : null, count: 2, expiry: iso, because: null, pool: null };

      await broam.thread("one");
      broam.clock.now = MONDAY + 2 * DAY;
      await look(60, 40);
      assert.deepEqual(await resets(), [listed]);
      await look(95, 40);
      assert.deepEqual(await resets(), [listed], "Claude's week is down to its reserve, and no claim would refill it");

      await look(95, 92);
      const due = { ...listed, because: "runs-out", pool: "claude/7d-fable" };
      assert.deepEqual(await resets(), [isPlaced ? due : listed]);

      // One is claimed. Fable's week begins anew, and Claude's goes on with less used.
      const pool = async () => (await broam.person("overview", {})).division.pools.find(({ id }) => id === "claude/7d")!;
      const began = (await pool())["began-at"];
      held = [reset];
      fableResets = broam.clock.now + WEEK;
      await look(55, 0);
      assert.deepEqual(await resets(), [{ ...listed, count: 1 }]);
      assert.deepEqual([(await pool())["began-at"], (await pool()).used], [began, 55]);

      for (let times = 0; times < 4; times++) await look(56, 1);
      assert.equal((await pool())["began-at"] === began, isPlaced, "without the list nothing shows that it was claimed");

      broam.clock.now = expires - DAY;
      await look(60, 5);
      assert.deepEqual(await resets(), [{ ...listed, count: 1, because: "expires" }]);
      await until(() => said().length === (isPlaced ? 2 : 1));
      said().forEach(assertGateEvent);
      assert.deepEqual(said().map((event) => [event.name, event.because, event.pool]), [...(isPlaced ? [["Fable reset", "runs-out", "claude/7d-fable"]] : []), [listed.called, "expires", null]]);
    } finally {
      await broam.stop();
    }
  });
}
