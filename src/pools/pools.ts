import { NOTHING_NOTED, withPaid, type Counting, type Noted, type OpenWeek } from "../budgets/counting.ts";
import type { KnownProvider, PoolId } from "../interface/http-api.generated.ts";
import type { AccountsThere } from "../sources/t3code.ts";
import type { AccountNow, AccountReadings, IntervalRead, Xolotl } from "../sources/xolotl.ts";
import type { Account, Purpose, Store } from "../store/store.ts";
import { isFirstDay } from "./forecast.ts";
import { kindOf, type Corrections } from "./limits.ts";
import { between, measure, summed, type ChangesOf, type Charge, type EndedPeriod, type MeasuredPeriod, type PoolState, type Recorded } from "./measure.ts";
import { periodsOf } from "./periods.ts";
import { DAY, endOf, intervalAt, intervalFrom, poolId, WEEK, type Limit, type Reading, type Seconds, type UsageIn } from "./types.ts";

/** How long intervals and readings are kept. An open period keeps those that it needs for longer. */
const KEPT = 5 * WEEK;
/** The order in which a page shows the providers. */
const ORDER = ["claude", "codex", "antigravity"];
/** The providers whose accounts Xolotl holds. */
const PROVIDERS = ["claude", "codex"] as const satisfies readonly KnownProvider[];
const namesOf = (accounts: readonly AccountReadings[], provider: KnownProvider): string[] => accounts.filter((one) => one.provider === provider).map(({ account }) => account);

export interface Pool {
  readonly id: PoolId;
  readonly limit: Limit;
  /** `null` for a limit without a length, which has no periods. Its latest reading is all there is. The charges of its present period are added up for each session and model, apart where what they were for changed. */
  readonly state: PoolState | null;
  readonly latest: Reading | null;
  /** The period before, whose paces count in the present one's first day. `null` after that. */
  readonly previous: MeasuredPeriod | null;
  /** When its last period ended, while that is not settled yet. `null` otherwise. */
  readonly endedAt: Seconds | null;
  /** When it was read for the first time, as long as its first period lasts. `null` after that. */
  readonly firstReadAt: Seconds | null;
  /** The charges of its present period, each of one interval, in their order. */
  readonly charges: readonly Charge[];
  /** What was written down of the loans in its present period. */
  readonly noted: Noted;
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
}

/** Whose a charge is: a thread's, or a workspace's or client key's outside any thread. */
export type WhoseOf = (charge: Pick<Charge, "workspace" | "session">) => { readonly workspace: string | null; readonly thread: string | null };

/** What is known of what the measured work is for. */
export interface Purposes {
  /** Reads whose the work was. */
  readonly whoseOf: () => WhoseOf;
  /** Reads when what the work is for changed. */
  readonly changes: () => ChangesOf;
  /** Reads what work was for as far as was known at a time. */
  readonly asOf: (time: Seconds) => (charge: Pick<Charge, "workspace" | "session" | "interval">) => Purpose;
}

type Weekly = Limit & { readonly length: Seconds };

/** The pools, from what Xolotl and T3 Code report. */
export class Pools {
  readonly #store: Store;
  readonly #xolotl: Pick<Xolotl, "accounts" | "intervals">;
  readonly #corrections: Corrections;
  readonly #purposes: Purposes;
  readonly #counting: Pick<Counting, "count" | "noted">;
  readonly #now: () => Seconds;
  #latest: Measured = { at: 0, through: 0, pools: [], models: [], accountsLeftOut: [] };
  /** Until when the intervals of each weekly pool are counted, so that a pass without a new one looks for none. */
  readonly #countedTo = new Map<PoolId, Seconds>();
  /** What the last pass read of each provider's open periods, from what was committed, so that the next one reads only what came since. */
  readonly #open = new Map<KnownProvider, { readonly from: Seconds; readonly through: Seconds; readonly state: string; readonly usage: UsageIn[] }>();

  constructor(store: Store, xolotl: Pick<Xolotl, "accounts" | "intervals">, corrections: Corrections, purposes: Purposes, counting: Pick<Counting, "count" | "noted">, now: () => Seconds) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#corrections = corrections;
    this.#purposes = purposes;
    this.#counting = counting;
    this.#now = now;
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
          this.#store.recordReadings(readings, false);
          this.#store.setHeldResets(provider, heldResets ?? []);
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
      return measured();
    } catch (error) {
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
          // An interval from before the first start does not say which accounts there are since.
          if (end > this.#store.state("started-at")!) for (const provider of PROVIDERS) this.#settleAccount(provider, namesOf(one.accounts, provider), end);
          this.#keepReadings(one);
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
    return (this.#store.accountOf(provider)?.since ?? Infinity) <= (this.#store.state("started-at") ?? 0);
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
        for (const { interval, accounts } of intervals) if (interval.start < until && this.#store.recordInterval(interval)) this.#keepReadings({ accounts: accounts.filter(({ provider }) => this.#wasThere(provider)) });
      }
      this.#store.setState("intervals-from", since);
    });
  }

  #isMeasured({ provider, account }: Pick<AccountReadings, "provider" | "account">): boolean {
    return this.#store.accountOf(provider)?.id === account;
  }

  /** Keeps what the accounts that are measured had read at the end of an interval. */
  #keepReadings({ accounts }: Pick<IntervalRead, "accounts">): void {
    for (const one of accounts) if (this.#isMeasured(one)) this.#store.recordReadings(one.readings, true);
  }

  /** Takes what a T3 Code server says of Antigravity's limits. Every server can be signed in to another account, and only the one that is measured counts. */
  takeLimits(workspace: string, { accounts, limits }: AccountsThere): void {
    this.#store.transaction(() => {
      this.#store.setAccountsOf(workspace, "antigravity", accounts);
      this.#settleAccount("antigravity", this.#store.accountsNamed("antigravity"), this.#now());
      this.#store.recordReadings(limits.filter((one) => this.#isMeasured(one)), true);
    });
  }

  /**
   * Settles which account of a provider is measured. It is chosen once, and stays until it is gone. Its pools end then,
   * and those of the next one are seen for the first time. So nothing of one account is ever in the figures of another.
   */
  #settleAccount(provider: KnownProvider, present: readonly string[], at: Seconds): void {
    const measured = this.#store.accountOf(provider);
    if (measured !== null && present.includes(measured.id)) return;
    if (measured !== null) this.#endAccount(measured, at);
    const [first] = present.toSorted();
    if (first !== undefined) this.#store.beginAccount(provider, first, at);
  }

  /** Settles everything that is open of an account that is gone, by what is kept of it. */
  #endAccount(account: Account, at: Seconds): void {
    const through = this.#store.state("intervals-to") ?? 0;
    const limits = this.#store.limits().filter(({ provider }) => provider === account.provider);
    // This is read from the store and not from what the last pass kept, because all of it can still be undone.
    const usage = limits.some(isDivided) ? this.#store.usageOf(limits[0]!, this.#openSince(limits), through) : [];
    for (const limit of limits) {
      const { length } = limit;
      if (length === null || !isDivided(limit)) continue;
      const settled = this.#store.settledUntil(limit);
      const own = { ...limit, length };
      const recorded = { ...settled, readings: this.#store.readingsOf(limit, settled.beginning?.at, "kept"), usage, through, isOver: true };
      const { ended, state } = measure(own, limits, this.#corrections, recorded, at);
      this.#count(own, limits, recorded, { ended, state });
      for (const period of ended) this.#settle(limit, period);
    }
    this.#store.endAccount(account);
  }

  /**
   * Works out where every pool stands, and keeps it for whoever asks. It settles the periods that are over once
   * nothing can change them, and reads nothing from before the open ones. When it is stopped halfway, the next one goes on from there.
   */
  pass(): void {
    const now = this.#now();
    const through = this.#store.state("intervals-to") ?? 0;
    const limits = this.#store.limits().toSorted((one, other) => ORDER.indexOf(one.provider) - ORDER.indexOf(other.provider));
    const usages = new Map<KnownProvider, readonly UsageIn[]>();
    const usageOf = (limit: Limit): readonly UsageIn[] => (isDivided(limit) ? usages.getOrInsertComputed(limit.provider, () => this.#openUsage(limits.filter(({ provider }) => provider === limit.provider), through)) : []);

    const apart = between(this.#purposes.changes());

    const pools = limits.map((limit): Pool => {
      const { length } = limit;
      const id = poolId(limit);
      if (length === null) return { id, limit, state: null, latest: this.#store.readingsOf(limit).at(-1) ?? null, previous: null, endedAt: null, firstReadAt: null, charges: [], noted: NOTHING_NOTED };
      const own = { ...limit, length };
      const recorded = (which: "all" | "kept"): Recorded => {
        const settled = this.#store.settledUntil(own);
        return { ...settled, readings: this.#store.readingsOf(own, settled.beginning?.at ?? 0, which), usage: usageOf(own), through };
      };
      const work = (which: "all" | "kept", at: Seconds): Measurement => measure(own, limits, this.#corrections, recorded(which), at);
      if (this.#countedTo.get(id) !== through) {
        this.#count(own, limits, recorded("kept"));
        // What is written while a change is under way can still be taken back.
        if (!this.#store.isTransaction) this.#countedTo.set(id, through);
      }
      let found = work("all", now);
      // A period is settled by what will still be there after a stop: closed intervals, and the readings that came with them.
      if (found.ended.length > 0 && this.#settleAll(own, work("kept", through).ended)) found = work("all", now);
      const { present } = found.state;
      const noted = present === null ? NOTHING_NOTED : this.#counting.noted(own, present);
      const charges = present === null ? [] : withPaid(present.charges, noted.paid);
      const state: PoolState = present === null ? found.state : { ...found.state, present: { ...present, charges: summed(charges, apart) } };
      const { beginning } = this.#store.settledUntil(own);
      const last = found.ended.at(-1)?.period;
      const endedAt = last?.end ?? null;
      const firstReadAt = beginning === null ? this.#store.firstReadingAt(own) : null;
      if (kindOf(limit) !== "weekly" || present === null || !isFirstDay(present)) return { id, limit, state, latest: null, previous: null, endedAt, firstReadAt, charges, noted };
      const previous = last === undefined ? (this.#store.periodsOf(own, 1)[0] ?? null) : { ...last, charges: summed(withPaid(last.charges, this.#counting.noted(own, last).paid), apart) };
      return { id, limit, state, latest: null, previous, endedAt, firstReadAt, charges, noted };
    });

    const models = this.#store.modelsSince(now - WEEK);
    const accountsLeftOut = [...Map.groupBy(pools.filter(({ limit, state }) => kindOf(limit) === "weekly" && state?.present), ({ limit }) => limit.provider)].flatMap(([provider, own]) => {
      const accounts = this.#store.accountsBeside(own[0]!.limit, Math.min(...own.map(({ state }) => state!.present!.start)));
      return accounts === 0 ? [] : [{ provider, accounts }];
    });
    this.#latest = { at: now, through, pools, models, accountsLeftOut };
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

  /** Has every interval of a weekly pool counted that is over and not settled, each by its period as it stood at the interval's end. */
  #count(limit: Weekly, limits: readonly Limit[], recorded: Recorded, found = measure(limit, limits, this.#corrections, recorded, recorded.through)): void {
    if (kindOf(limit) !== "weekly") return;
    const { present } = found.state;
    const { usage } = recorded;
    let begins: Pick<Recorded, "beginning" | "learned"> = recorded;
    const weeks = [...found.ended.map(({ period }) => period), ...(present === null ? [] : [present])].map(({ start, from, end }, index): OpenWeek => {
      const own = begins;
      begins = { beginning: found.ended[index]?.next ?? null, learned: found.ended[index]?.learned ?? null };
      const asOf = (to: Seconds): ReturnType<OpenWeek["asOf"]> => {
        if (end === null && to === recorded.through) return { period: present, used: found.state.used ?? 0 };
        const { ended: [first], state } = measure(limit, limits, this.#corrections, { ...recorded, ...own, isOver: false, usage: usage.slice(0, usage.findLastIndex(({ interval }) => interval < to) + 1), through: to }, to);
        return first === undefined ? { period: state.present, used: state.used ?? 0 } : { period: first.period, used: first.period.divided };
      };
      return { start, from, end, asOf };
    });
    this.#counting.count(limit, weeks, recorded.through, { limits, corrections: this.#corrections });
  }

  /** Writes a period for good, with what its work was for as it was known when it ended, and what paid for it. */
  #settle(limit: Limit, ended: EndedPeriod): void {
    const period = { ...ended.period, charges: withPaid(ended.period.charges, this.#counting.noted(limit, ended.period).paid) };
    this.#store.settle(limit, { ...ended, period }, this.#purposes.asOf(period.end!));
  }

  /** Writes the periods that are over for good. */
  #settleAll(limit: Weekly, ended: readonly EndedPeriod[]): boolean {
    const confirmed = ended.slice(0, ended.findLastIndex(({ isConfirmed }) => isConfirmed) + 1);
    for (const period of confirmed) this.#settle(limit, period);
    return confirmed.length > 0;
  }
}

type Measurement = ReturnType<typeof measure>;

/** Whether a limit's use is divided. One that is neither weekly nor short is only shown. */
const isDivided = (limit: Limit): boolean => kindOf(limit) !== "other";
