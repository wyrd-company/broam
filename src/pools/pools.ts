import type { KnownProvider, PoolId } from "../interface/http-api.generated.ts";
import type { AccountNow, AccountReadings, IntervalRead, Xolotl } from "../sources/xolotl.ts";
import type { Store } from "../store/store.ts";
import { forecastOf, type BudgetOf, type Forecast } from "./forecast.ts";
import { kindOf, type Corrections } from "./limits.ts";
import { measure, summed, type Charge, type PoolState } from "./measure.ts";
import { periodsOf } from "./periods.ts";
import { DAY, intervalAt, intervalFrom, poolId, WEEK, type Limit, type Reading, type Seconds, type UsageIn } from "./types.ts";

/** How long intervals and readings are kept. An open period keeps those that it needs for longer. */
const KEPT = 5 * WEEK;
/** The order in which a page shows the providers. */
const ORDER = ["claude", "codex", "antigravity"];

export interface Pool {
  readonly id: PoolId;
  readonly limit: Limit;
  /** `null` for a limit without a length, which has no periods. Its latest reading is all there is. The charges of its present period are added up for each session and model. */
  readonly state: PoolState | null;
  readonly latest: Reading | null;
  readonly forecast: Forecast | null;
}

/** Everything that the last pass worked out. Whoever has to answer or decide reads this, and works nothing out. */
export interface Measured {
  readonly at: Seconds;
  readonly pools: readonly Pool[];
  /** The models of the last seven days. */
  readonly models: ReturnType<Store["modelsSince"]>;
  /** The providers with accounts whose use counts in no figure, and how many of those worked in the present period. */
  readonly accountsLeftOut: readonly { readonly provider: KnownProvider; readonly accounts: number }[];
}

/** Whose a charge is: a thread's, or a client key's outside any thread. */
export type WhoseOf = (charge: Pick<Charge, "client" | "session" | "interval">) => { readonly workspace: string | null; readonly thread: string | null };

type Weekly = Limit & { readonly length: Seconds };

/** The pools, from what Xolotl and T3 Code report. */
export class Pools {
  readonly #store: Store;
  readonly #xolotl: Pick<Xolotl, "accounts" | "intervals">;
  readonly #corrections: Corrections;
  readonly #budgetOf: BudgetOf;
  readonly #now: () => Seconds;
  #latest: Measured = { at: 0, pools: [], models: [], accountsLeftOut: [] };
  /** What the last pass read of each provider's open periods, from what was committed, so that the next one reads only what came since. */
  readonly #open = new Map<KnownProvider, { readonly from: Seconds; readonly through: Seconds; readonly earliest: Seconds | null; readonly usage: UsageIn[] }>();

  constructor(store: Store, xolotl: Pick<Xolotl, "accounts" | "intervals">, corrections: Corrections, budgetOf: BudgetOf, now: () => Seconds) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#corrections = corrections;
    this.#budgetOf = budgetOf;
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
      const measured = this.#measuredOf(all);
      const accounts = all.filter(({ provider, account }) => measured.get(provider) === account);
      for (const { provider, readings, heldResets } of accounts) {
        this.#store.recordReadings(readings, false);
        this.#store.setHeldResets(provider, heldResets ?? []);
      }
      await this.#readIntervals();
      this.#store.setState("xolotl-silent-since", null);
      return accounts;
    } catch (error) {
      if (this.#store.state("xolotl-silent-since") === null) this.#store.setState("xolotl-silent-since", this.#now());
      throw error;
    }
  }

  /** The account of each provider that is measured among some: the one that was before, or else the first. */
  #measuredOf(accounts: readonly AccountReadings[]): Map<string, string> {
    return new Map([...Map.groupBy(accounts, ({ provider }) => provider)].map(([provider, own]) => {
      const names = own.map(({ account }) => account).sort();
      const before = this.#store.accountOf(provider);
      return [provider, before !== null && names.includes(before) ? before : names[0]!] as const;
    }));
  }

  async #readIntervals(): Promise<void> {
    const now = this.#now();
    // The earliest beginning of a present period. An interval that a period began in belongs to the one before it.
    const starts = this.#store.limits().flatMap((limit) => {
      const { beginning } = this.#store.settledUntil(limit);
      // What was before a settled beginning is never worked out again.
      if (limit.length === null || beginning !== null) return [];
      const present = periodsOf(null, this.#store.readingsOf(limit), limit.length, now, () => null).periods.at(-1);
      return present === undefined || present.end !== null ? [] : [Math.min(intervalFrom(present.start), intervalFrom(present.from.at))];
    });
    const since = Math.min(intervalAt(now), ...starts);
    const from = this.#store.state("intervals-from");
    if (from === null) {
      this.#store.transaction(() => {
        this.#store.setState("intervals-from", since);
        this.#store.setState("intervals-to", since);
      });
    } else if (since < from) await this.#readEarlier(since, from);
    for (let next = this.#store.state("intervals-to")!; ; ) {
      const page = await this.#xolotl.intervals(next);
      if (page.next === next) return;
      this.#store.transaction(() => {
        for (const one of page.intervals) for (const [provider, account] of this.#record(one)) this.#store.setAccount(provider as KnownProvider, account);
        this.#store.setState("intervals-to", page.next);
      });
      next = page.next;
    }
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
      for (const { intervals } of pages) for (const one of intervals) if (one.interval.start < until) this.#record(one);
      this.#store.setState("intervals-from", since);
    });
  }

  /** Keeps an interval, and says which accounts were measured in it. */
  #record({ interval, accounts }: IntervalRead): Map<string, string> {
    const measured = this.#measuredOf(accounts);
    this.#store.recordInterval(interval, accounts.filter(({ provider, account }) => measured.get(provider) === account).flatMap(({ readings }) => readings), measured);
    return measured;
  }

  /**
   * Works out where every pool stands, and keeps it for whoever asks. It settles the periods that a reading has shown to
   * be over, and reads nothing from before the open ones. When it is stopped halfway, the next one goes on from there.
   */
  pass(): void {
    const now = this.#now();
    const through = this.#store.state("intervals-to") ?? 0;
    const limits = this.#store.limits().toSorted((one, other) => ORDER.indexOf(one.provider) - ORDER.indexOf(other.provider));
    const usages = new Map<string, readonly UsageIn[]>();
    const usageOf = (provider: KnownProvider): readonly UsageIn[] => usages.getOrInsertComputed(provider, () => this.#openUsage(provider, limits, through));

    const pools = limits.map((limit): Pool => {
      const { length } = limit;
      const id = poolId(limit);
      if (length === null) return { id, limit, state: null, latest: this.#store.readingsOf(limit).at(-1) ?? null, forecast: null };
      const own = { ...limit, length };
      const work = (which: "all" | "kept", at: Seconds): ReturnType<typeof measure> => {
        const settled = this.#store.settledUntil(own);
        const readings = this.#store.readingsOf(own, settled.beginning?.at ?? 0, which);
        return measure(own, limits, this.#corrections, { ...settled, readings, usage: isDivided(own) ? usageOf(own.provider) : [], through }, at);
      };
      let found = work("all", now);
      // A period is settled by what will still be there after a stop: closed intervals, and the readings that came with them.
      if (found.ended.length > 0 && this.#settle(own, work("kept", through).ended)) found = work("all", now);
      const { present } = found.state;
      const state: PoolState = present === null ? found.state : { ...found.state, present: { ...present, charges: summed(present.charges) } };
      const before = (): ReturnType<Store["periodsOf"]>[number] | null => found.ended.at(-1)?.period ?? this.#store.periodsOf(own, 1)[0] ?? null;
      return { id, limit, state, latest: null, forecast: kindOf(limit) === "weekly" ? forecastOf(state, before, this.#budgetOf) : null };
    });

    const models = this.#store.modelsSince(now - WEEK);
    const accountsLeftOut = [...new Set(limits.map(({ provider }) => provider))].flatMap((provider) => {
      const starts = pools.flatMap(({ limit, state }) => (limit.provider === provider && kindOf(limit) === "weekly" && state?.present ? [state.present.start] : []));
      const accounts = starts.length === 0 ? 0 : this.#store.accountsLeftOut(provider, Math.min(...starts));
      return accounts === 0 ? [] : [{ provider, accounts }];
    });
    this.#latest = { at: now, pools, models, accountsLeftOut };
    // A day's worth at a time, because a deletion has to look through everything.
    if ((this.#store.oldestInterval() ?? now) < now - KEPT - DAY) this.#store.deleteBefore(now - KEPT);
  }

  /** What a provider's models did since the earliest of its open periods began. */
  #openUsage(provider: KnownProvider, limits: readonly Limit[], through: Seconds): readonly UsageIn[] {
    const from = Math.min(...limits.filter((limit) => limit.provider === provider && isDivided(limit)).map((limit) => this.#store.settledUntil(limit).beginning?.at ?? 0));
    const earliest = this.#store.state("intervals-from");
    const before = this.#open.get(provider);
    // Earlier intervals can come after the first start, when a pool's beginning becomes known.
    const goesOn = before !== undefined && before.from <= from && before.earliest === earliest && before.through <= through;
    const known = goesOn ? before.usage.filter(({ interval }) => interval >= from) : [];
    const usage = known.concat(this.#store.usageOf(provider, goesOn ? Math.max(before.through, from) : from, through));
    this.#open.set(provider, { from, through, earliest, usage });
    return usage;
  }

  /** Writes the periods that are over for good. */
  #settle(limit: Weekly, ended: ReturnType<typeof measure>["ended"]): boolean {
    const confirmed = ended.slice(0, ended.findLastIndex(({ isConfirmed }) => isConfirmed) + 1);
    for (const period of confirmed) this.#store.settle(limit, period);
    return confirmed.length > 0;
  }
}

/** Whether a limit's use is divided. One that is neither weekly nor short is only shown. */
const isDivided = (limit: Limit): boolean => kindOf(limit) !== "other";
