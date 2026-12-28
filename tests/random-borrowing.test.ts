import assert from "node:assert/strict";
import { test } from "node:test";

import { withNewBudget, withShares, type Budgeting, type There } from "../src/budgets/budgets.ts";
import { UNASSIGNED } from "../src/budgets/division.ts";
import type { Held } from "../src/budgets/waiting.ts";
import { claimKey } from "../src/decisions/claims.ts";
import { decide } from "../src/decisions/decisions.ts";
import type { GoingClaim } from "../src/decisions/standing.ts";
import { DAY, HOUR, INTERVAL, MINUTE, poolId, WEEK, type Interval, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import type { AccountReadings } from "../src/sources/xolotl.ts";
import { Store, type Person } from "../src/store/store.ts";
import { MONDAY, used } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

const LIMITS = [{ provider: "claude", account: "claude-1", window: "7d", length: WEEK }, { provider: "claude", account: "claude-1", window: "7d-fable", length: WEEK }] as const satisfies readonly Limit[];
const [ALL, FABLE] = LIMITS.map(poolId) as [string, string];
const THERE: There = { pools: new Map([[ALL, "Claude"], [FABLE, "Claude Fable"]]), sources: new Set() };
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
/** US dollars that one percent of either limit takes. */
const TAKES = 14;
/** How much time goes by from one look to the next. */
const STEP = 100;
/** What is measured is rounded to whole percents and divided, so it is never exactly what was done. */
const NEARLY = 1.25;
const poolsOf = (model: string): string[] => (model.includes("fable") ? [ALL, FABLE] : [ALL]);

/** A provider that is used while the test goes on. It counts exactly and says whole percents. */
class Provider {
  readonly #intervals: Interval[] = [];
  readonly #readings: { readonly at: Seconds; readonly used: readonly number[] }[] = [];
  readonly #levels = [0, 0];
  add(start: Seconds, usage: readonly Usage[]): void {
    for (const { price, model } of usage) for (const pool of poolsOf(model!)) this.#levels[pool === ALL ? 0 : 1]! += price / TAKES;
    this.#intervals.push({ start, usage });
    this.#readings.push({ at: start + INTERVAL - MINUTE, used: this.#levels.map((level) => Math.floor(level + 1e-9)) });
  }
  #accounts(at: Seconds): AccountReadings[] {
    const last = this.#readings.findLast((one) => one.at <= at);
    return last === undefined ? [] : [{ provider: "claude", account: "claude-1", readings: LIMITS.map((limit, index) => ({ ...limit, at: last.at, used: last.used[index]!, resetsAt: MONDAY + WEEK })) }];
  }
  readonly source = {
    accounts: async () => this.#accounts(Infinity).map((one) => ({ ...one, heldResets: null })),
    intervals: async (since: Seconds) => {
      const all = this.#intervals.slice((since - MONDAY) / INTERVAL).slice(0, 288);
      return { next: all.length === 0 ? since : all.at(-1)!.start + INTERVAL, intervals: all.map((interval) => ({ interval, accounts: this.#accounts(interval.start + INTERVAL) })) };
    },
  };
}

interface Thread {
  readonly id: string;
  readonly owner: string;
  readonly model: string;
}
/** What really became of something that began or was sent. Broam is told only what T3 Code would tell. */
interface Run extends Thread {
  readonly run: string;
  /** Whether it was sent and never became a run. */
  readonly isLost: boolean;
  readonly began: Seconds;
  readonly until: Seconds;
  readonly pace: number;
  /** The pools on which it was let through on a loan. */
  readonly loans: readonly string[];
  /** Percent that it has used of each pool that it draws on. */
  did: number;
}
interface Waiting extends Thread {
  /** Whether it goes on when it could. */
  readonly goes: boolean;
  readonly isForPerson: boolean;
  /** Until when Broam takes it not to, after it tried. */
  stuckUntil: Seconds;
  /** Since when enough could be borrowed for it on every pool and nobody used that. */
  idleSince: Seconds | null;
}

for (const seed of (process.env["SEEDS"] ?? "2,8").split(",").map(Number)) {
  test(`in random hours on a loan nobody waits for what nobody uses, and no room is given away twice, by what the runs did ${seed}`, async () => {
    let state = seed * 7919;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
    let now = MONDAY;
    const provider = new Provider();
    let claims: GoingClaim[] = [];
    let waiting: Waiting[] = [];
    /** Whether Broam has only just started again, so that no server has shown it anything yet. */
    let isFresh = false;
    const held = (): Held[] => waiting.map(({ id, model, isForPerson, stuckUntil }) => ({ workspace: "box", thread: id, provider: "claude", model, goesOn: !isFresh && !isForPerson && stuckUntil <= now }));
    const going = () => ({ held: held(), claims: isFresh ? claims.map((claim) => ({ ...claim, isRunning: false })) : claims });
    // The second one never stops, and has to write down the same.
    let broam = wired(new Store(null), provider.source, () => now, going);
    const unbroken = wired(new Store(null), provider.source, () => now, going);
    const all = (): Wired[] => [broam, unbroken];
    const look = async (one: Wired): Promise<void> => {
      await one.pools.read();
      one.pools.pass();
      one.standings.refresh();
    };
    const know = ({ id, owner }: Pick<Thread, "id" | "owner">): void => {
      for (const { store, labels } of all()) {
        store.saveThreads([{ workspace: "box", id, project: "p", title: id, parent: null, group: null, latestRun: "run", latestRunAt: now }]);
        store.saveSessions("box", id, "run", [id], now);
        labels.say("box", id, { owner }, PERSON);
      }
    };
    for (const { store } of all()) store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    let made = 0;
    const change = (what: (before: Budgeting) => Parameters<Wired["budgets"]["settingsFor"]>[0]): void => {
      made++;
      for (const { changes, budgets } of all()) changes.make(`change-${made}`, "", PERSON, () => ({ settings: budgets.settingsFor(what(budgets.now())), setsLimit: true }));
    };
    for (const [owner, share] of [["a", 12], ["b", 12], ["c", 12], ["d", 25]] as const) change((before) => withNewBudget(before, { name: owner, owner, product: null, share, covers: [] }, THERE));
    // One of them has no share of the second limit.
    change((before) => withShares(before, [{ target: { kind: "budget", budget: "c" }, pool: FABLE, share: 0 }], THERE));

    // For three days each of them works through its share, and the others leave most of theirs.
    for (const id of ["a", "b", "c", "d", UNASSIGNED]) know({ id: `${id}-before`, owner: id });
    for (const start of Array.from({ length: (3 * DAY) / INTERVAL }, (_, index) => MONDAY + index * INTERVAL)) {
      const part = INTERVAL / (3 * DAY);
      provider.add(start, ["a", "b", "c"].map((id) => used(`${id}-before`, 12.3 * part * TAKES, { model: id === "c" ? "claude-opus-5-6" : "claude-fable-5-2" })).concat(["d", UNASSIGNED].map((id) => used(`${id}-before`, 3 * part * TAKES, { model: "claude-fable-5-2" }))));
    }
    now = MONDAY + 3 * DAY;
    for (const one of all()) await look(one);

    const runs: Run[] = [];
    const seen = new Set<string>();
    let [threads, count, lostAt] = [0, 0, -Infinity];
    let during = new Map<string, Run[]>();
    /** When nothing was left to borrow on a pool by the last look, which ends every turn there. */
    const empty = new Map<string, Seconds>();
    const isGoing = ({ began, until, isLost }: Run, at: Seconds): boolean => !isLost && began <= at && at < until;
    /** What is left on a pool when each run sets aside what it was let through for, without what it did itself. */
    const leftFor = (pool: string, but?: string): number => broam.standings.now.pools.get(pool)!.lending!.can - claims.reduce((sum, claim) => {
      const run = runs.find((one) => one.run === (claim.run ?? claim.after))!;
      return claim.thread === but && claim.endedAt === null ? sum : sum + Math.max(0, (claim.parts[pool] ?? 0) - run.did * NEARLY);
    }, 0);

    const begin = (thread: Thread, isSentByBroam: boolean): boolean => {
      const { reasons, loans, budget } = decide({ ...broam.standings.now, claims }, { owner: thread.owner, "work-type": null, provider: "claude", model: thread.model, isHeld: true, thread: { workspace: "box", thread: thread.id } }, []);
      if (reasons.length > 0) return false;
      const on = Object.keys(loans);
      for (const pool of on) {
        assert.ok(leftFor(pool, thread.id) > -0.05, `${thread.id} is let through on ${pool} with ${leftFor(pool, thread.id)} left`);
        assert.notEqual(`${budget} ${pool}`, `c ${FABLE}`, "it has no share there");
        for (const other of runs) {
          if (other.owner === thread.owner || !other.loans.includes(pool) || other.isLost || Math.min(other.until, now) < now - 5 * MINUTE + STEP) continue;
          assert.ok((empty.get(pool) ?? -Infinity) >= other.began, `${thread.owner} borrows on ${pool} while the turn is ${other.owner}'s`);
          seen.add("a turn that ended with nothing left");
        }
      }
      const isLost = isSentByBroam && on.length > 0 && now > lostAt + 15 * MINUTE && random() < 0.7;
      if (isLost) lostAt = now;
      const run: Run = { ...thread, run: `run-${++count}`, isLost, began: now, until: now + Math.floor(MINUTE + random() * random() * 40 * MINUTE), pace: (random() * 0.3) / (10 * MINUTE), loans: on, did: 0 };
      const before = runs.findLast(({ id }) => id === thread.id);
      if (before !== undefined && on.length > 0 && before.loans.length > 0 && Math.floor(before.until / INTERVAL) === Math.floor(now / INTERVAL)) seen.add("two runs of a thread in one interval");
      if (on.length > 1) seen.add("a loan on two pools");
      if (isLost) seen.add("something that was sent and never ran");
      runs.push(run);
      if (on.length > 0) claims.push({ workspace: "box", thread: thread.id, run: isLost ? null : run.run, after: isLost ? run.run : null, at: now, endedAt: null, budget: budget!, parts: loans, isRunning: !isLost });
      return true;
    };
    const wait = (thread: Thread): void => void waiting.push({ ...thread, goes: random() < 0.85, isForPerson: random() < 0.1, stuckUntil: 0, idleSince: null });

    // D lends as well, and less for as long as some of its threads wait for a person.
    for (let index = 0; index < 8; index++) {
      const thread = { id: `asks-${index}`, owner: "d", model: "claude-fable-5-2" };
      know(thread);
      waiting.push({ ...thread, goes: false, isForPerson: true, stuckUntil: 0, idleSince: null });
    }

    for (const end = now + 9 * HOUR; now < end; ) {
      // What goes on works until the next look, and some of it ends before.
      const interval = Math.floor(now / INTERVAL) * INTERVAL;
      for (const run of runs) {
        const time = run.isLost ? 0 : Math.max(0, Math.min(run.until, now + STEP) - Math.max(run.began, now));
        if (time === 0) continue;
        run.did += run.pace * time;
        during.set(run.id, [...(during.get(run.id) ?? []), { ...run, did: run.pace * time }]);
      }
      const ends = runs.filter(({ until, isLost }) => !isLost && until > now && until <= now + STEP);
      now += STEP;
      for (const { run, until } of ends) claims = claims.map((claim) => (claim.run === run ? { ...claim, endedAt: until, isRunning: false } : claim));
      if (now % INTERVAL === 0) {
        provider.add(interval, [...during].map(([id, own]) => used(id, own.reduce((sum, { did }) => sum + did, 0) * TAKES, { model: own[0]!.model })));
        during = new Map();
      }

      isFresh = waiting.length > 0 && random() < 0.03;
      if (isFresh) {
        broam = wired(broam.store, provider.source, () => now, going);
        seen.add("a restart while threads are held");
      }
      for (const one of all()) await look(one);
      claims = claims.filter((claim) => broam.standings.now.claims.some((one) => claimKey(one) === claimKey(claim)));
      isFresh = false;

      const { pools } = broam.standings.now;
      for (const claim of claims) {
        const run = runs.find((one) => one.run === (claim.run ?? claim.after))!;
        for (const pool of Object.keys(claim.parts)) assert.ok((pools.get(pool)!.charged.get(claimKey(claim)) ?? 0) <= run.did * NEARLY + 0.01, `the claim of ${run.run} gives back what another run did`);
      }
      for (const id of [ALL, FABLE]) if (pools.get(id)!.lending!.can - claims.reduce((sum, claim) => sum + Math.max(0, (claim.parts[id] ?? 0) - (pools.get(id)!.charged.get(claimKey(claim)) ?? 0)), 0) <= 1e-9) empty.set(id, now);

      // The threads that ended just now mostly go on at once, and the ones that are held when they can.
      for (const { id, owner, model } of ends) if (random() < 0.6 && !begin({ id, owner, model }, false)) wait({ id, owner, model });
      waiting = waiting.filter((one) => {
        if (one.isForPerson) return random() > (one.owner === "d" ? 0.003 : 0.02);
        if (one.stuckUntil > now) return random() > 0.05;
        if (one.goes) return !begin(one, true);
        const { reasons } = decide({ ...broam.standings.now, claims }, { owner: one.owner, "work-type": null, provider: "claude", model: one.model, isHeld: true }, []);
        if (reasons.length === 0) one.stuckUntil = now + 10 * MINUTE;
        return true;
      });
      if (random() < 0.2 && waiting.length < 16) {
        const thread = { id: `thread-${++threads}`, owner: oneOf(["a", "a", "b", "c", UNASSIGNED]), model: oneOf(["claude-fable-5-2", "claude-opus-5-6"]) };
        know(thread);
        if (!begin(thread, false)) wait(thread);
      }

      // Whoever could go on, with a point left on everything that it needs and nobody at work on it, does so within ten minutes.
      for (const one of waiting) {
        const needs = poolsOf(one.model);
        const could = one.goes && !one.isForPerson && !(one.owner === "c" && needs.includes(FABLE)) && needs.every((pool) => leftFor(pool) >= 1 && !runs.some((run) => run.loans.includes(pool) && !run.isLost && Math.min(run.until, now) > now - 5 * MINUTE));
        one.idleSince = could ? (one.idleSince ?? now) : null;
        if (could && one.idleSince! < now) seen.add("somebody who had to wait for a turn");
        assert.ok(one.idleSince === null || now - one.idleSince <= 10 * MINUTE + STEP, `${one.id} of ${one.owner} waits for nothing since ${(now - one.idleSince!) / 60} minutes`);
      }
      for (const run of runs) if (run.owner !== "a" && run.loans.length > 0 && isGoing(run, now)) seen.add("a turn of another budget");
    }
    for (const limit of LIMITS) {
      const rows = ({ store }: Wired): unknown => [store.counted(limit), store.paidBack(limit)];
      assert.deepEqual(rows(broam), rows(unbroken), "a restart changes nothing that is written down");
      assert.ok(broam.store.counted(limit).some(({ lent }) => lent.size > 0));
    }
    for (const what of ["two runs of a thread in one interval", "something that was sent and never ran", "a restart while threads are held", "a loan on two pools", "a turn of another budget", "somebody who had to wait for a turn"]) assert.ok(seen.has(what), `${what} never happened`);
  });
}
