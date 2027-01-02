import { NOTHING_NOTED, withPaid, type Counter, type Counting, type Noted, type OpenWeek } from "../budgets/counting.ts";
import { WEEKS_BEFORE, type PastWeek } from "../budgets/waiting.ts";
import type { KnownProvider, PoolId } from "../interface/v0-2/http-api.generated.ts";
import type { AccountsThere } from "../sources/t3code.ts";
import type { AccountNow, AccountReadings, IntervalRead, Xolotl } from "../sources/xolotl.ts";
import type { Account, Purpose, Store } from "../store/store.ts";
import { afterReadings } from "./expected-resets.ts";
import { isFirstDay, WEEK_MEASURED } from "./forecast.ts";
import { drawsOn, kindOf, rankOf, type Corrections } from "./limits.ts";
import { firstWorkOf, measure, summed, type Charge, type EndedPeriod, type MeasuredPeriod, type PoolState, type Recorded } from "./measure.ts";
import { periodsOf } from "./periods.ts";
import { promotionsOf } from "./promotions.ts";
import { DAY, endOf, INTERVAL, intervalAt, intervalFrom, poolId, WEEK, type Limit, type Reading, type Seconds, type UsageIn } from "./types.ts";

/** How long intervals and readings are kept. An open period keeps those that it needs for longer. */
const KEPT = 5 * WEEK;
/** The order in which a page shows the providers. */
const ORDER: readonly KnownProvider[] = ["claude", "codex", "antigravity"];
/** The providers whose accounts Xolotl holds. */
const PROVIDERS = ["claude", "codex"] as const satisfies readonly KnownProvider[];
const namesOf = (accounts: readonly AccountReadings[], provider: KnownProvider): string[] => accounts.filter((one) => one.provider === provider).map(({ account }) => account);

export interface Pool {
  readonly id: PoolId;
  readonly limit: Limit;
  /** `null` for a limit without a length, which has no periods. Its latest reading is all there is. The charges of its present period are added up for each session and model, apart where what they were for changed. */
  readonly state: PoolState | null;
  readonly latest: Reading | null;
  /** The last period before that stands for a week, whose paces count until a day of the present one was measured. `null` after that, and when there is none. */
  readonly previous: MeasuredPeriod | null;
  /** When its last period ended, while that is not settled yet. `null` otherwise. */
  readonly endedAt: Seconds | null;
  /** When the period before its present one ended, or 0 for the first period. */
  readonly prevEnd: Seconds;
  /** When it was read for the first time, as long as its first period lasts. `null` after that. */
  readonly firstReadAt: Seconds | null;
  /** The charges of its present period, each of one interval, in their order. */
  readonly charges: readonly Charge[];
  /** What was written down of the loans in its present period. */
  readonly noted: Noted;
  /** Reads what was done in the weeks before that one. */
  readonly before: () => readonly PastWeek[];
}

/** A provider that is measured and of whose limits nothing was read yet, and since when it is measured. So nobody knows which limits it has. */
export interface UnreadProvider {
  readonly provider: KnownProvider;
  readonly since: Seconds;
}

/** Everything that the last pass worked out. Whoever has to answer or decide reads this, and works nothing out. */
export interface Measured {
  readonly at: Seconds;
  /** The end of the last interval that is in it. */
  readonly through: Seconds;
  readonly pools: readonly Pool[];
  /** The models of the last seven days. */
  readonly models: ReturnType<Store["modelsSince"]>;
  /** The providers with accounts whose use counts in no figure, and how many of those worked in the present period. */
  readonly accountsLeftOut: readonly { readonly provider: KnownProvider; readonly accounts: number }[];
  /** In the order in which a page shows the providers. */
  readonly unread: readonly UnreadProvider[];
}

/** Whose a charge is: a thread's, or a workspace's or client key's outside any thread. */
export type WhoseOf = (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null };

/** Whose measured work was and what it was for, as far as that was known at one time. */
export interface KnownBy {
  readonly whoseOf: WhoseOf;
  /** Names between which changes of what it was for a charge was made. */
  readonly apart: (charge: Charge) => string;
  readonly purposeOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => Purpose;
  /** A thread and those T3 Code recorded as having started it, as known by then. */
  readonly ancestorsOf: (workspace: string, thread: string) => readonly string[];
  /** What was written down for a charge of a removed workspace, or `null` when none was. */
  readonly settledOf?: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly change: string; readonly workspace: string; readonly thread: string | null; readonly purpose: Purpose } | null;
  /** Whether a workflow or a scheduled task had begun the thread of a charge, or the one that started it. */
  readonly isScheduled?: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => boolean;
}
/** Gives what was known before a time. `said` is until when what was said of a thread counts, where that is earlier. */
export type KnownAt = (time: Seconds, said?: Seconds) => KnownBy;
/** Reads everything that is known of what the measured work is for. */
export type Purposes = () => KnownAt;

type Lasting = Limit & { readonly length: Seconds };
/** Where the last settled period left off. */
type Settled = Pick<Recorded, "beginning" | "learned">;

/** The pools, from what Xolotl and T3 Code report. */
export class Pools {
  readonly #store: Store;
  readonly #xolotl: Pick<Xolotl, "accounts" | "intervals">;
  readonly #corrections: Corrections;
  readonly #purposes: Purposes;
  readonly #counting: Pick<Counting, "counter" | "noted" | "stood">;
  readonly #now: () => Seconds;
  readonly #settleRemovals: (until: Seconds, onlyFrom?: Seconds) => void;
  #isPresent = false;
  #latest: Measured = { at: 0, through: 0, pools: [], models: [], accountsLeftOut: [], unread: [] };
  /** What was done in the latest settled periods, which nothing changes any more. */
  readonly #settledWork = new Map<string, PastWeek>();
  /** What the last pass read of each provider's open periods, from what was committed, so that the next one reads only what came since. */
  readonly #open = new Map<KnownProvider, { readonly from: Seconds; readonly through: Seconds; readonly state: string; readonly usage: UsageIn[] }>();

  constructor(store: Store, xolotl: Pick<Xolotl, "accounts" | "intervals">, corrections: Corrections, purposes: Purposes, counting: Pick<Counting, "counter" | "noted" | "stood">, now: () => Seconds, settleRemovals: (until: Seconds, onlyFrom?: Seconds) => void = () => undefined) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#corrections = corrections;
    this.#purposes = purposes;
    this.#counting = counting;
    this.#now = now;
    this.#settleRemovals = settleRemovals;
  }

  /** Writes down settled charges for any removed workspace up to the last closed interval. */
  settleRemovals(): void {
    this.#settleRemovals(this.#store.state("intervals-to") ?? 0);
  }

  /** Whether what Xolotl was asked for last was answered since this Broam started. Before that, and while it is silent, everything here is what is remembered. */
  get isPresent(): boolean {
    return this.#isPresent;
  }

  /** What the last pass worked out. */
  get latest(): Measured {
    return this.#latest;
  }

  /** Asks Xolotl for everything since the last time, and gives the accounts that are measured. After a stop, that is all that Broam missed. */
  async read(): Promise<readonly AccountNow[]> {
    try {
      const all = await this.#xolotl.accounts();
      const measured = (): AccountNow[] => all.filter((one) => this.#isMeasured(one));
      const keep = (): void => {
        for (const { provider, readings, heldResets } of measured()) {
          this.#store.recordReadings(readings, false, this.#now());
          this.#store.setHeldResets(provider, heldResets ?? []);
        }
        const antigravity = this.#store.accountOf("antigravity");
        if (antigravity !== null) {
          const through = this.#store.state("intervals-to") ?? 0;
          for (const one of this.#store.reportedReadings("antigravity", antigravity.id, through, Infinity)) this.#store.recordReadings([one], false, one.known);
        }
      };
      this.#store.transaction(() => {
        // At the first start, what is there now is chosen from. After that, the intervals say which accounts there are, so that a stop changes nothing.
        if (this.#store.state("started-at") === null) {
          this.#store.setState("started-at", this.#now());
          for (const provider of PROVIDERS) this.#settleAccount(provider, namesOf(all, provider), this.#now());
        }
        keep();
      });
      await this.#readIntervals();
      // Another account can be measured by now.
      this.#store.transaction(keep);
      this.#store.setState("xolotl-silent-since", null);
      this.#isPresent = true;
      return measured();
    } catch (error) {
      this.#isPresent = false;
      if (this.#store.state("xolotl-silent-since") === null) this.#store.setState("xolotl-silent-since", this.#now());
      throw error;
    }
  }

  async #readIntervals(): Promise<void> {
    if (this.#store.state("intervals-from") === null) {
      const since = this.#neededSince();
      this.#store.transaction(() => {
        this.#store.setState("intervals-from", since);
        this.#store.setState("intervals-to", since);
      });
    }
    for (let next = this.#store.state("intervals-to")!; ; ) {
      const page = await this.#xolotl.intervals(next);
      if (page.next === next) break;
      this.#store.transaction(() => {
        for (const one of page.intervals) {
          this.#store.recordInterval(one.interval);
          const end = endOf(one.interval);
          this.#store.setState("intervals-to", end);
          this.#keepReported("antigravity", 0, end);
          // An interval from before the first start does not say which accounts there are since.
          if (end > this.#store.state("started-at")!) for (const provider of PROVIDERS) this.#settleAccount(provider, namesOf(one.accounts, provider), end);
          const before = this.#store.accountOf("antigravity");
          // An interval from before the measured account began does not say whether it is still named since.
          if (before === null || end > before.since) this.#settleAccount("antigravity", this.#store.accountsNamed("antigravity", end), end, false);
          const after = this.#store.accountOf("antigravity");
          if (after !== null && after.id !== before?.id) this.#keepReported("antigravity", before === null ? 0 : this.#store.accountEndedAt("antigravity", before.id, end), end);
          this.#store.deleteReportedReadingsBefore("antigravity", end);
          this.#keepReadings(one, end);
        }
        this.#store.setState("intervals-to", page.next);
      });
      next = page.next;
    }
    const since = this.#neededSince();
    const from = this.#store.state("intervals-from")!;
    if (since < from) await this.#readEarlier(since, from);
  }

  /** The earliest beginning of a present period that Broam can have missed a part of. An interval that a period began in belongs to the one before it. */
  #neededSince(): Seconds {
    const now = this.#now();
    const starts = this.#store.limits().flatMap((limit) => {
      const { beginning } = this.#store.settledUntil(limit);
      // What was before a settled beginning is never worked out again, and an account that came later begins with its first reading.
      if (limit.length === null || beginning !== null || !this.#wasThere(limit.provider)) return [];
      const present = periodsOf(null, this.#store.readingsOf(limit), limit.length, now, () => null).at(-1);
      return present === undefined ? [] : [Math.min(intervalFrom(present.start), intervalFrom(present.from.at))];
    });
    return Math.min(intervalAt(now), ...starts);
  }

  /** Whether the account that is measured was there at the first start already. */
  #wasThere(provider: KnownProvider): boolean {
    return (PROVIDERS as readonly string[]).includes(provider) && (this.#store.accountOf(provider)?.since ?? Infinity) <= (this.#store.state("started-at") ?? 0);
  }

  /** A pool's beginning became known after the first start. All of it is kept at once, so that no pass sees a part. */
  async #readEarlier(since: Seconds, until: Seconds): Promise<void> {
    const pages: Awaited<ReturnType<Xolotl["intervals"]>>[] = [];
    for (let next = since; next < until; ) {
      const page = await this.#xolotl.intervals(next);
      if (page.next === next) break;
      pages.push(page);
      next = page.next;
    }
    this.#store.transaction(() => {
      for (const { intervals } of pages) {
        for (const { interval, accounts } of intervals) if (interval.start < until && this.#store.recordInterval(interval)) this.#keepReadings({ accounts: accounts.filter(({ provider }) => this.#wasThere(provider)) }, endOf(interval));
      }
      this.#store.setState("intervals-from", since);
      this.#settleRemovals(until, since);
    });
  }

  #isMeasured({ provider, account }: Pick<AccountReadings, "provider" | "account">): boolean {
    return this.#store.accountOf(provider)?.id === account;
  }

  /** Keeps what the accounts that are measured had read at the end of an interval. */
  #keepReadings({ accounts }: Pick<IntervalRead, "accounts">, end: Seconds): void {
    // They are what was known while it lasted, whenever Broam reads the interval.
    for (const one of accounts) if (this.#isMeasured(one)) this.#store.recordReadings(one.readings, true, end - 1);
  }

  /** Keeps reported readings of the measured account whose arrival time falls in `[since, until)`. */
  #keepReported(provider: KnownProvider, since: Seconds, until: Seconds): void {
    const account = this.#store.accountOf(provider);
    if (account === null) return;
    for (const one of this.#store.reportedReadings(provider, account.id, since, until)) this.#store.recordReadings([one], true, one.known);
  }

  /** Takes what a T3 Code server says of Antigravity's limits. The first account begins at once; subsequent handovers and kept readings take effect in interval order. */
  takeLimits(workspace: string, { accounts, limits }: AccountsThere): void {
    this.#store.transaction(() => {
      if (!this.#store.isJoined(workspace)) return;
      const now = this.#now();
      this.#store.setAccountsOf(workspace, "antigravity", accounts, now);
      this.#store.recordReportedReadings(limits, now);
      if (this.#store.accountOf("antigravity") === null && this.#store.state("antigravity-started") === null) {
        const [first] = this.#store.accountsNamed("antigravity");
        if (first !== undefined) {
          this.#store.beginAccount("antigravity", first, now);
          this.#store.setState("antigravity-started", now);
        }
      }
      this.#store.recordReadings(limits.filter((one) => this.#isMeasured(one)), false, now);
    });
  }

  /**
   * Settles which account of a provider is measured. It is chosen once, and stays until it is gone. Its pools end then,
   * and those of the next one are seen for the first time. So nothing of one account is ever in the figures of another.
   */
  #settleAccount(provider: KnownProvider, present: readonly string[], at: Seconds, sort = true): void {
    const measured = this.#store.accountOf(provider);
    if (measured !== null && present.includes(measured.id)) return;
    if (measured !== null) this.#endAccount(measured, at);
    const [first] = sort ? present.toSorted() : present;
    if (first !== undefined) this.#store.beginAccount(provider, first, at);
  }

  /** Settles everything that is open of an account that is gone, by what is kept of it. */
  #endAccount(account: Account, at: Seconds): void {
    const through = this.#store.state("intervals-to") ?? 0;
    this.#settleRemovals(through);
    const limits = this.#store.limits().filter(({ provider }) => provider === account.provider);
    // This is read from the store and not from what the last pass kept, because all of it can still be undone.
    const usage = limits.some(isDivided) ? this.#store.usageOf(limits[0]!, this.#openSince(limits), through) : [];
    const knownAt = this.#purposes();
    for (const limit of limits) {
      const { length } = limit;
      if (length === null || !isDivided(limit)) continue;
      const own = { ...limit, length };
      const measured = this.#measuredBy(own, limits, usage, through);
      this.#goOn(own, measured, through, measured(through, this.#store.settledUntil(limit)).ended[0]?.period.end ?? null, knownAt);
      for (const period of measured(through, this.#store.settledUntil(limit), at).ended) this.#settle(limit, period, knownAt(through, period.period.end!));
    }
    this.#store.endAccount(account, at);
  }

  /**
   * Works out where every pool stands, and keeps it for whoever asks. It settles the periods that are over once
   * nothing can change them, and reads nothing from before the open ones. When it is stopped halfway, the next one goes on from there.
   */
  pass(): void {
    const now = this.#now();
    const through = this.#store.state("intervals-to") ?? 0;
    this.#settleRemovals(through);
    const limits = this.#store.limits().toSorted((one, other) => ORDER.indexOf(one.provider) - ORDER.indexOf(other.provider) || rankOf(one) - rankOf(other));
    const usages = new Map<KnownProvider, readonly UsageIn[]>();
    const usageOf = (limit: Limit): readonly UsageIn[] => (isDivided(limit) ? usages.getOrInsertComputed(limit.provider, () => this.#openUsage(limits.filter(({ provider }) => provider === limit.provider), through)) : []);

    const knownAt = this.#purposes();
    const { apart } = knownAt(Infinity);

    const entries = this.#store.expectedResets();
    const pools = limits.map((limit): Pool => {
      const { length } = limit;
      const id = poolId(limit);
      if (length === null) return { id, limit, state: null, latest: this.#store.readingsOf(limit).at(-1) ?? null, previous: null, endedAt: null, prevEnd: 0, firstReadAt: null, charges: [], noted: NOTHING_NOTED, before: () => [] };
      const own = { ...limit, length };
      const work = (): Measurement => {
        const settled = this.#store.settledUntil(own);
        return measure(own, limits, this.#corrections, { ...settled, readings: this.#store.readingsOf(own, settled.beginning?.at), usage: ownIn(usageOf(own)), through, promotions: promotionsOf(this.#store.promotions(), own) }, now);
      };
      let found = work();
      if (this.#goOn(own, this.#measuredBy(own, limits, usageOf(own), through), through, found.ended[0]?.period.end ?? null, knownAt)) found = work();
      const { present } = found.state;
      const noted = present === null ? NOTHING_NOTED : this.#counting.noted(own, present);
      const charges = present === null ? [] : withPaid(present.charges, noted.paid);
      const state: PoolState = present === null ? found.state : { ...found.state, present: { ...present, charges: summed(charges, apart) } };
      const { beginning } = this.#store.settledUntil(own);
      const last = found.ended.at(-1)?.period;
      const before = this.#before(limit, found.ended.map(({ period }) => period), present?.start ?? now, (end) => knownAt(Infinity, end));
      const endedAt = last?.end ?? null;
      const prevEnd = endedAt ?? beginning?.at ?? 0;
      const entry = entries.get(id);
      if (entry !== undefined) {
        const next = entry.account === limit.account && present !== null ? afterReadings(entry, prevEnd, found.accepted ?? []) : null;
        if (next !== entry) this.#store.resolveExpectedReset(id, next);
      }
      const firstReadAt = beginning === null ? this.#store.firstReadingAt(own) : null;
      if (kindOf(limit) !== "weekly" || present === null || !isFirstDay(present)) return { id, limit, state, latest: null, previous: null, endedAt, prevEnd, firstReadAt, charges, noted, before };
      const open = found.ended.findLast(({ period: { from, to } }) => to - from >= WEEK_MEASURED)?.period;
      const previous = open === undefined ? (this.#store.periodsOf(own, 1, WEEK_MEASURED)[0] ?? null) : { ...open, charges: summed(withPaid(open.charges, this.#counting.noted(own, open).paid), apart) };
      return { id, limit, state, latest: null, previous, endedAt, prevEnd, firstReadAt, charges, noted, before };
    });

    const models = this.#store.modelsSince(now - WEEK);
    const accountsLeftOut = [...Map.groupBy(pools.filter(({ limit, state }) => kindOf(limit) === "weekly" && state?.present), ({ limit }) => limit.provider)].flatMap(([provider, own]) => {
      const accounts = this.#store.accountsBeside(own[0]!.limit, Math.min(...own.map(({ state }) => state!.present!.start)));
      return accounts === 0 ? [] : [{ provider, accounts }];
    });
    // A T3 Code server names Antigravity's account only with a reading, so before the first one its use is all that is known.
    const isAntigravityUsed = this.#store.state("antigravity-started") === null && models.some(({ provider }) => provider === "antigravity");
    const unread = ORDER.flatMap((provider): UnreadProvider[] => {
      const since = this.#store.accountOf(provider)?.since ?? (provider === "antigravity" && isAntigravityUsed ? this.#store.state("started-at") : null);
      return since === null || limits.some((limit) => limit.provider === provider) ? [] : [{ provider, since }];
    });
    this.#latest = { at: now, through, pools, models, accountsLeftOut, unread };
    // A day's worth at a time, because a deletion has to look through everything.
    if ((this.#store.oldestInterval() ?? now) < now - KEPT - DAY) this.#store.deleteBefore(now - KEPT);
  }

  /** When a week ended last, of any provider and account, by the latest reading that there is. */
  lastWeekEnd(): Seconds {
    this.pass();
    return Math.max(this.#store.lastWeekEnd() ?? 0, ...this.#latest.pools.map(({ limit, endedAt }) => (kindOf(limit) === "weekly" ? (endedAt ?? 0) : 0)));
  }

  /** What was used of an account's limits since the earliest of its open periods began. */
  #openUsage(limits: readonly Limit[], through: Seconds): readonly UsageIn[] {
    const { provider, account } = limits[0]!;
    const from = this.#openSince(limits);
    // What was measured before can be filled in later: earlier intervals, and whose or which account's something was. An account that comes back begins anew.
    const state = `${account} ${this.#store.accountOf(provider)?.since} ${this.#store.state("intervals-from")} ${this.#store.state("filled-in")}`;
    const before = this.#open.get(provider);
    const goesOn = before !== undefined && before.state === state && before.from <= from && before.through <= through;
    const known = goesOn ? before.usage.filter(({ interval }) => interval >= from) : [];
    const usage = known.concat(this.#store.usageOf({ provider, account }, goesOn ? Math.max(before.through, from) : from, through));
    this.#open.set(provider, { from, through, state, usage });
    return usage;
  }

  /** Since when some of an account's limits are open. */
  #openSince(limits: readonly Limit[]): Seconds {
    return Math.min(...limits.filter(isDivided).map((limit) => this.#store.settledUntil(limit).beginning?.at ?? 0));
  }

  /**
   * Takes a pool on from one interval to the next: each is counted, and then the periods are settled that are over and
   * confirmed by its end. A step goes by what was known at the end of its interval and by what the steps before it
   * wrote, so nothing depends on how many are taken at once, or when. `over` is when the first open period ended, as far
   * as is known by now, and `null` when none did. Says whether something was settled.
   */
  #goOn(limit: Lasting, measured: MeasuredBy, through: Seconds, over: Seconds | null, knownAt: KnownAt): boolean {
    const { known, reached } = this.#store.knownSince(limit);
    const from = reached ?? (known === null ? through : intervalAt(known));
    if (from >= through) return false;
    const newCounter = (): Counter | null => (kindOf(limit) === "weekly" ? this.#counting.counter(limit, knownAt, this.#corrections) : null);
    let counter = newCounter();
    let settled = this.#store.settledUntil(limit);
    let hasSettled = false;
    for (let to = from + INTERVAL; to <= through; to += INTERVAL) {
      const isCounted = counter !== null && to > counter.first;
      // Without anything to count, a step can only settle something, which takes a reading or a day without one.
      if (!isCounted && (over === null || to <= over || (to < over + DAY && !measured.hasReadingIn(to - INTERVAL)))) continue;
      this.#store.transaction(() => {
        const { ended, state } = measured(to, settled);
        if (isCounted) counter!.count(this.#weeksOf(limit, measured, to, settled, { ended, state }, knownAt), to);
        const confirmed = ended.slice(0, ended.findLastIndex(({ isConfirmed }) => isConfirmed) + 1);
        for (const period of confirmed) this.#settle(limit, period, knownAt(to, period.period.end!));
        this.#store.setReached(limit, to);
        if (confirmed.length === 0) return;
        hasSettled = true;
        settled = this.#store.settledUntil(limit);
        counter = newCounter();
        over = measured(through, settled).ended[0]?.period.end ?? null;
      });
    }
    this.#store.setReached(limit, through);
    return hasSettled;
  }

  /** The open periods of a weekly pool as they were found at the end of an interval, for that and earlier intervals to be counted in. */
  #weeksOf(limit: Lasting, measured: MeasuredBy, to: Seconds, settled: Settled, found: Measurement, knownAt: KnownAt): OpenWeek[] {
    const { ended, state: { present } } = found;
    const periods = ended.map(({ period }) => period);
    return [...periods, ...(present === null ? [] : [present])].map(({ start, from, end, resetsAt }, index): OpenWeek => {
      const before = ended[index - 1];
      const own = before === undefined ? settled : { beginning: before.next, learned: before.learned };
      const prevEnd = before === undefined ? (settled.beginning?.at ?? 0) : before.period.end!;
      const asOf = (time: Seconds): ReturnType<OpenWeek["asOf"]> => {
        const { ended: [first], state } = own === settled && time === to ? found : measured(time, own);
        return { limits: measured.limitsBy(time), ...(first === undefined ? { period: state.present, used: state.used ?? 0 } : { period: first.period, used: first.period.divided }) };
      };
      return { start, from, end, prevEnd, resetsAt, asOf, outerEndAt: measured.outerEndAt, before: this.#before(limit, periods.slice(0, index), start, (end) => knownAt(to, end)) };
    });
  }

  /** Reads what is recorded of a pool, and measures it as it was known at the end of an interval, from where a period left off. */
  #measuredBy(limit: Lasting, limits: readonly Limit[], usage: readonly UsageIn[], through: Seconds): MeasuredBy {
    const read = lazy(() => {
      const known = new Map(limits.map((one) => [one, this.#store.knownSince(one).known ?? Infinity]));
      // Of a promotion only its end says something here, and only when it was there by then, so none has to be left out for an earlier time.
      return { known, readings: this.#store.knownReadings(limit, this.#store.settledUntil(limit).beginning?.at ?? 0), workspacesBy: this.#store.workspacesBy(), promotions: promotionsOf(this.#store.promotions(), limit) };
    });
    // A limit that nobody had read yet did not say which models draw on the others.
    const limitsBy = (time: Seconds): Limit[] => limits.filter((one) => poolId(one) === poolId(limit) || read().known.get(one)! < time);
    const measured = (time: Seconds, settled: Settled, goneAt?: Seconds): Measurement => {
      const { readings, workspacesBy, promotions } = read();
      const workspaceOf = workspacesBy(time);
      const used = ownIn(usage.slice(0, usage.findLastIndex(({ interval }) => interval < time) + 1), time);
      return measure(limit, limitsBy(time), this.#corrections, { ...settled, readings: readings.filter(({ known }) => known < time), usage: workspaceOf === null ? used : used.map((one) => ({ ...one, workspace: workspaceOf(one) })), through: time, promotions, isOver: goneAt !== undefined }, goneAt ?? time);
    };
    // A whole-account week can end before the inner one. A later pass may already have settled it.
    // Look only at retained readings known by this interval, never at the current entry or the time of the pass.
    const outerReadings = new Map<Limit, ReturnType<Store["knownReadings"]>>();
    const outerEndAt = (outer: Limit, time: Seconds): Seconds => {
      const readings = outerReadings.getOrInsertComputed(outer, () => this.#store.knownReadings(outer, 0)).filter(({ known }) => known < time);
      const known = limitsBy(time);
      const work = firstWorkOf(ownIn(usage.filter(({ interval }) => interval < time), time), ({ model }) => drawsOn(outer, model, known, this.#corrections));
      return periodsOf(null, readings, outer.length!, time, work).at(-2)?.end ?? 0;
    };
    return Object.assign(measured, { limitsBy, outerEndAt, hasReadingIn: (interval: Seconds): boolean => read().readings.some(({ known }) => known >= interval && known < interval + INTERVAL) });
  }

  /** Reads what was done in the weeks before one that began at a time: those that are settled, and those that are over and not settled yet, as they would be. */
  #before(limit: Limit, ended: readonly MeasuredPeriod[], start: Seconds, knownBy: (end: Seconds) => KnownBy): () => readonly PastWeek[] {
    return lazy(() => [
      ...this.#store.settledEnds(limit, start - WEEKS_BEFORE * WEEK).map(({ account, end }) => this.#workIn({ ...limit, account }, end)),
      ...ended.filter(({ workPerPercent }) => workPerPercent !== null).map((period) => {
        const known = knownBy(period.end!);
        return { end: period.end!, works: this.#store.settledCharges(period, known.purposeOf, known.settledOf) };
      }),
    ]);
  }

  #workIn(limit: Limit, end: Seconds): PastWeek {
    const kept = this.#settledWork;
    return kept.getOrInsertComputed(`${poolId(limit)} ${limit.account} ${end}`, () => {
      for (const [key, week] of kept) if (week.end < end - 2 * WEEKS_BEFORE * WEEK) kept.delete(key);
      return { end, works: this.#store.workIn(limit, end) };
    });
  }

  /** Writes a period for good, with what its work was for as it was known when it ended, and what paid for it. Of a week it also writes how every budget stood. */
  #settle(limit: Limit, ended: EndedPeriod, { purposeOf, settledOf, isScheduled }: KnownBy): void {
    const paid = { ...ended.period, charges: withPaid(ended.period.charges, this.#counting.noted(limit, ended.period).paid) };
    const period = { ...paid, charges: this.#store.chargesOf(paid, purposeOf, settledOf).map((charge) => ({ ...charge, scheduled: isScheduled?.(charge) ?? false })) };
    this.#store.settle(limit, { ...ended, period }, kindOf(limit) === "weekly" ? this.#counting.stood(limit, period) : null);
  }
}

type Measurement = ReturnType<typeof measure>;
/** Measures a pool by what was known at a time, from where a period left off. `goneAt` is when its account was gone. */
interface MeasuredBy {
  (time: Seconds, settled: Settled, goneAt?: Seconds): Measurement;
  /** The limits that were found by a time. */
  readonly limitsBy: (time: Seconds) => readonly Limit[];
  readonly outerEndAt: OpenWeek["outerEndAt"];
  /** Whether a reading became known in an interval. */
  readonly hasReadingIn: (interval: Seconds) => boolean;
}

/** What is the account's own, as far as was known at a time. */
const ownIn = (usage: readonly UsageIn[], time = Infinity): readonly UsageIn[] => (usage.some(({ named }) => named !== undefined) ? usage.filter(({ named }) => named === undefined || named >= time) : usage);

/** Works something out when it is first asked for. */
function lazy<Value>(work: () => Value): () => Value {
  let found: { readonly value: Value } | undefined;
  return () => (found ??= { value: work() }).value;
}

/** Whether a limit's use is divided. One that is neither weekly nor short is only shown. */
const isDivided = (limit: Limit): boolean => kindOf(limit) !== "other";
