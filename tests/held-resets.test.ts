import assert from "node:assert/strict";
import { test } from "node:test";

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
    const reads = (used: number): void => void broam.xolotl.reads.push({ at: broam.clock.now - MINUTE, provider: "claude", heldResets: [{ expiresAt: expires, count: 2 }], windows: [{ name: "7d", used, resetsAt: MONDAY + WEEK, length: WEEK }] });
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
    assert.deepEqual(await held(), [{ provider: { id: "claude", name: "Claude" }, count: 2, "expires-at": iso, "claim-by": null, because: null, pool: null }]);

    // One percent an hour comes to its reserve before the week and the held reset end.
    await broam.work(MONDAY + 2.5 * DAY, { one: 1.2 });
    nats.loseAck = 1;
    await look(49);
    const [due] = await held();
    assert.deepEqual([due!.because, due!.pool], ["runs-out", "claude/7d"]);
    assert.ok(Date.parse(due!["claim-by"]!) / 1000 < expires);
    await until(() => said().length === 1 && nats.attempts.filter(({ event }) => event.type === "broam.reset.due").length === 2);
    assertGateEvent(said()[0]!);
    assert.deepEqual([said()[0]!.because, said()[0]!.pool, said()[0]!["expires-at"]], ["runs-out", "claude/7d", iso]);
    await look(50);
    await broam.restart();
    await look(50);

    // The work stops, so the week will last, and then the held reset is about to go.
    await broam.work(expires - DAY + HOUR, {});
    await look(50);
    await until(() => nats.stream.some(({ event }) => event.type === "broam.reset.due" && (event as ResetEvent).because === "expires") || nats.attempts.length > 50);
    assert.deepEqual(said().map(({ because }) => because), ["runs-out", "expires"]);
  } finally {
    await broam.stop();
  }
});
