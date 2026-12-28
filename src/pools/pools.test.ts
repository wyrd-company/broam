import assert from "node:assert/strict";
import { after, suite, test } from "node:test";

import { asXolotl, charged, close, running, stateOf, total } from "../../tests/running.ts";
import { XolotlStandIn } from "../../tests/stand-ins/xolotl.ts";
import { MONDAY, told, used, type Told } from "../../tests/told.ts";
import { Xolotl, XolotlError } from "../sources/xolotl.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Limit, type Seconds } from "./types.ts";

/** A Monday at 09:02:10 UTC, inside an interval. */
const RESET = MONDAY + 130;
const CLAUDE = { provider: "claude", window: "7d", length: WEEK } as const;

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
      const read = (percent: number): void => void xolotl.reads.push({ at: done, provider: "claude", windows: [{ name: "7d", used: percent, resetsAt: RESET + WEEK, length: WEEK }] });
      // The provider is read between requests too, so not every reading is the last of its interval.
      if (done % 3 === 0) read(Math.floor((done - RESET) / HOUR));
    }
    clock.now = until;
  };
  return { xolotl, clock, live };
}

suite("reading Xolotl", () => {
  test("a first start in the middle of an interval shows the week so far", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 2 * DAY + 400);
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    const state = stateOf(broam);
    assert.equal(state.used, 48);
    assert.equal(state.present!.start, RESET);
    // The interval that the week began in belongs to the week before.
    assert.equal(broam.store.oldestInterval(), RESET - 130 + INTERVAL);
    assert.equal(broam.store.state("intervals-to"), RESET - 130 + 2 * DAY + INTERVAL);
    close(total(state.present!) + state.notDivided, 48);
  });

  test("a first start without a known beginning takes the interval in progress, and the earlier ones once a reading gives it", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 10 * HOUR);
    const known = xolotl.reads.splice(0);
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), null);
    clock.now += INTERVAL;
    await broam.look();
    assert.equal(broam.store.oldestInterval(), RESET - 130 + 10 * HOUR);
    assert.deepEqual(broam.pools.latest.pools, []);

    xolotl.reads.push(...known);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), RESET - 130 + INTERVAL);
    assert.ok(charged(stateOf(broam).present!) > 8);
  });

  test("a stop of an hour changes nothing once Broam is back", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 7 * HOUR);
    const ran = running(xolotl, () => clock.now);
    const stopped = running(xolotl, () => clock.now);
    for (let minute = 0; minute < 100; minute++) {
      live(clock.now + MINUTE);
      await ran.look();
      if (minute < 20 || minute >= 80) await stopped.look();
      if (minute === 79) assert.notDeepEqual(stateOf(stopped), stateOf(ran), "the stop has to be seen while it lasts");
    }
    assert.deepEqual(stopped.pools.latest, ran.pools.latest);
    const state = stateOf(ran);
    assert.equal(state.used, 8);
    close(total(state.present!) + state.notDivided, 8);
  });

  test("a pool that another system reports later is measured from its first reading", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 5 * HOUR);
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    const gemini = (percent: number): void => broam.store.recordReadings([{ provider: "antigravity", window: "gemini-weekly", length: WEEK, at: clock.now, used: percent, resetsAt: RESET + 3 * DAY }], true);
    gemini(15);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), RESET - 130 - 4 * DAY + INTERVAL, "its week began before Claude's");
    for (let minute = 0; minute < 60; minute++) xolotl.log.push({ at: clock.now + minute * MINUTE, provider: "daily-cloudcode-pa.googleapis.com", model: "gemini-3.8-flash", session: "g", price: 1 });
    clock.now += HOUR + INTERVAL;
    gemini(21);
    clock.now += INTERVAL;
    await broam.look();
    const state = stateOf(broam, "antigravity/gemini-weekly");
    assert.equal(state.present!.before, 15);
    assert.equal(state.used, 21);
    assert.ok(state.present!.charges.every(({ session }) => session === "g"));
    close(total(state.present!), 21);
  });

  test("Xolotl's silence is kept with its beginning, and ends with its next answer", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + HOUR);
    const { pools, store } = running(xolotl, () => clock.now);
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
    const { pools } = running(new Xolotl(xolotl.url, async () => key), () => clock.now);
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
    const { pools, store } = running(xolotl, () => clock.now);
    await pools.read();
    assert.deepEqual(store.heldResets(), [{ provider: "codex", expiresAt: RESET + WEEK, count: 2 }, { provider: "codex", expiresAt: null, count: 1 }]);
    xolotl.reads.push({ at: RESET + 2, provider: "codex", windows: [] });
    await pools.read();
    assert.deepEqual(store.heldResets(), []);
  });
});

suite("two accounts of one provider", () => {
  /** Two Claude accounts at 10% and 50%, with the work of a thread each. */
  async function twoAccounts(): Promise<{ xolotl: XolotlStandIn; clock: { now: Seconds } }> {
    const clock = { now: MONDAY };
    const xolotl = await XolotlStandIn.start(() => clock.now);
    stops.push(() => xolotl.stop());
    for (let at = MONDAY; at < MONDAY + 2 * HOUR; at += INTERVAL) {
      const part = (at - MONDAY + INTERVAL) / (2 * HOUR);
      xolotl.log.push({ at, account: "claude-a", session: "first", price: 1 }, { at, account: "claude-b", session: "second", price: 9 });
      for (const [account, percent] of [["claude-a", 10], ["claude-b", 50]] as const) xolotl.reads.push({ at: at + 4 * MINUTE, account, provider: "claude", windows: [{ name: "7d", used: Math.floor(percent * part), resetsAt: MONDAY + WEEK, length: WEEK }] });
    }
    clock.now = MONDAY + 2 * HOUR;
    return { xolotl, clock };
  }

  test("are not mixed: one is measured, and what went through the other is left out and said", async () => {
    const { xolotl, clock } = await twoAccounts();
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    const state = stateOf(broam);
    assert.equal(state.used, 10);
    assert.deepEqual(state.present!.charges.map(({ session }) => session), ["first"]);
    close(total(state.present!), 10);
    assert.deepEqual(broam.pools.latest.accountsLeftOut, [{ provider: "claude", accounts: 1 }]);
  });

  test("the measured one stays the same when another comes that would stand before it", async () => {
    const { xolotl, clock } = await twoAccounts();
    const both = xolotl.reads.splice(0);
    xolotl.reads.push(...both.filter(({ account }) => account === "claude-b"));
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.equal(stateOf(broam).used, 50);
    clock.now += INTERVAL;
    xolotl.reads.push(...["claude-a", "claude-b"].map((account) => ({ at: clock.now - MINUTE, account, provider: "claude", windows: [{ name: "7d", used: account === "claude-a" ? 11 : 51, resetsAt: MONDAY + WEEK, length: WEEK }] })));
    await broam.look();
    assert.equal(stateOf(broam).used, 51);
    assert.ok(stateOf(broam).present!.charges.every(({ session }) => session === "second"));
  });

  test("an account that nobody uses says nothing", async () => {
    const { xolotl, clock } = await twoAccounts();
    xolotl.log.splice(0, xolotl.log.length, ...xolotl.log.filter(({ account }) => account === "claude-a"));
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.deepEqual(broam.pools.latest.accountsLeftOut, []);
  });
});

suite("a pass", () => {
  test("reads only what is open once a period is settled, and leaves it alone after that", async () => {
    let now = MONDAY + DAY;
    const story = told({ from: MONDAY, to: MONDAY + 60 * DAY, weeks: Array.from({ length: 9 }, (_, week) => ({ start: MONDAY + week * WEEK })), work: (start) => (start % HOUR === 0 ? [used("a", 5)] : []), takes: () => 10 });
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    await broam.look();
    now = MONDAY + 8 * DAY;
    await broam.look();
    const [first] = broam.store.periodsOf(CLAUDE);
    assert.equal(first!.end, MONDAY + WEEK);
    const learned = broam.store.settledUntil(CLAUDE);
    assert.equal(learned.learned!.stretches.length, 10);
    broam.pools.pass();
    assert.deepEqual(broam.store.settledUntil(CLAUDE), learned);

    // Seven weeks on, the intervals of the first weeks are gone. The periods, their charges and what was learned are not.
    for (; now < MONDAY + 58 * DAY; now += DAY) await broam.look();
    assert.ok(broam.store.oldestInterval()! >= now - DAY - 5 * WEEK - 2 * DAY);
    const all = broam.store.periodsOf(CLAUDE);
    assert.equal(all.length, 8);
    assert.deepEqual(all.at(-1), first);
    for (const [index, { start, end, divided }] of all.toReversed().entries()) assert.deepEqual([start, end, divided], [MONDAY + index * WEEK, MONDAY + (index + 1) * WEEK, 84]);
    assert.ok(stateOf(broam).present!.workPerPercent! > 9);
    broam.pools.pass();
    const before = { settled: broam.store.periodsOf(CLAUDE), latest: broam.pools.latest };
    broam.pools.pass();
    broam.pools.pass();
    assert.deepEqual({ settled: broam.store.periodsOf(CLAUDE), latest: broam.pools.latest }, before);
  });

  test("settles a period by what is still there after a stop, and not by a reading that came between two intervals", async () => {
    const early = MONDAY + DAY + MINUTE;
    let now = MONDAY + HOUR;
    const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }, { start: early }], work: () => [used("a", 1)] });
    const [there, away] = [running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now), running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now)];
    await Promise.all([there.look(), away.look()]);
    // One Broam looks when the provider has just said that the week began anew, and the interval is still open.
    now = MONDAY + DAY + 3 * MINUTE;
    await there.look();
    assert.equal(stateOf(there).present!.start, MONDAY + DAY + 2 * MINUTE);
    assert.deepEqual(there.store.periodsOf(CLAUDE), []);
    now = MONDAY + DAY + 11 * MINUTE;
    await Promise.all([there.look(), away.look()]);
    assert.equal(there.store.periodsOf(CLAUDE)[0]!.end, MONDAY + DAY + 4 * MINUTE);
    assert.deepEqual([there.store.periodsOf(CLAUDE), there.pools.latest], [away.store.periodsOf(CLAUDE), away.pools.latest]);
  });

  test("takes in what came from before it when a second window of the provider appears", async () => {
    let now = MONDAY + DAY + 2 * HOUR;
    const common = { from: MONDAY, to: MONDAY + 2 * DAY, work: () => [used("a", 1)] };
    const SHORT = { provider: "claude", window: "5h", length: 5 * HOUR } as const;
    const stories = new Map<Limit, Told>([[SHORT, told({ ...common, weeks: Array.from({ length: 10 }, (_, index) => ({ start: MONDAY + index * 5 * HOUR })), takes: () => 3, length: 5 * HOUR })]]);
    const broam = running(asXolotl(stories, () => now), () => now);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), MONDAY + 25 * HOUR);
    stories.set(CLAUDE, told({ ...common, weeks: [{ start: MONDAY }], takes: () => 20 }));
    now += INTERVAL;
    await broam.look();
    assert.equal(broam.store.oldestInterval(), MONDAY);
    const { present } = stateOf(broam);
    assert.equal(present!.from, MONDAY + 4 * MINUTE);
    close(present!.charges[0]!.work, 26 * 12, 1);
  });

  test("leaves its result for whoever asks, and nothing else changes it", async () => {
    let now = MONDAY + DAY;
    const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 1)] });
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    await broam.look();
    const { latest } = broam.pools;
    now += 5 * HOUR;
    await broam.pools.read();
    assert.equal(broam.pools.latest, latest);
    broam.pools.pass();
    assert.ok(stateOf(broam).used! > latest.pools[0]!.state!.used!);
  });

  test("lets go of a limit that nobody has read for five weeks", async () => {
    let now = MONDAY + 2 * DAY;
    const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 1)] });
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    await broam.look();
    now += 5 * WEEK + DAY + HOUR;
    broam.pools.pass();
    broam.pools.pass();
    assert.deepEqual(broam.pools.latest.pools, []);
  });
});
