import assert from "node:assert/strict";
import { after, suite, test } from "node:test";

import { asXolotl, charged, close, running, stateOf, total, workedOut } from "../../tests/running.ts";
import { XolotlStandIn } from "../../tests/stand-ins/xolotl.ts";
import { MONDAY, told, used, type Told } from "../../tests/told.ts";
import type { AccountsThere } from "../sources/t3code.ts";
import { Xolotl, XolotlError } from "../sources/xolotl.ts";
import { EXPECTED_RESET, WORKSPACE_HELD, WORKSPACE_REMOVED } from "../store/store.ts";
import type { MeasuredPeriod } from "./measure.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Limit, type Seconds, type Usage } from "./types.ts";

/** A Monday at 09:02:10 UTC, inside an interval. */
const RESET = MONDAY + 130;
const CLAUDE = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;

const stops: (() => Promise<void>)[] = [];
after(async () => void (await Promise.all(stops.map((stop) => stop()))));

/** What a T3 Code server says that is signed in to a Google account. */
const google = (account: string, at: Seconds, used: number): AccountsThere => ({ accounts: [account], limits: [{ provider: "antigravity", account, window: "gemini-weekly", length: WEEK, at, used, resetsAt: RESET + 3 * DAY }] });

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
    // Xolotl has the account, and does not say what was read of it before.
    const known = xolotl.reads.splice(0, Infinity, { at: RESET, provider: "claude", windows: [] });
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), null);
    clock.now += INTERVAL;
    await broam.look();
    assert.equal(broam.store.oldestInterval(), RESET - 130 + 10 * HOUR);
    assert.deepEqual(broam.pools.latest.pools, []);

    xolotl.reads.splice(0, Infinity, ...known);
    await broam.look();
    assert.equal(broam.store.oldestInterval(), RESET - 130 + INTERVAL);
    assert.ok(charged(stateOf(broam).present!) > 8);
  });

  test("a provider that comes later is measured from its first reading, and nothing earlier is asked for", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 2 * HOUR);
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    const from = broam.store.state("intervals-from");
    for (const at of [clock.now + HOUR, clock.now + 2 * HOUR]) {
      xolotl.reads.push({ at, provider: "codex", windows: [{ name: "secondary", used: at === clock.now + HOUR ? 30 : 34, resetsAt: RESET + 2 * DAY, length: WEEK }] });
      xolotl.log.push({ at: at - 10 * MINUTE, provider: "codex", model: "gpt-6", session: at === clock.now + HOUR ? "before" : "after", price: 5 });
    }
    clock.now += 2 * HOUR + INTERVAL;
    await broam.look();
    const { present } = stateOf(broam, "codex/secondary");
    assert.deepEqual([present!.before, present!.divided, present!.charges.map(({ session }) => session)], [30, 34, ["after"]]);
    assert.equal(broam.store.state("intervals-from"), from);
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
    assert.deepEqual(workedOut(stopped), workedOut(ran));
    const state = stateOf(ran);
    assert.equal(state.used, 8);
    close(total(state.present!) + state.notDivided, 8);
  });

  test("a pool that another system reports later is measured from its first reading", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + 5 * HOUR);
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    const gemini = (percent: number): void => broam.pools.takeLimits("env-1", google("google-1", clock.now, percent));
    broam.store.join({ workspace: "env-1", name: "box", address: "http://box:3773", clients: ["agents/box"], token: "token", session: "{}" }, clock.now);
    gemini(15);
    await broam.look();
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
    assert.deepEqual(store.heldResets(), [{ provider: "codex", expiresAt: RESET + WEEK, count: 2, refills: null }, { provider: "codex", expiresAt: null, count: 1, refills: null }]);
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

  test("a provider whose account was never read is named, with since when, until its first reading", async () => {
    const clock = { now: MONDAY + 60 };
    const xolotl = await XolotlStandIn.start(() => clock.now);
    stops.push(() => xolotl.stop());
    xolotl.reads.push({ at: MONDAY, provider: "claude", windows: [] });
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.deepEqual([broam.pools.latest.pools, broam.pools.latest.unread], [[], [{ provider: "claude", since: MONDAY + 60 }]]);
    clock.now += INTERVAL;
    await broam.look();
    assert.deepEqual(broam.pools.latest.unread, [{ provider: "claude", since: MONDAY + 60 }], "Codex has no account, so nothing is said of it");
    xolotl.reads.push({ at: clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }] });
    await broam.look();
    assert.deepEqual([broam.pools.latest.unread, stateOf(broam).used], [[], 12]);

    xolotl.log.push({ at: clock.now, provider: "antigravity", model: "gemini-3.8-flash", price: 1 });
    clock.now += INTERVAL;
    await broam.look();
    assert.deepEqual(broam.pools.latest.unread, [{ provider: "antigravity", since: MONDAY + 60 }], "its account comes only with its first reading");
  });

  test("an account that nobody uses says nothing", async () => {
    const { xolotl, clock } = await twoAccounts();
    xolotl.log.splice(0, xolotl.log.length, ...xolotl.log.filter(({ account }) => account === "claude-a"));
    const broam = running(xolotl, () => clock.now);
    await broam.look();
    assert.deepEqual(broam.pools.latest.accountsLeftOut, []);
  });
});

suite("an account that is gone", () => {
  /** The accounts A and B of the same provider, each with one thread. B is at 40% when A goes at 10%, an hour after the first start. */
  async function handedOver(): Promise<{ xolotl: XolotlStandIn; clock: { now: Seconds }; goes: Seconds; live: (hours: number) => void }> {
    const clock = { now: MONDAY };
    const xolotl = await XolotlStandIn.start(() => clock.now);
    stops.push(() => xolotl.stop());
    const goes = MONDAY + 2 * HOUR;
    xolotl.isThere = (account, at) => account === "claude-b" || at < goes;
    let done = MONDAY;
    const live = (hours: number): void => {
      for (const until = done + hours * HOUR; done < until; done += INTERVAL) {
        const hour = (done + INTERVAL - MONDAY) / HOUR;
        // A takes a dollar for each percent, and B two.
        const read = (account: string, used: number): void => void xolotl.reads.push({ at: done + 4 * MINUTE, account, provider: "claude", windows: [{ name: "7d", used: Math.floor(used + 1e-9), resetsAt: MONDAY + WEEK, length: WEEK }], heldResets: [{ expiresAt: null, count: account === "claude-a" ? 1 : 2 }] });
        if (xolotl.isThere("claude-a", done)) {
          xolotl.log.push({ at: done, account: "claude-a", session: "first", price: 5 / 12 });
          read("claude-a", 5 * hour);
        }
        xolotl.log.push({ at: done, account: "claude-b", session: "second", price: 20 / 12 });
        read("claude-b", 20 + 10 * hour);
      }
      clock.now = done;
    };
    return { xolotl, clock, goes, live };
  }
  const A = { ...CLAUDE, account: "claude-a" };
  const B = { ...CLAUDE, account: "claude-b" };

  test("ends its pools with what it had used, and the next one begins with its own readings, work and rate", async () => {
    const { clock, goes, xolotl, live } = await handedOver();
    const broam = running(xolotl, () => clock.now);
    live(1);
    await broam.look();
    assert.equal(stateOf(broam).used, 5);
    broam.store.changeSettings(new Map([[EXPECTED_RESET("claude/7d"), { account: A.account, week: MONDAY, expectedAt: MONDAY + DAY, by: "Ana", missedAt: null }]]), "person", clock.now);
    live(2);
    await broam.look();
    assert.equal(broam.store.expectedResets().size, 0);
    const [last] = broam.store.periodsOf(A);
    assert.deepEqual([last!.start, last!.end, last!.divided, last!.charges.map(({ session }) => session)], [MONDAY, goes, 9, ["first"]]);
    close(total(last!), 9);

    const { present, used: percent } = stateOf(broam);
    assert.deepEqual([percent, present!.before, present!.charges.map(({ session }) => session)], [50, 40, ["second"]]);
    close(present!.charges[0]!.work, 20);
    close(present!.workPerPercent!, 2, 0.2);
    assert.deepEqual(broam.pools.latest.accountsLeftOut, [], "what A used is in A's own figures");
    assert.deepEqual(broam.store.heldResets(), [{ provider: "claude", expiresAt: null, count: 2, refills: null }]);
    assert.deepEqual(broam.store.periodsOf(B), []);
  });

  test("is seen for the first time again when it comes back, and nothing counts twice", async () => {
    const { clock, goes, xolotl, live } = await handedOver();
    const isBack = MONDAY + 4 * HOUR;
    xolotl.isThere = (account, at) => (account === "claude-a" ? at < goes || at >= isBack : at < isBack);
    const broam = running(xolotl, () => clock.now);
    live(1);
    await broam.look();
    // Broam is away while the accounts change.
    live(5);
    await broam.look();
    const [last] = broam.store.periodsOf(A);
    assert.equal(broam.store.periodsOf(A).length, 1);
    const { present } = stateOf(broam);
    // The first that is said of it again is what it was last read at, and that is ten points short of what it uses when it is back.
    assert.deepEqual([last!.divided, present!.before, present!.divided], [9, 10, 30]);
    close(total(present!), 30);
    // Two hours before it went, less the interval that was over when it was first read, and two since it is back.
    close(last!.charges[0]!.work, (5 / 12) * 23);
    close(present!.charges[0]!.work, (5 / 12) * 24);
    const [between] = broam.store.periodsOf(B);
    assert.deepEqual([between!.from, between!.end, between!.charges.map(({ session }) => session)], [goes - MINUTE, isBack, ["second"]]);
  });

  test("keeps the work that was settled when the first that is said of it again is from before that", async () => {
    const { clock, goes, xolotl, live } = await handedOver();
    const isBack = MONDAY + 4 * HOUR;
    xolotl.isThere = (account, at) => account === "claude-a" && (at < goes || at >= isBack);
    const broam = running(xolotl, () => clock.now);
    // It works on for an hour in which nobody can read it, and for half an hour when it is back.
    const lost = (from: Seconds, to: Seconds): void => void xolotl.reads.splice(0, Infinity, ...xolotl.reads.filter(({ at }) => at < from || at > to));
    for (const [hours, unread] of [[1, null], [0.5, MONDAY + HOUR], [0.5, MONDAY + HOUR], [2, null], [0.5, isBack], [1.5, null]] as const) {
      live(hours);
      if (unread !== null) lost(unread, clock.now);
      await broam.look();
    }
    const [last] = broam.store.periodsOf(A);
    close(last!.charges[0]!.work, (5 / 12) * 23);
    close(stateOf(broam).present!.charges[0]!.work, (5 / 12) * 24);
  });

  test("leaves nothing behind when there is no other", async () => {
    const { clock, xolotl, live } = await handedOver();
    const there = xolotl.isThere;
    xolotl.isThere = (account, at) => account === "claude-a" && there(account, at);
    const broam = running(xolotl, () => clock.now);
    live(1);
    await broam.look();
    live(2);
    await broam.look();
    assert.deepEqual([broam.pools.latest.pools, broam.store.heldResets(), broam.store.periodsOf(A).length], [[], [], 1]);
  });

  test("is not one that was not there yet before the first start: what is said at the start is what is measured", async () => {
    const { clock, xolotl, live } = await handedOver();
    // B was there before A, which would stand before it.
    xolotl.isThere = (account, at) => account === "claude-b" || at >= MONDAY + HOUR;
    live(3);
    const broam = running(xolotl, () => clock.now);
    const said = await broam.pools.read();
    assert.deepEqual(said.map(({ account }) => account), ["claude-a"]);
    broam.pools.pass();
    assert.equal(stateOf(broam).used, said[0]!.readings[0]!.used);
    assert.ok(stateOf(broam).present!.charges.every(({ session }) => session === "first"));
    assert.deepEqual(broam.store.periodsOf(B), []);
  });

  test("is one of Google's when no server is signed in to it any more", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + HOUR);
    const broam = running(xolotl, () => clock.now);
    for (const [index, name] of ["one", "two"].entries()) broam.store.join({ workspace: name, name, address: "http://box:3773", clients: [`agents/${name}`], token: name, session: "{}" }, clock.now + index);
    await broam.look();
    const gemini = async (minutes: number): Promise<void> => {
      for (let minute = 0; minute < minutes; minute += 5) for (const name of ["one", "two"]) xolotl.log.push({ at: clock.now + minute * MINUTE, client: `agents/${name}`, provider: "cloudcode-pa.googleapis.com", model: "gemini-3.8-flash", session: name, price: 1 });
      clock.now += minutes * MINUTE + INTERVAL;
      await broam.look();
    };
    broam.pools.takeLimits("one", google("google-1", clock.now, 10));
    broam.pools.takeLimits("two", google("google-2", clock.now, 60));
    await gemini(60);
    broam.pools.takeLimits("two", google("google-2", clock.now, 80));
    broam.pools.takeLimits("one", google("google-1", clock.now, 16));
    await gemini(0);
    const first = stateOf(broam, "antigravity/gemini-weekly");
    assert.deepEqual([first.used, first.present!.charges.map(({ session }) => session)], [16, ["one"]]);
    assert.deepEqual(broam.pools.latest.accountsLeftOut, [{ provider: "antigravity", accounts: 1 }]);

    // The first workspace signs in to the second account as well.
    broam.pools.takeLimits("one", google("google-2", clock.now, 81));
    await gemini(60);
    broam.pools.takeLimits("two", google("google-2", clock.now, 91));
    await gemini(0);
    const GEMINI = { provider: "antigravity", window: "gemini-weekly" } as const;
    const [last] = broam.store.periodsOf({ ...GEMINI, account: "google-1" });
    assert.deepEqual([last!.divided, last!.charges.map(({ session }) => session)], [16, ["one"]]);
    const second = stateOf(broam, "antigravity/gemini-weekly");
    assert.deepEqual([second.used, second.present!.before, second.present!.charges.map(({ session }) => session).sort()], [91, 81, ["one", "two"]]);
    assert.deepEqual(broam.pools.latest.accountsLeftOut, []);
  });

  test("of Google's settles identically whether a reader runs steadily or catches up after the sole workspace naming it is removed", async () => {
    const { xolotl, clock, live } = await world();
    live(RESET + HOUR);
    const steady = running(xolotl, () => clock.now);
    const delayed = running(xolotl, () => clock.now);
    const both = (work: (broam: typeof steady) => void): void => [steady, delayed].forEach(work);
    both((broam) => {
      broam.store.join({ workspace: "one", name: "one", address: "http://one:3773", clients: ["agents/one"], token: "one", session: "{}" }, clock.now);
      broam.store.join({ workspace: "two", name: "two", address: "http://two:3773", clients: ["agents/two"], token: "two", session: "{}" }, clock.now + 1);
    });
    await steady.look();
    await delayed.look();

    both((broam) => broam.pools.takeLimits("one", google("google-1", clock.now, 10)));
    for (let step = 0; step < 6; step++) {
      xolotl.log.push({ at: clock.now + MINUTE, client: "agents/one", provider: "cloudcode-pa.googleapis.com", model: "gemini-3.8-flash", session: "one", price: 1 });
      clock.now += INTERVAL;
      both((broam) => broam.pools.takeLimits("one", google("google-1", clock.now - MINUTE, 10 + step + 1)));
      await steady.look();
    }

    // Remove `one` (sole workspace naming `google-1`), then `two` reports `google-2` BEFORE `delayed` has read the closed intervals!
    both((broam) => {
      broam.store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("one"), { at: clock.now, clients: ["agents/one"] }], [WORKSPACE_HELD("one"), null]]), "rem-1");
      broam.pools.takeLimits("two", google("google-2", clock.now, 50));
    });
    // Once the ten-minute undo window of the removal expires, `google-1` settles identically on both readers and `google-2` takes over.
    clock.now += 15 * MINUTE;
    both((broam) => broam.pools.takeLimits("two", google("google-2", clock.now - MINUTE, 55)));
    await steady.look();
    await delayed.look();

    const GEMINI = { provider: "antigravity", window: "gemini-weekly" } as const;
    assert.deepEqual(delayed.store.periodsOf({ ...GEMINI, account: "google-1" }), steady.store.periodsOf({ ...GEMINI, account: "google-1" }));
    assert.equal(steady.store.periodsOf({ ...GEMINI, account: "google-1" })[0]!.divided, 16);
    assert.deepEqual(workedOut(delayed), workedOut(steady));
  });
});

test("a workspace that uses two Google accounts is measured with the one that Broam measures", async () => {
  const { xolotl, clock, live } = await world();
  live(RESET + HOUR);
  const broam = running(xolotl, () => clock.now);
  broam.store.join({ workspace: "one", name: "one", address: "http://box:3773", clients: ["agents/box"], token: "one", session: "{}" }, clock.now);
  await broam.look();
  broam.pools.takeLimits("one", google("google-2", clock.now, 10));
  const both = (at: Seconds, second: number): AccountsThere => ({ accounts: ["google-1", "google-2"], limits: [...google("google-1", at, 50).limits, ...google("google-2", at, second).limits] });
  broam.pools.takeLimits("one", both(clock.now + 1, 10));
  xolotl.log.push({ at: clock.now + INTERVAL, provider: "cloudcode-pa.googleapis.com", model: "gemini-3.8-flash", session: "g", price: 1 });
  clock.now += 3 * INTERVAL;
  broam.pools.takeLimits("one", both(clock.now - MINUTE, 11));
  await broam.look();
  const { present, used: percent } = stateOf(broam, "antigravity/gemini-weekly");
  assert.deepEqual([percent, present!.before, present!.charges.map(({ session }) => session)], [11, 10, ["g"]]);
});

suite("a client key that changes hands", () => {
  test("leaves what was used with it where it was, while the period is open and when it is settled", async () => {
    let now = MONDAY + HOUR;
    // Five points on the key while the first workspace has it, and five while the second one does, without a conversation that would tell them apart.
    const work = (start: Seconds): Usage[] => (start < MONDAY + 5 * HOUR || (start >= MONDAY + 20 * HOUR && start < MONDAY + 25 * HOUR) ? [used("", 10 / 12, { session: null })] : []);
    const story = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY - INTERVAL }, { start: MONDAY + 2 * DAY }], work });
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    const join = (workspace: string, token: string, client: string): void => {
      broam.store.join({ workspace, name: workspace, address: "http://box:3773", clients: [client], token, session: "{}" }, now);
      broam.store.workspaceOf(token, now);
    };
    join("env-a", "first", "agents/box");
    now = MONDAY + 6 * HOUR;
    await broam.look();
    now = MONDAY + 10 * HOUR + 100;
    join("env-a", "second", "agents/new");
    join("env-b", "third", "agents/box");
    now = MONDAY + 30 * HOUR;
    await broam.look();
    const shares = (period: MeasuredPeriod): unknown => period.charges.map(({ workspace, percent }) => [workspace, Math.round(percent)]);
    assert.deepEqual(shares(stateOf(broam).present!), [["env-a", 5], ["env-b", 5]]);
    now = MONDAY + 3 * DAY;
    await broam.look();
    assert.deepEqual(shares(broam.store.periodsOf(CLAUDE)[0]!), [["env-a", 5], ["env-b", 5]]);
  });
});

suite("the week whose paces count on a week's first day", () => {
  /** A Claude week that one session works in at half a percent an hour, from when Broam and Xolotl are there, with resets that many hours after its first Monday. */
  const after = async (from: number, ...resets: readonly number[]) => {
    const starts = [0, ...resets, resets.at(-1)! + 168].map((hour) => ({ start: MONDAY + hour * HOUR }));
    const story = told({ from: MONDAY + from * HOUR, to: MONDAY + (resets.at(-1)! + 30) * HOUR, weeks: starts, work: () => [used("a", 5 / 12)] });
    let now = MONDAY + from * HOUR + INTERVAL;
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    await broam.look();
    /** When the week before began and ended that counts so long after the last reset, in hours, and whether it is settled. */
    const at = async (hours: number) => {
      now = MONDAY + (resets.at(-1)! + hours) * HOUR;
      await broam.look();
      const { previous } = broam.pools.latest.pools[0]!;
      return previous === null ? null : [(previous.from - MONDAY) / HOUR, (previous.end! - MONDAY) / HOUR].map(Math.round);
    };
    return { at, broam };
  };

  test("is the one before when six days of it were measured, and none otherwise", async () => {
    assert.deepEqual(await (await after(0, 168)).at(10), [0, 168]);
    assert.deepEqual(await (await after(23, 168)).at(10), [23, 168]);
    for (const from of [25, 100, 153]) assert.equal(await (await after(from, 168)).at(10), null, `measured from hour ${from}`);
  });

  test("is an earlier one when a reset cut the one before short", async () => {
    assert.deepEqual(await (await after(0, 168, 240)).at(10), [0, 168]);
    assert.deepEqual(await (await after(0, 168, 240, 290)).at(10), [0, 168]);
    assert.deepEqual(await (await after(0, 168, 168 + 150)).at(10), [168, 318], "that was measured for six days all the same");
    assert.equal(await (await after(60, 168, 240)).at(10), null);
  });

  test("is the same before and after it is settled, and none once a day was measured", async () => {
    const { at, broam } = await after(0, 168, 240);
    assert.deepEqual([await at(0.5), await at(23), await at(24.5)], [[0, 168], [0, 168], null]);
    assert.equal(broam.store.periodsOf(CLAUDE).length, 2);
  });
});

test("a window without a length is no limit, also one that an earlier version kept", async () => {
  const { xolotl, clock, live } = await world();
  live(RESET + HOUR);
  const windows = [{ name: "7d", used: 20, resetsAt: RESET + DAY, length: WEEK }, { name: "secondary", used: 0, resetsAt: RESET, length: 0 }];
  xolotl.reads.push({ at: clock.now, provider: "codex", windows });
  const broam = running(xolotl, () => clock.now);
  await broam.look();
  const ids = (): string[] => broam.pools.latest.pools.map(({ id }) => id);
  assert.deepEqual(ids(), ["claude/7d", "codex/7d"]);
  assert.deepEqual((await new Xolotl(xolotl.url, async () => xolotl.key).accounts()).map(({ readings }) => readings.map(({ window }) => window)), [["7d"], ["7d"]]);
  broam.store.recordReadings([{ provider: "codex", account: broam.store.accountOf("codex")!.id, window: "secondary", length: 0, at: clock.now, used: 0, resetsAt: null }], false, clock.now);
  broam.pools.pass();
  assert.deepEqual(ids(), ["claude/7d", "codex/7d"]);
});

suite("a pass", () => {
  test("reads only what is open once a period is settled, and leaves it alone after that", async () => {
    let now = MONDAY + DAY;
    const story = told({ from: MONDAY, to: MONDAY + 109 * DAY, weeks: Array.from({ length: 16 }, (_, week) => ({ start: MONDAY + week * WEEK })), work: (start) => (start % HOUR === 0 ? [used("a", 5)] : []), takes: () => 10 });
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

    // Fifteen weeks on, the intervals of the first weeks are gone. The periods, their charges and what was learned are not.
    for (; now < MONDAY + 107 * DAY; now += DAY) await broam.look();
    const oldest = broam.store.oldestInterval()!;
    assert.ok(oldest >= now - DAY - 90 * DAY - 2 * DAY && oldest <= now - DAY - 90 * DAY, "ninety days are kept");
    const all = broam.store.periodsOf(CLAUDE);
    assert.equal(all.length, 15);
    assert.deepEqual(all.at(-1), first);
    for (const [index, { start, end, divided }] of all.toReversed().entries()) assert.deepEqual([start, end, divided], [MONDAY + index * WEEK, MONDAY + (index + 1) * WEEK, 84]);
    assert.ok(stateOf(broam).present!.workPerPercent! > 9);
    broam.pools.pass();
    const before = { settled: broam.store.periodsOf(CLAUDE), latest: workedOut(broam) };
    const present = stateOf(broam).present!.start;
    assert.equal(broam.store.knownSince(CLAUDE).reached, broam.store.state("intervals-to"), "no interval is gone through twice, also where nothing is counted");
    assert.deepEqual(before.latest.pools[0]!.before.map((week) => [week.end, week.works.every(({ interval }) => interval < week.end && interval >= week.end - WEEK)]), [present - 2 * WEEK, present - WEEK, present].map((end) => [end, true]), "three weeks, each with its own work");
    broam.pools.pass();
    broam.pools.pass();
    assert.deepEqual({ settled: broam.store.periodsOf(CLAUDE), latest: workedOut(broam) }, before);
  });

  test("settles a period by what is still there after a stop, and not by a reading that came between two intervals", async () => {
    const early = MONDAY + DAY + MINUTE;
    let now = MONDAY + HOUR;
    // The provider goes on naming the same reset, so that only the lower reading tells when the week began anew.
    const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }, { start: early, resetsAt: MONDAY + WEEK }], work: () => [used("a", 1)] });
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
    assert.deepEqual([there.store.periodsOf(CLAUDE), workedOut(there)], [away.store.periodsOf(CLAUDE), workedOut(away)]);
  });

  test("settles a period only once a reading has shown where the next one began, or after a day without one", async () => {
    const reset = MONDAY + DAY + 2 * MINUTE;
    const early = reset - 4 * MINUTE;
    for (const [outage, end] of [[10 * MINUTE, early], [2 * DAY, reset]] as const) {
      let now = MONDAY + HOUR;
      const story = told({ from: MONDAY, to: MONDAY + 4 * DAY, weeks: [{ start: reset - WEEK }, { start: early }], work: () => [used("a", 1)], isRead: (at) => at < early || at > reset + outage });
      const [steady, away] = [running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now), running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now)];
      await Promise.all([steady.look(), away.look()]);
      // An interval has closed since the reset, and no reading has come.
      now = reset + 8 * MINUTE;
      await steady.look();
      assert.deepEqual([steady.store.periodsOf(CLAUDE), stateOf(steady).present!.start], [[], reset], "it is over and not settled yet");
      const works = (): unknown => workedOut(steady).pools[0]!.before.map(({ works: all }) => all.map(({ session, work }) => [session, work]));
      const open = works();
      assert.deepEqual([workedOut(steady).pools[0]!.before.map((week) => week.end), open], [[reset], [[["a", 288]]]], "what was done in it counts all the same");
      now = reset + DAY + 8 * MINUTE;
      await steady.look();
      assert.equal(steady.store.periodsOf(CLAUDE).length, 1);
      if (end === reset) assert.deepEqual(works(), open);
      for (; now < MONDAY + 4 * DAY; now += HOUR) await steady.look();
      await Promise.all([steady.look(), away.look()]);
      assert.deepEqual(steady.store.periodsOf(CLAUDE).map((one) => one.end), [end]);
      assert.deepEqual([away.store.periodsOf(CLAUDE), workedOut(away)], [steady.store.periodsOf(CLAUDE), workedOut(steady)]);
    }
  });

  test("takes in what came from before it when a second window of the provider appears", async () => {
    let now = MONDAY + DAY + 2 * HOUR;
    const common = { from: MONDAY, to: MONDAY + 2 * DAY, work: () => [used("a", 1)] };
    const SHORT = { provider: "claude", account: "claude-1", window: "5h", length: 5 * HOUR } as const;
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

  test("lets go of a limit that nobody has read for ninety days", async () => {
    let now = MONDAY + 2 * DAY;
    const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 1)] });
    const broam = running(asXolotl(new Map([[CLAUDE, story]]), () => now), () => now);
    await broam.look();
    now += 90 * DAY + DAY + HOUR;
    broam.pools.pass();
    broam.pools.pass();
    assert.deepEqual(broam.pools.latest.pools, []);
  });
});

test("a week is known to have ended as soon as a reading is there that says so, and one that nobody uses never ends", () => {
  let now = MONDAY + DAY;
  const { pools, store } = running({ accounts: async () => [], intervals: async (since) => ({ next: since, intervals: [] }) }, () => now);
  const say = (provider: "claude" | "codex", percent: number, resetsAt: Seconds): void => store.recordReadings([{ provider, account: `${provider}-1`, window: "7d", length: WEEK, at: now, used: percent, resetsAt }], false, now);
  say("claude", 40, MONDAY + WEEK);
  // While nobody has used it, each reading names a reset a week ahead.
  for (let minute = 0; minute < 30; minute++, now += MINUTE) say("codex", 0, now + WEEK);
  assert.equal(pools.lastWeekEnd(), 0);
  say("claude", 0, now + WEEK);
  assert.equal(pools.lastWeekEnd(), now);
  assert.deepEqual(store.periodsOf({ provider: "claude", account: "claude-1", window: "7d" }), [], "it is not settled yet");
});
