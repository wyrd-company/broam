import assert from "node:assert/strict";
import { after, suite, test } from "node:test";

import { XolotlStandIn } from "../../tests/stand-ins/xolotl.ts";
import { Xolotl, XolotlError } from "../sources/xolotl.ts";
import { Store } from "../store/store.ts";
import type { PoolState } from "./measure.ts";
import { Pools, type Pool } from "./pools.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "./types.ts";

/** A Monday at 09:02:10 UTC, inside an interval. */
const RESET = Date.UTC(2027, 2, 1, 9, 2, 10) / 1000;

const stops: (() => Promise<void>)[] = [];
after(async () => void (await Promise.all(stops.map((stop) => stop()))));

/** Xolotl with a Claude week that one session works in at one percent an hour, read every five minutes. */
async function world(): Promise<{ xolotl: XolotlStandIn; clock: { now: Seconds }; live: (until: Seconds) => void }> {
  const clock = { now: RESET };
  const xolotl = await XolotlStandIn.start(() => clock.now);
  stops.push(() => xolotl.stop());
  let done = RESET;
  const live = (until: Seconds): void => {
    for (; done < until; done += 100) {
      xolotl.log.push({ at: done, price: 10 / 36, session: done % 400 < 200 ? "a" : "b" });
      const read = (used: number): void => void xolotl.reads.push({ at: done, provider: "claude", windows: [{ name: "7d", used, resetsAt: RESET + WEEK, length: WEEK }] });
      // The provider is read between requests too, so not every reading is the last of its interval.
      if (done % 3 === 0) read(Math.floor((done - RESET) / HOUR));
    }
    clock.now = until;
  };
  return { xolotl, clock, live };
}

const poolsOf = (xolotl: XolotlStandIn, now: () => Seconds, store = new Store(null)): { pools: Pools; store: Store } => ({ store, pools: new Pools(store, new Xolotl(xolotl.url, async () => xolotl.key), [], now) });
const stateOf = (pools: readonly Pool[], id = "claude/7d"): PoolState => pools.find((pool) => pool.id === id)?.state ?? assert.fail(`${id} is not there`);
const charged = (state: PoolState): number => state.present!.charges.reduce((sum, { percent }) => sum + percent, 0);

suite("reading Xolotl", () => {
  test("a first start in the middle of an interval shows the week so far", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 2 * DAY + 400);
    const { pools, store } = poolsOf(xolotl, () => clock.now);
    await pools.read();
    const state = stateOf(pools.all());
    assert.equal(state.used, 48);
    assert.equal(state.present!.start, RESET);
    // The interval that the week began in belongs to the week before.
    assert.equal(store.intervals()[0]!.start, RESET - 130 + INTERVAL);
    assert.equal(store.intervals().at(-1)!.start, RESET - 130 + 2 * DAY);
    assert.ok(Math.abs(charged(state) + state.present!.before - 48) < 1.001);
  });

  test("a first start without a known beginning takes the interval in progress, and the earlier ones once a reading gives it", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 10 * HOUR);
    const known = xolotl.reads.splice(0);
    const { pools, store } = poolsOf(xolotl, () => clock.now);
    await pools.read();
    assert.deepEqual(store.intervals(), []);
    clock.now += INTERVAL;
    await pools.read();
    assert.equal(store.intervals().length, 1);
    assert.deepEqual(pools.all(), []);

    xolotl.reads.push(...known);
    await pools.read();
    assert.equal(store.intervals()[0]!.start, RESET - 130 + INTERVAL);
    assert.equal(store.intervals().length, 10 * 12);
    assert.ok(charged(stateOf(pools.all())) > 8);
  });

  test("a stop of an hour changes nothing once Broam is back", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 7 * HOUR);
    const running = poolsOf(xolotl, () => clock.now);
    const stopped = poolsOf(xolotl, () => clock.now);
    for (let minute = 0; minute < 100; minute++) {
      live(clock.now + MINUTE);
      await running.pools.read();
      if (minute < 20 || minute >= 80) await stopped.pools.read();
      if (minute === 79) assert.notDeepEqual(stateOf(stopped.pools.all()), stateOf(running.pools.all()), "the stop has to be seen while it lasts");
    }
    assert.deepEqual(stopped.pools.all(), running.pools.all());
    assert.deepEqual(stopped.store.intervals(), running.store.intervals());
    const state = stateOf(running.pools.all());
    assert.equal(state.used, 8);
    const { present } = state;
    assert.ok(Math.abs(charged(state) + (present!.outside ?? 0) + present!.before + state.notDivided - 8) < 0.001);
  });

  test("a pool that another system reports later is measured from its first reading", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 5 * HOUR);
    const { pools, store } = poolsOf(xolotl, () => clock.now);
    await pools.read();
    const gemini = (used: number): void => store.recordReadings([{ provider: "antigravity", window: "gemini-weekly", length: WEEK, at: clock.now, used, resetsAt: RESET + 3 * DAY }], true);
    gemini(15);
    await pools.read();
    assert.equal(store.intervals()[0]!.start, RESET - 130 - 4 * DAY + INTERVAL, "its week began before Claude's");
    const host = "daily-cloudcode-pa.googleapis.com";
    for (let minute = 0; minute < 60; minute++) xolotl.log.push({ at: clock.now + minute * MINUTE, provider: host, model: "gemini-3.8-flash", session: "g", price: 1 });
    clock.now += HOUR + INTERVAL;
    gemini(21);
    clock.now += INTERVAL;
    await pools.read();
    const state = stateOf(pools.all(), "antigravity/gemini-weekly");
    assert.equal(state.present!.before, 15);
    assert.equal(state.used, 21);
    assert.ok(state.present!.charges.every(({ session }) => session === "g"));
    assert.ok(Math.abs(charged(state) + (state.present!.outside ?? 0) - 6) < 0.001);
  });

  test("Xolotl's silence is kept with its beginning, and ends with its next answer", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + HOUR);
    const { pools, store } = poolsOf(xolotl, () => clock.now);
    await pools.read();
    xolotl.isSilent = true;
    const since = (clock.now += MINUTE);
    for (let minute = 0; minute < 3; minute++, clock.now += MINUTE) await assert.rejects(pools.read(), (error: unknown) => error instanceof XolotlError && error.kind === "silent" && /does not answer/u.test(error.message));
    assert.equal(store.state("xolotl-silent-since"), since);
    xolotl.isSilent = false;
    await pools.read();
    assert.equal(store.state("xolotl-silent-since"), null);
  });

  test("a key that was replaced is read again, and a wrong one is named with what to do", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + HOUR);
    let key = "xol_budget";
    const pools = new Pools(new Store(null), new Xolotl(xolotl.url, async () => key), [], () => clock.now);
    await pools.read();
    xolotl.key = key = "xol_new";
    await pools.read();
    xolotl.key = "xol_other";
    await assert.rejects(pools.read(), /does not know this key/u);
    xolotl.keys.set((key = "xol_box"), "agents/box");
    await assert.rejects(pools.read(), /key agents\/box lacks the budget scope. Broam needs a key whose policy has the scope "budget"/u);
    key = "xol_other";
    await pools.read();
  });

  test("held resets are kept as Xolotl last gave them", async () => {
    const { xolotl, clock } = await world();
    xolotl.reads.push({ at: RESET + 1, provider: "codex", windows: [], heldResets: [{ expiresAt: RESET + WEEK, count: 2 }, { expiresAt: null, count: 1 }] });
    clock.now += MINUTE;
    const { pools, store } = poolsOf(xolotl, () => clock.now);
    await pools.read();
    assert.deepEqual(store.heldResets(), [{ provider: "codex", expiresAt: RESET + WEEK, count: 2 }, { provider: "codex", expiresAt: null, count: 1 }]);
    xolotl.reads.push({ at: RESET + 2, provider: "codex", windows: [] });
    await pools.read();
    assert.deepEqual(store.heldResets(), []);
  });
});

test("after five weeks only what each thread was charged is left of a period", async () => {
  const { xolotl, clock } = await world();
  // Six weeks, with one request and one reading an hour.
  for (let hour = 0; hour < 6 * 7 * 24; hour++) {
    const at = RESET + hour * HOUR + 20 * MINUTE;
    const week = Math.floor(hour / (7 * 24));
    xolotl.log.push({ at, price: 10, session: hour % 2 === 0 ? "a" : "b" });
    xolotl.reads.push({ at: at + MINUTE, provider: "claude", windows: [{ name: "7d", used: Math.floor(((hour % (7 * 24)) + 1) / 2), resetsAt: RESET + (week + 1) * WEEK, length: WEEK }] });
  }
  const { pools, store } = poolsOf(xolotl, () => clock.now);
  const whoseOf = ({ session }: { session: string | null }) => (session === "a" ? { workspace: "env-1", thread: "thread-a" } : { workspace: "env-1", thread: null });
  clock.now = RESET + 5 * DAY;
  await pools.read();
  clock.now = RESET + 6 * WEEK - HOUR;
  await pools.read();
  pools.archive(whoseOf);
  assert.deepEqual(store.pastPeriods(), []);
  const before = pools.all();

  clock.now = RESET + 6 * WEEK + MINUTE;
  const intact = stateOf(pools.all()).past;
  pools.archive(whoseOf);
  const [period, ...others] = store.pastPeriods();
  assert.deepEqual(others, []);
  assert.deepEqual([period!.start, period!.end, period!.used], [RESET, RESET + WEEK, 84]);
  assert.deepEqual(period!.charges.map(({ client, thread }) => client ?? thread).toSorted(), ["agents/box", "thread-a"]);
  assert.ok(Math.abs(period!.charges.reduce((sum, { percent }) => sum + percent, period!.before) + (period!.outside ?? 0) - 84) < 0.001);
  assert.equal(store.intervals()[0]!.start, RESET - 130 + WEEK + INTERVAL);
  // The periods that are left are what they were. Of the first, the reading is there that names the beginning of the second.
  const [first, ...left] = stateOf(pools.all()).past;
  assert.deepEqual(first!.charges, []);
  assert.deepEqual(left, intact.slice(1));
  assert.equal(before.length, 1);
});
