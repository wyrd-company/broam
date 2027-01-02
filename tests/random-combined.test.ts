import assert from "node:assert/strict";
import { test } from "node:test";

import { Combining } from "../src/budgets/combining.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Seconds } from "../src/pools/types.ts";
import { UNASSIGNED_BUDGET } from "../src/store/budget-tables.ts";
import { CLAUDE, CODEX, CombinedWorld } from "./combined-world.ts";
import { MONDAY } from "./told.ts";

/** The same story for the same number, so that one that fails can be told again. */
function randoms(seed: number) {
  let state = seed + 1;
  const next = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
  return { next, chance: (part: number): boolean => next() < part, below: (most: number): number => Math.floor(next() * most), pick: <One>(all: readonly One[]): One => all[Math.floor(next() * all.length)]! };
}
const close = (actual: number, expected: number, what: string): void => assert.ok(Math.abs(actual - expected) < 1e-6 * Math.max(1, Math.abs(expected)), `${what}: ${actual} is not ${expected}`);

interface Did {
  readonly at: Seconds;
  readonly provider: "claude" | "codex";
  readonly by: Readonly<Record<string, number>>;
}
interface Cut {
  readonly at: Seconds;
  readonly share: number;
  readonly isSpared: boolean;
}

/**
 * Plays two weeks of several budgets on two providers, with overrides, releases, cuts of shares and early resets, and
 * checks after every stretch what each budget has used against a second, slow way to work it out from what was done alone.
 */
function play(seed: number): { readonly paid: readonly unknown[]; readonly kinds: ReadonlySet<string> } {
  const { next, chance, below, pick } = randoms(seed);
  const world = new CombinedWorld({ claude: { limit: CLAUDE, resetsIn: (1 + below(6)) * DAY }, codex: { limit: CODEX, rate: chance(0.2) ? null : 10, resetsIn: (1 + below(6)) * DAY } });
  const { budgeting, store } = world;
  const names = ["a", "b", "c"];
  const ids = new Map<string, string>();
  const shares = new Map<string, Cut[]>();
  for (const name of names) {
    const share = below(28);
    ids.set(name, budgeting.epic(name, share, { threadGroup: name, lends: chance(0.8), neverBorrows: chance(0.2) }));
    shares.set(name, [{ at: 0, share, isSpared: false }]);
    budgeting.thread(name, { group: name });
  }
  budgeting.thread("none");
  const did: Did[] = [];
  const used = { claude: 0, codex: 0 };
  const limits = { claude: CLAUDE, codex: CODEX };

  for (let stretch = 0; stretch < 24; stretch++) {
    for (let count = 1 + below(6); count > 0; count--) {
      const provider = chance(0.6) ? "claude" : "codex";
      const by = Object.fromEntries([...names, "none"].filter(() => chance(0.5)).map((name) => [name, Math.round(next() * 40 * 100) / 100]));
      did.push({ at: world.now, provider, by });
      budgeting.use(world.now, by, { account: limits[provider].account, client: "agents/box", provider });
      used[provider] = Math.min(100, used[provider] + Object.values(by).reduce((sum, usd) => sum + usd, 0) / 10);
      world.now += INTERVAL;
      world.read(Math.floor(used[provider]), { of: limits[provider], at: world.now - 30 });
      for (const name of ["claude", "codex"] as const) {
        const { readings, ended } = world.week(limits[name]);
        const { resetsAt } = readings.at(-1)!;
        const isEarly = world.now < resetsAt && chance(0.01);
        if (world.now < resetsAt && !isEarly) continue;
        const end = isEarly ? world.now : resetsAt;
        ended.push({ end, resetsAt });
        used[name] = 0;
        readings.push({ at: Math.max(end, world.now), used: 0, resetsAt: end + WEEK });
      }
      if (chance(0.5)) world.count();
    }
    if (chance(0.3)) world.grant(pick(names), chance(0.2) ? null : 5 + below(60), { expiresAt: world.now + below(3 * DAY) });
    if (chance(0.3)) world.releases.push({ id: `release-${world.releases.length + 1}`, item: "ready-1", to: { owner: ids.get(pick(names))! }, limit: chance(0.5) ? null : pick([CLAUDE, CODEX]), amount: 1 + below(40), at: world.now, endedAt: chance(0.5) ? world.now + below(DAY) : null, idleSince: null, hasRun: true, launch: "l" });
    if (chance(0.25)) {
      const name = pick(names);
      const [share, isSpared] = [below(28), chance(0.6)];
      budgeting.now = world.now;
      budgeting.change((edit) => edit.setShare(ids.get(name)!, share, isSpared));
      const own = shares.get(name)!;
      // Two changes in one second are one.
      if (own.at(-1)!.at === world.now) own.pop();
      own.push({ at: world.now, share, isSpared: isSpared && share > 0 && share < own.at(-1)!.share });
    }
    world.pass(INTERVAL * below(160));

    const combined = world.combined();
    const payments = store.books.payments(0);
    const sumBy = (at: Seconds, provider: string, session: string): number => payments.filter((one) => one.interval === at && one.provider === provider && one.session === session).reduce((sum, { usd }) => sum + usd, 0);
    const story = `story ${seed}, stretch ${stretch}`;
    let all = 0;
    const spent = new Map([...names, "none"].map((name) => [name, { real: 0, spent: 0 }]));
    for (const { at, provider, by } of did) {
      for (const [name, usd] of Object.entries(by)) {
        const paid = sumBy(at, provider, name);
        assert.ok(paid <= usd + 1e-6, `${story}: no more is paid than was used`);
        if (at < world.now - WEEK) continue;
        const history = shares.get(name) ?? [];
        const then = history.filter((one) => one.at <= at + INTERVAL).at(-1)?.share ?? 0;
        const spared = history.filter((one) => one.isSpared && one.at > at + INTERVAL).map(({ share }) => share);
        const scale = spared.length === 0 || then === 0 ? 1 : Math.min(1, Math.max(Math.min(...spared), history.at(-1)!.share) / then);
        all += usd - paid;
        spent.get(name)!.real += usd - paid;
        spent.get(name)!.spent += (usd - paid) * scale;
      }
    }
    close(combined.used, all, `${story}: what all used`);
    for (const [name, sum] of spent) {
      const budget = combined.budgets.get(ids.get(name) ?? UNASSIGNED_BUDGET)!;
      close(budget.real, sum.real, `${story}: what ${name} used`);
      close(budget.spent, sum.spent, `${story}: what counts of it`);
    }

    // What holds whatever happened.
    const stand = world.stand({ borrower: pick([...ids.values()]) });
    const { capacity } = combined;
    for (const { id, share, lent, returned, spent: counts, real } of combined.budgets.values()) {
      if (capacity === null) assert.ok(stand.isOpen(id), `${story}: nothing closes while nobody knows what there is`);
      else {
        const allowance = (share / 100) * capacity;
        if (counts < allowance - 1e-6) assert.ok(stand.isOpen(id), `${story}: a budget with room is open`);
        else if (!stand.isOpen(id)) assert.ok(real >= counts - 1e-6);
        if (stand.isNarrowed(id)) assert.ok(stand.isOpen(id) && counts >= 0.9 * allowance - 1e-6, story);
      }
      assert.ok(lent >= 0 && returned >= 0, story);
      assert.ok(stand.returningOf(id) >= 0 && stand.spareOf(id) >= 0, story);
    }
    if (capacity !== null) assert.ok(stand.lendable <= Math.max(0, capacity * 0.9 - combined.used) + 1e-6, `${story}: the reserve is not lent`);
    for (const { expiring, refill } of combined.windfalls.values()) assert.ok(expiring >= 0 && refill >= 0 && expiring + refill <= 2 * 900 + 1e-6, story);
  }

  // Each interval was counted once, and what overrides and releases paid is no more than they had.
  const counted = store.books.countedIntervals(0).map(({ start }) => start);
  assert.deepEqual(counted, counted.map((_, index) => MONDAY + index * INTERVAL));
  for (const { id, usd } of store.overrides()) assert.ok(usd === null || (store.books.paidBy("override").get(id) ?? 0) <= usd + 1e-6);
  for (const { id, amount } of world.releases) assert.ok((store.books.paidBy("release").get(id) ?? 0) <= amount + 1e-6);

  const payments = store.books.payments(0);
  return { paid: payments, kinds: new Set(payments.map(({ kind, allowance }) => (kind === "windfall" ? allowance! : kind))) };
}

test("whatever happens in two weeks, each budget has used what was done in it without what allowances paid", () => {
  const seen = new Set<string>();
  for (let seed = 1; seed <= 40; seed++) for (const kind of play(seed).kinds) seen.add(kind);
  assert.deepEqual([...seen].sort(), ["expiring", "override", "refill", "release", "returning"], "every allowance came up");
});

test("counted after a stop, in any number of steps, it comes to the same", () => {
  for (let seed = 1; seed <= 12; seed++) {
    const { next, chance, below } = randoms(seed * 7);
    const plan = Array.from({ length: 60 }, () => ({ a: Math.round(next() * 60), b: Math.round(next() * 20), pause: below(12), isCounted: chance(0.3) }));
    const told = [false, true].map((isLive) => {
      const world = new CombinedWorld({ claude: { limit: CLAUDE, resetsIn: 2 * DAY } });
      const { budgeting, store } = world;
      for (const [name, share] of [["a", 10], ["b", 15]] as const) {
        budgeting.epic(name, share, { threadGroup: name });
        budgeting.thread(name, { group: name });
      }
      world.grant("a", 40, { expiresAt: MONDAY + 12 * HOUR });
      let used = 0;
      for (const { a, b, pause, isCounted } of plan) {
        budgeting.use(world.now, { a, b }, { account: CLAUDE.account, client: "agents/box" });
        used += (a + b) / 10;
        world.now += INTERVAL;
        world.read(Math.min(95, Math.floor(used)), { at: world.now - 30 });
        if (isLive || isCounted) world.count(new Combining({ store, corrections: [], runSpans: () => [], releases: () => [], limitedSince: () => 0 }));
        for (let left = pause; left > 0; left--, world.now += INTERVAL) store.recordInterval({ start: world.now, usage: [] });
      }
      world.count();
      const round = (usd: number): number => Math.round(usd * 1e6);
      return [store.books.payments(0).map(({ usd, budget: _, ...one }) => ({ ...one, usd: round(usd) })), store.books.countedIntervals(0).map(({ lent }) => Object.values(lent).map(round))];
    });
    assert.deepEqual(told[0], told[1], `story ${seed}`);
  }
});
