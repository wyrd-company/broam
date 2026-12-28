import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { asXolotl, close, running, total, workedOut, type Running } from "../../tests/running.ts";
import { MONDAY, told, used, type Told } from "../../tests/told.ts";
import { Store, type SettledPeriod } from "../store/store.ts";
import type { Charge } from "./measure.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Limit, type Reading, type Seconds, type Usage } from "./types.ts";

const END = MONDAY + 9 * DAY;
const ACCOUNTS = ["claude-1", "claude-2"] as const;
const WEEKLY = { provider: "claude", window: "7d", length: WEEK } as const;
const SHORT = { provider: "claude", window: "5h", length: 5 * HOUR } as const;
const LIMITS = ACCOUNTS.flatMap((account) => [{ ...WEEKLY, account }, { ...SHORT, account }]);
const KEYS = ["agents/one", "agents/two"] as const;

type Random = () => number;
const between = (random: Random, from: Seconds, to: Seconds): Seconds => Math.floor(from + random() * (to - from));

/** What one account did at random in nine days: work with and without a price, use from outside, an early reset, an outage, a changed allowance. */
function accountDays(random: Random, account: string, isThere: (at: Seconds) => boolean): [Limit, Told & { readonly starts: readonly Seconds[] }][] {
  const early = between(random, MONDAY + DAY, MONDAY + 6 * DAY);
  const lost = between(random, MONDAY, MONDAY + 8 * DAY);
  const lostFor = random() * 14 * HOUR;
  const doubled = between(random, MONDAY, MONDAY + 8 * DAY);
  const idle = between(random, MONDAY, MONDAY + 7 * DAY);
  /** When the new model gets a price, and when the old one's changes. */
  const priced = between(random, MONDAY, END);
  const dearer = between(random, MONDAY, END);
  const usage = new Map<Seconds, Usage[]>();
  let part = 0;
  for (let start = MONDAY; start < END; start += INTERVAL) {
    if (start % (8 * HOUR) === 0) part = random() < 0.4 ? 0 : random() * 0.6;
    const isWorked = isThere(start) && random() < 0.5 && !(start > idle && start < idle + DAY);
    const client = (): string => KEYS[random() < 0.5 ? 0 : 1];
    const old = (session: string, price: number): Usage => used(`${account} ${session}`, price * (start < dearer ? 1 : 2), { account, client: client(), tokens: Math.round(price * 1000) });
    const tokens = Math.round(900 * part);
    const isNew = random() < 0.7 && tokens > 0;
    usage.set(start, isWorked ? [old("a", random()), old("b", random() * 2), ...(isNew ? [used(`${account} new`, start < priced ? 0 : tokens / 1000, { account, client: client(), model: "claude-new-1", tokens, unpricedTokens: start < priced ? tokens : 0 })] : [])] : []);
  }
  const outside = new Map([...usage.keys()].map((start) => [start, random() < 0.04 ? random() * 2 : 0]));
  const common = { from: MONDAY, to: END, work: (start: Seconds) => usage.get(start)!, outside: (start: Seconds) => outside.get(start)!, counts: (one: Usage) => one.price + one.unpricedTokens / 1000, isRead: (at: Seconds) => at < lost || at > lost + lostFor };
  const weeks: { start: Seconds; used?: number }[] = [{ start: MONDAY - Math.floor(random() * 5 * DAY), used: Math.floor(random() * 40) }];
  for (let last = weeks[0]!.start; last < END; weeks.push({ start: last })) last = early > last && early < last + WEEK ? early : last + WEEK;
  const weekly = told({ ...common, weeks, takes: (at) => (at < doubled ? 8 : 16) });
  // The short limit begins up to nine minutes before or after the time that was named.
  const windows = Array.from({ length: 45 }, (_, index) => ({ start: MONDAY - 5 * HOUR + 77 + index * 5 * HOUR + between(random, 0, 9 * MINUTE) }));
  const short = told({ ...common, weeks: windows, takes: () => 3, length: 5 * HOUR });
  return [[{ ...WEEKLY, account }, { ...weekly, starts: weeks.map(({ start }) => start) }], [{ ...SHORT, account }, { ...short, starts: windows.map(({ start }) => start) }]];
}

/** Whose each key is at a time: a workspace that joins, one that takes another key, and one that comes for the first key. */
interface Joined {
  readonly at: Seconds;
  readonly workspace: string;
  readonly client: string;
}

const addsUp = ({ pools }: Running): void => {
  for (const { state } of pools.latest.pools) if (state?.present) close(total(state.present) + state.notDivided, state.used ?? 0);
};
const settled = ({ store }: Running): SettledPeriod[][] => LIMITS.map((limit) => store.periodsOf(limit).toReversed());

for (const seed of [1, 2, 3, 4]) {
  test(`random days with changing accounts, keys and prices leave nothing out and mix nothing, however Broam is stopped ${seed}`, async () => {
    let state = seed * 7919;
    const random: Random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    // The first account goes and comes back. The second one goes before that or after it, so that for a time both or neither are there.
    const goes = between(random, MONDAY + DAY, MONDAY + 4 * DAY);
    const isBack = between(random, goes + DAY, MONDAY + 7 * DAY);
    const comes = random() < 0.5 ? MONDAY : between(random, MONDAY, goes + DAY);
    const secondGoes = between(random, Math.max(comes, isBack - DAY), isBack + DAY);
    const isThere = (account: string, at: Seconds): boolean => (account === ACCOUNTS[0] ? at < goes || at >= isBack : at >= comes && at < secondGoes);
    const stories = new Map(ACCOUNTS.flatMap((account) => accountDays(random, account, (at) => isThere(account, at))));
    const joins = [between(random, MONDAY + 8 * HOUR, MONDAY + 3 * DAY), between(random, MONDAY + 3 * DAY, MONDAY + 5 * DAY), between(random, MONDAY + 5 * DAY, MONDAY + 7 * DAY)];
    const waiting = [["env-1", KEYS[0]], ["env-1", KEYS[1]], ["env-2", KEYS[0]]].map(([workspace, client], index) => ({ workspace: workspace!, client: client!, at: joins[index]! }));
    const joined: Joined[] = [];

    let now = MONDAY + 5 * HOUR;
    const source = asXolotl(stories, () => now, isThere);
    const steady = running(source, () => now);
    const folder = mkdtempSync(join(tmpdir(), "broam-pass-"));
    try {
      let broken = running(source, () => now, new Store(folder));
      let interruptions = 0;
      let known = settled(steady);
      while (now < END) {
        now = Math.min(END, now + 3 * HOUR + Math.floor(random() * 4 * HOUR));
        while (waiting[0] !== undefined && waiting[0].at <= now) {
          const { workspace, client } = waiting.shift()!;
          joined.push({ at: now, workspace, client });
          for (const { store } of [steady, broken]) {
            store.join({ workspace, name: workspace, address: "http://box:3773", clients: [client], token: `${joined.length}`, session: "{}" }, now);
            store.workspaceOf(`${joined.length}`, now);
          }
        }
        await steady.look();
        addsUp(steady);
        const chance = random();
        if (chance < 0.3) {
          const is = settled(steady);
          assert.deepEqual(is.map((periods, index) => periods.slice(0, known[index]!.length)), known, "a period that is settled stays as it is");
          known = is;
          continue;
        }
        if (chance < 0.6) {
          // Broam is killed somewhere in a pass or in what it writes before it, and starts again on the same file.
          await broken.look();
          broken.store.close();
          const store = new Store(folder);
          const left = { calls: Math.floor(random() * 6) };
          const failing = new Proxy(store, { get: (target, name) => { const value: unknown = Reflect.get(target, name, target); if (typeof value !== "function") return value; return (...given: unknown[]) => { if (["settle", "recordInterval", "setState", "beginAccount", "endAccount"].includes(String(name)) && left.calls-- === 0) throw new Error("killed"); return Reflect.apply(value, target, given) as unknown; }; } });
          now = Math.min(END, now + HOUR);
          await running(source, () => now, failing).look().catch((error: Error) => { assert.equal(error.message, "killed"); interruptions++; });
          store.close();
          broken = running(source, () => now, new Store(folder));
          await steady.look();
        }
        await broken.look();
        broken.pools.pass();
        addsUp(broken);
      }
      await steady.look();
      await broken.look();
      assert.ok(interruptions > 3, `it was interrupted ${interruptions} times`);
      assert.deepEqual(settled(broken), settled(steady));
      assert.deepEqual(workedOut(broken), workedOut(steady));
      broken.store.close();
      check(steady, stories, isThere, joined);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}

/** Holds everything that was worked out against a count of its own. */
function check({ store, pools }: Running, stories: ReadonlyMap<Limit, Told & { readonly starts: readonly Seconds[] }>, isThere: (account: string, at: Seconds) => boolean, joined: readonly Joined[]): void {
  // The measured account stays as long as it is there. After it comes the first of those that are.
  const measured: { account: string; since: Seconds; until: Seconds }[] = [];
  let present: (typeof measured)[number] | undefined;
  for (let end = MONDAY + INTERVAL; end <= END; end += INTERVAL) {
    // The interval in which an account goes is its last.
    if (present !== undefined) present.until = end;
    if (present !== undefined && isThere(present.account, end)) continue;
    const next = ACCOUNTS.find((account) => isThere(account, end));
    present = next === undefined ? undefined : { account: next, since: end, until: end };
    if (present !== undefined) measured.push(present);
  }
  assert.deepEqual([...new Set(measured.map(({ account }) => account))], [...ACCOUNTS]);

  const history = joined.map(({ at, workspace, client }, index) => ({ workspace, client, since: at, until: joined.slice(index + 1).find((one) => one.workspace === workspace)?.at ?? Infinity }));
  const ownerOf = (client: string | null, at: Seconds): string | null => {
    const own = history.filter((one) => one.client === client && one.until > at);
    return (own.find(({ since }) => since <= at) ?? own[0])?.workspace ?? null;
  };

  for (const [limit, story] of stories) {
    const open = pools.latest.pools.find((pool) => pool.id === `claude/${limit.window}` && pool.limit.account === limit.account)?.state?.present;
    const all = [...store.periodsOf(limit).toReversed(), ...(open ? [open] : [])];
    const stints = measured.filter(({ account }) => account === limit.account);
    const expected = new Map<string, number>();
    /** Whose something is. What was settled before anybody had the key stays nobody's. */
    const whose = (client: string | null, start: Seconds): string | null => {
      const end = all.find((period) => period.end === null || start < period.end)?.end ?? Infinity;
      const owner = ownerOf(client, start);
      return history.some((one) => one.client === client && one.workspace === owner && one.since < end && one.until > start) ? owner : null;
    };
    for (const [index, { since, until }] of stints.entries()) {
      // It is measured from the first reading that there is of it, but never again where it was measured before.
      const from = Math.max((story.readings.findLast(({ at }) => at <= since) ?? story.readings.find(({ at }) => at > since))!.at, stints[index - 1]?.until ?? 0);
      for (const { start, usage } of story.intervals) {
        if (start < from || start + INTERVAL > until) continue;
        for (const { client, session, price } of usage) if (!session!.endsWith("new")) add(expected, [whose(client, start), client, session], price);
      }
    }
    const found = new Map<string, number>();
    for (const { charges } of all) for (const { workspace, client, session, work } of charges) if (!session!.endsWith("new")) add(found, [workspace, client, session], work);
    assert.deepEqual([...found.keys()].sort(), [...expected.keys()].sort(), `${limit.account} ${limit.window} has the work of this account, and each workspace its own`);
    for (const [name, work] of expected) close(found.get(name)!, work, 0.01);
    assert.ok(all.flatMap(({ charges }): readonly Charge[] => charges).every(({ session }) => session!.startsWith(limit.account)));

    // Wherever it was read on both sides, a period that was used began when it did, or at the advertised reset when it was used between that and a later beginning.
    for (const [index, start] of story.starts.entries()) {
      const isMeasured = ({ at }: Reading): boolean => stints.some(({ since, until }) => at > since && Math.ceil(at / INTERVAL) * INTERVAL < until);
      const last = story.starts[index - 1] ?? Infinity;
      const read = (from: Seconds, to: Seconds, least: number): boolean => story.readings.some((reading) => reading.at >= from && reading.at < to && reading.used >= least && isMeasured(reading));
      const isRead = read(last, start, 0) && read(start, story.starts[index + 1] ?? END, 1);
      if (isRead && start - last >= INTERVAL) assert.ok(all.some((period) => period.start === start || (period.start < start && period.start === last + limit.length!)), `${limit.account} ${limit.window} began ${start - MONDAY} seconds after Monday`);
    }

    for (const [index, period] of all.entries()) {
      const before = all[index - 1];
      // An account that comes back can still be in the week that it was in when it went.
      assert.ok(before === undefined || period.start >= before.end! || stints.some(({ until }) => until === before.end), "no two periods overlap");
      if (period.end === null) continue;
      close(total(period), period.divided);
      // One that names a reset that has passed is about the period before.
      const last = story.readings.findLast(({ at, resetsAt }) => at < period.end! && at >= period.start && resetsAt! > at && isThere(limit.account, Math.ceil(at / INTERVAL) * INTERVAL));
      if (last !== undefined) assert.equal(period.divided, last.used, "a period that is over stays at the provider's last figure");
    }
  }
}

function add(sums: Map<string, number>, name: readonly (string | null)[], amount: number): void {
  const key = JSON.stringify(name);
  sums.set(key, (sums.get(key) ?? 0) + amount);
}
