import { settled, type Purses } from "../allowances/settling.ts";
import { grantedUsd } from "../allowances/overrides.ts";
import { byBudget, type Release } from "../allowances/releases.ts";
import { ancestorsFrom } from "../labels/labels.ts";
import { attributions, threadsBySession, type Attributions } from "../labels/attribution.ts";
import type { BudgetId, KnownProvider, PoolId, WorkType } from "../interface/http-api.generated.ts";
import { allowanceOf, type BudgetNow, type Combined, type PartNow } from "../decisions/combined.ts";
import type { Borrower } from "../decisions/borrowers.ts";
import { capacityOf, independent, type Capacity } from "../pools/capacity.ts";
import { expectedFor, live } from "../pools/expected-resets.ts";
import { drawsOn, kindOf, type Corrections } from "../pools/limits.ts";
import type { Charge, Learned } from "../pools/measure.ts";
import { earlyReset, expiringAt, refillOf, type Ended } from "../pools/windfalls.ts";
import { DAY, INTERVAL, intervalAt, intervalFrom, poolId, WEEK, type Limit, type Reading, type Seconds } from "../pools/types.ts";
import type { StoredBudget } from "../store/books.ts";
import type { PaidBack, Store } from "../store/store.ts";
import type { Claim, StoredRunSpan } from "../turns/types.ts";
import { chargeShareOf, claimKey } from "../decisions/claims.ts";
import { living, reserveOf } from "./catalog.ts";
import { inProportion } from "./lending.ts";
import { NEARLY } from "./payments.ts";
import { agesBelow, keyOfUse, lentIn, ordinaryUsd, rolledAt, scales, Spending, usesOf, type Use } from "./rolling.ts";
import type { Capacities } from "./reporting.ts";
import { medianWork, WEEKS_BEFORE, type Expected } from "./waiting.ts";

// What all provider weeks take together, what each budget used of that in the last seven days, and what paid for it.

/** What a pass found of a limit. */
export interface Measurable {
  readonly limit: Limit;
  readonly learned: Learned | null;
  /** Its readings in order, as far back as any is needed for the last seven days. */
  readonly readings: readonly Reading[];
  /** Its weeks that ended, as far as they are not settled yet. */
  readonly ended: readonly Ended[];
  /** What is known to be used of it now, also when that is carried forward from measured work. */
  readonly used: number | null;
  /** What each conversation used of it in each interval, in percent, for the pages of 0.2. */
  readonly charges: readonly Charge[];
}

/** Something that waits, as far as it says what it will use. */
export interface Waiting {
  readonly id: string;
  readonly budget: BudgetId;
  readonly slice: BudgetId | null;
  readonly type: WorkType | null;
  readonly model: string | null;
}

interface Known {
  readonly store: Store;
  readonly corrections: Corrections;
  readonly runSpans: () => readonly StoredRunSpan[];
  readonly releases: () => readonly Release[];
  /** Since when people have set limits, or `null`. Nothing is borrowed before that. */
  readonly limitedSince: () => Seconds | null;
}

/** How one provider's week stood at a time, by the readings that there were by then. */
interface WeekThen {
  readonly used: number;
  readonly isDown: boolean;
  readonly expiring: number;
}

/** Counts each interval once and adds everything up. It is used by the background alone, which has the store to itself. */
export class Combining {
  readonly #known: Known;
  readonly #spending: Spending;
  #capacity: Capacity = { total: null, rates: new Map(), unlearned: [] };
  #pools: readonly Measurable[] = [];
  #through: Seconds = 0;
  /** What finished threads took, which changes only with what was measured. */
  #expected: { readonly key: string; readonly found: Expected } | undefined;
  /** What each budget used before the last seven days, which changes only with that and with what threads count for. */
  #lifetimes: { readonly key: string; readonly found: ReadonlyMap<BudgetId, number> } | undefined;

  constructor(known: Known) {
    this.#known = known;
    this.#spending = new Spending(known.store);
  }

  get capacity(): Capacity {
    return this.#capacity;
  }
  /** What the report needs to know of capacity and loans. A time in which nothing was counted has what there is now. */
  get capacities(): Capacities {
    const { books } = this.#known.store;
    return {
      capacity: (from, to) => {
        const known = books.countedIntervals(from).filter(({ start, capacity }) => start < to && capacity !== null);
        return known.length === 0 ? this.#capacity.total : known.reduce((sum, { capacity }) => sum + capacity!, 0) / known.length;
      },
      lent: (from, to) => lentIn(books.countedIntervals(from), from, to, books.budgets()),
    };
  }

  #uses(from: Seconds, by: Attributions): Use[] {
    return usesOf(this.#spending.rows(from, this.#through), this.#known.store.books.payments(from), by, threadsBySession(this.#known.store));
  }

  /** The week that is inside no other and that a model of a provider draws on. */
  #weekOf(): (provider: KnownProvider, model: string | null) => PoolId | null {
    const limits = this.#pools.map(({ limit }) => limit);
    const own = independent(limits);
    const found = new Map<string, PoolId | null>();
    return (provider, model) => found.getOrInsertComputed(`${provider}\n${model}`, () => {
      const limit = own.find((one) => one.provider === provider && drawsOn(one, model, limits, this.#known.corrections));
      return limit === undefined ? null : poolId(limit);
    });
  }

  /** When each week of a limit ended, those that are settled included. */
  #endsOf = ({ limit, ended }: Measurable, since: Seconds): Ended[] => [...this.#known.store.books.endsOf(limit, since), ...ended];

  #weekAt(pool: Measurable, ends: readonly Ended[], at: Seconds, reserve: number, workSince: (since: Seconds) => number, present = false): WeekThen {
    const { limit, readings } = pool;
    const began = ends.reduce((latest, { end }) => (end <= at ? Math.max(latest, end) : latest), 0);
    const own = readings.filter((one) => one.at >= began && one.at <= at);
    const last = own.at(-1);
    if (last === undefined || last.resetsAt === null || last.resetsAt <= at) return { used: 0, isDown: false, expiring: 0 };
    const rate = this.#capacity.rates.get(poolId(limit)) ?? null;
    const used = Math.min(100, present && pool.used !== null ? pool.used : last.used + (rate === null ? 0 : workSince(last.at) / rate));
    const limits = this.#pools.map((one) => one.limit);
    const expected = expectedFor(this.#known.store.expectedResets(), limit, limits, at, last.resetsAt);
    const planUntil = expected !== null && live(expected) ? Math.max(at, expected.at) : last.resetsAt;
    const expiring = rate === null ? 0 : expiringAt({ readings: [...own, { at, used }], planUntil, length: limit.length!, reserve }, at) * rate;
    return { used, isDown: reserve > 0 && used >= 100 - reserve, expiring };
  }

  /** What an early reset still gives back at a time. */
  #refillAt(pool: Measurable, ends: readonly Ended[], at: Seconds, reserve: number, usesOn: (pool: PoolId) => readonly Use[], paidSince: (pool: PoolId, since: Seconds) => number): number {
    const id = poolId(pool.limit);
    const [rate, since] = [this.#capacity.rates.get(id), earlyReset(ends, at)];
    if (rate === undefined || since === null || since < at - WEEK) return 0;
    const before = usesOn(id).reduce((sum, use) => (use.interval >= at - WEEK && use.interval < since ? sum + ordinaryUsd(use) : sum), 0);
    return refillOf({ before, capacity: 100 * rate, reserve, paid: paidSince(id, since) });
  }

  /** Counts every interval that is over and was not counted yet, the oldest first: what paid for what was used in it, and who lent what was borrowed. Nothing of one changes after that. */
  count(pools: readonly Measurable[], through: Seconds, now: Seconds): void {
    const { store, corrections, runSpans, releases: given, limitedSince } = this.#known;
    const { books } = store;
    this.#pools = pools;
    this.#through = through;
    this.#capacity = capacityOf(pools, store.promotions(), now);
    const last = books.lastCounted();
    const oldest = store.oldestInterval();
    if (oldest === null) return;
    // Of what was measured before the first count, as much is counted as the last seven days have. What 0.2 had paid stays.
    const first = last === null ? Math.max(oldest, intervalFrom(through - WEEK), (books.lastPaid() ?? -INTERVAL) + INTERVAL) : last + INTERVAL;
    if (first >= through) return;

    const by = attributions(store);
    const uses: (Use & { paid: number; returned: number })[] = this.#uses(first - WEEK, by);
    const budgets = books.budgets();
    const active = new Map(budgets.filter(({ status, parent }) => status === "active" && parent === null).map((one) => [one.id, one]));
    const reserve = reserveOf(budgets);
    const scaleOf = scales(books.spared(), books.shares(), new Map([...active].map(([id, { share }]) => [id, share])));
    const weekOf = this.#weekOf();
    const byKey = new Map(uses.map((use) => [keyOfUse(use), use]));
    /** The charges have the provider with them, which their type does not say. */
    const useOf = (charge: unknown): Use | undefined => byKey.get(keyOfUse(charge as Use));
    const byInterval = Map.groupBy(uses, ({ interval }) => interval);
    const onPool = Map.groupBy(uses, ({ provider, model }) => weekOf(provider, model));
    const ends = new Map(pools.map((one) => [poolId(one.limit), this.#endsOf(one, first - 2 * WEEK)]));
    const paidBefore = books.payments(first - WEEK);
    const counted = books.countedIntervals(first - WEEK);
    const refills = paidBefore.filter(({ kind, allowance }) => kind === "windfall" && allowance === "refill").map(({ provider, window, interval, usd }) => ({ pool: poolId({ provider, window }), interval, usd }));
    const place = (workspace: string, thread: string) => ({ parent: books.factsOf({ workspace, thread }).parent });
    const ancestors = new Map<string, readonly string[]>();
    const ancestorsOf = (workspace: string, thread: string): readonly string[] => ancestors.getOrInsertComputed(`${workspace}\n${thread}`, () => ancestorsFrom(workspace, thread, place));

    const overrides = store.overrides().filter(({ expiresAt }) => expiresAt !== null && expiresAt > first);
    const releases = byBudget(given(), books.paths()).filter(({ endedAt }) => endedAt === null || endedAt > first);
    const [overridePaid, releasePaid] = [books.paidBy("override"), books.paidBy("release")];
    const purses = {
      overrides: new Map(overrides.map((one) => [one.id, Math.max(0, grantedUsd(one, this.#capacity.total) - (overridePaid.get(one.id) ?? 0))])),
      releases: new Map(releases.map(({ id, amount }) => [id, Math.max(0, amount - (releasePaid.get(id) ?? 0))])),
    };
    const [removals, runs, since] = [store.removals(), runSpans(), limitedSince()];

    // What each budget used, lent and had back in the seven days before the interval, kept up from one to the next.
    const sums = new Map<BudgetId, { spent: number; real: number; lent: number; returned: number }>();
    const sumOf = (id: BudgetId) => sums.getOrInsertComputed(id, () => ({ spent: 0, real: 0, lent: 0, returned: 0 }));
    const lentBy = new Map(counted.map(({ start, lent }) => [start, lent]));
    const add = (interval: Seconds, sign: 1 | -1): void => {
      for (const use of byInterval.get(interval) ?? []) {
        const sum = sumOf(use.budget);
        sum.real += sign * ordinaryUsd(use);
        sum.spent += sign * ordinaryUsd(use) * scaleOf(use.budget, interval);
        sum.returned += sign * use.returned;
      }
      for (const [id, usd] of Object.entries(lentBy.get(interval) ?? {})) sumOf(living(id, (one) => books.budget(one))?.id ?? id).lent += sign * usd;
    };
    for (let interval = first - WEEK; interval < first; interval += INTERVAL) add(interval, 1);

    store.transaction(() => {
      for (let interval = first; interval + INTERVAL <= through; interval += INTERVAL) {
        const own = byInterval.get(interval) ?? [];
        const lent = own.length === 0 ? {} : this.#countOne(interval, own, {
          active, reserve, weekOf, ends, onPool, refills, purses, sumOf, isLimited: since !== null && since < interval + INTERVAL,
          payers: {
            whoseOf: (charge) => useOf(charge)!,
            budgetOf: (charge) => useOf(charge)!.budget,
            ancestorsOf, runs, removals, overrides, releases,
          },
          corrections,
        });
        books.keepInterval({ start: interval, capacity: this.#capacity.total, lent });
        lentBy.set(interval, lent);
        add(interval, 1);
        add(interval - WEEK, -1);
      }
    });
  }

  #countOne(interval: Seconds, own: readonly (Use & { paid: number; returned: number })[], { active, reserve, weekOf, ends, onPool, refills, purses, sumOf, isLimited, payers, corrections }: Counting): Readonly<Record<BudgetId, number>> {
    const { store } = this.#known;
    const total = this.#capacity.total;
    const allowances = new Map([...active].map(([id, budget]) => [id, allowanceOf({ capacity: total }, budget)]));
    const loanOf = (id: BudgetId, more = 0): number => (allowances.get(id) == null ? 0 : Math.max(0, sumOf(id).real + more - allowances.get(id)!));
    const drawn = new Set(own.map(({ provider, model }) => weekOf(provider, model)));
    const windfalls: Purses["windfalls"] = new Map();
    const down = new Set<PoolId>();
    for (const pool of this.#pools) {
      const id = poolId(pool.limit);
      if (!drawn.has(id)) continue;
      const on = onPool.get(id) ?? [];
      const workSince = (since: Seconds): number => on.reduce((sum, use) => (use.interval < interval && use.interval + INTERVAL > since ? sum + use.usd * Math.min(1, (use.interval + INTERVAL - since) / INTERVAL) : sum), 0);
      const week = this.#weekAt(pool, ends.get(id)!, interval, reserve, workSince);
      if (week.isDown) down.add(id);
      windfalls.set(id, { expiring: week.expiring, refill: this.#refillAt(pool, ends.get(id)!, interval, reserve, () => on, (_, since) => refills.reduce((sum, one) => (one.pool === id && one.interval >= since ? sum + one.usd : sum), 0)) });
    }
    const loans = [...active.keys()].reduce((sum, id) => sum + loanOf(id), 0);
    const returning = new Map(!isLimited || total === null ? [] : [...active].map(([id, { lends }]) => {
      const { lent, returned, spent } = sumOf(id);
      return [id, Math.max(0, Math.min((lends ? lent : loans) - returned, allowances.get(id)! - spent - returned))] as const;
    }));

    const limits = this.#pools.map(({ limit }) => limit);
    const all: Purses = { ...purses, windfalls, returning };
    for (const [provider, uses] of Map.groupBy(own, (use) => use.provider)) {
      const charges = uses.map(({ workspace, client, session, model, usd }): Charge & { readonly provider: KnownProvider } => ({ interval, workspace, client, session, model, work: usd, percent: usd, provider }));
      const paid = settled(charges, { ...payers, provider, interval, weekOf: ({ model }) => weekOf(provider, model), isDown: (pool) => down.has(pool), purses: all });
      for (const one of paid) {
        const use = uses.find((of) => keyOfUse(of) === keyOfUse({ ...one, provider }))!;
        use.paid += one.percent;
        if (one.kind === "returning") use.returned += one.percent;
        if (one.allowance === "refill") refills.push({ pool: weekOf(provider, one.model)!, interval, usd: one.percent });
        this.#keepPaid(store, one, provider, limits, corrections, weekOf(provider, one.model));
      }
    }

    // What was borrowed in this interval came from those that had something left, as much of each as it had.
    if (!isLimited || total === null) return {};
    const used = new Map<BudgetId, number>();
    for (const use of own) used.set(use.budget, (used.get(use.budget) ?? 0) + ordinaryUsd(use));
    const spare = new Map([...active].filter(([, { lends }]) => lends).map(([id]) => [id, Math.max(0, allowances.get(id)! - sumOf(id).spent - (used.get(id) ?? 0))]));
    const lent: Record<BudgetId, number> = {};
    for (const [id, usd] of used) {
      const grown = Math.min(usd, loanOf(id, usd));
      if (grown <= NEARLY) continue;
      for (const [lender, part] of inProportion(grown, new Map([...spare].filter(([one]) => one !== id)))) lent[lender] = (lent[lender] ?? 0) + part;
    }
    return lent;
  }

  /** Keeps a payment on each week that the work counted on, in percent of that too, as the pages of 0.2 show it. In US dollars it stands once. */
  #keepPaid(store: Store, paid: PaidBack, provider: KnownProvider, limits: readonly Limit[], corrections: Corrections, week: PoolId | null): void {
    const path = this.#pathOf(paid.budget);
    const weekly = limits.filter((limit) => limit.provider === provider && kindOf(limit) === "weekly" && drawsOn(limit, paid.model, limits, corrections));
    const keep = (limit: Pick<Limit, "provider" | "account" | "window">, usd: number | null): void => {
      const own = this.#pools.find((one) => one.limit === limit)?.charges.find(({ interval, client, session, model }) => interval === paid.interval && client === paid.client && session === paid.session && model === paid.model);
      const percent = own === undefined || own.work <= 0 ? 0 : (own.percent * paid.percent) / own.work;
      store.addPaid(limit, [{ ...paid, budget: path, budgetId: paid.budget, percent, usd }]);
    };
    for (const limit of weekly) keep(limit, poolId(limit) === week ? paid.percent : null);
    if (week === null) keep({ provider, account: store.accountOf(provider)?.id ?? "", window: "" }, paid.percent);
  }
  #pathOf = (id: BudgetId): string => this.#known.store.books.pathOf(id);

  /** Where every budget stands now. `waiting` is what is held or asks for a start, and `claims` what runs have set aside. */
  now({ now, waiting, claims, borrower, by }: { readonly now: Seconds; readonly waiting: readonly Waiting[]; readonly claims: readonly Claim[]; readonly borrower: Borrower | null; readonly by: Attributions }): Combined {
    const { store } = this.#known;
    const { books } = store;
    const from = intervalFrom(now - WEEK);
    const uses = this.#uses(Math.min(from, this.#through), by);
    const budgets = books.budgets();
    const active = budgets.filter(({ status }) => status === "active");
    const top = active.filter(({ parent }) => parent === null);
    const capacity = this.#capacity;
    const reserve = reserveOf(budgets);
    const rolled = rolledAt(uses, { books, budgets, capacity: capacity.total, at: now, scaleOf: scales(books.spared(), books.shares(), new Map(top.map(({ id, share }) => [id, share]))) });
    const expected = this.#expectedNow(by);
    const lent = lentIn(books.countedIntervals(from), from, now, budgets);
    const waits = new Map<BudgetId, number>();
    const seen = new Set<string>();
    const ofRun = (type: WorkType | null, model: string | null): number => expected.get(JSON.stringify([type, model])) ?? (capacity.total ?? 0) * 0.005;
    for (const { id, budget, type, model } of waiting) {
      if (seen.has(id)) continue;
      seen.add(id);
      waits.set(budget, (waits.get(budget) ?? 0) + ofRun(type, model));
    }
    const lifetimes = top.some(({ kind, estimateUsd }) => kind === "epic" && estimateUsd !== null) ? this.#lifetimesNow(by, budgets) : new Map<BudgetId, number>();

    const standOf = (budget: StoredBudget, within: number | null): Pick<BudgetNow, "spent" | "real" | "opensAt"> => {
      const own = rolled.of(budget.id);
      return { spent: own.spent, real: own.real, opensAt: within === null ? null : agesBelow(own, within, 0) };
    };
    const all = new Map(top.map((budget): [BudgetId, BudgetNow] => {
      const { id, name, kind, share, lends, neverBorrows, estimateUsd } = budget;
      const allowance = capacity.total === null ? null : (share / 100) * capacity.total;
      const stand = standOf(budget, allowance);
      const spentEver = (lifetimes.get(id) ?? 0) + uses.reduce((sum, use) => (use.budget === id ? sum + use.usd : sum), 0);
      const heldBack = kind === "epic" && estimateUsd !== null && allowance !== null ? Math.min(Math.max(0, estimateUsd - spentEver), Math.max(0, allowance - stand.spent)) : 0;
      return [id, { id, name, kind, share, lends, borrows: !neverBorrows, ...stand, waiting: waits.get(id) ?? 0, heldBack, lent: lent.get(id) ?? 0, returned: rolled.of(id).returned }];
    }));
    const parts = new Map(active.filter(({ parent }) => parent !== null).map((slice): [BudgetId, PartNow] => {
      const allowance = capacity.total === null ? null : (slice.share / 100) * (all.get(slice.parent!)!.share / 100) * capacity.total;
      const { spent, opensAt } = standOf(slice, allowance);
      return [slice.id, { id: slice.id, name: slice.name, share: slice.share, parent: slice.parent!, spent, opensAt }];
    }));
    return {
      capacity: capacity.total, unlearned: capacity.unlearned, rates: capacity.rates, reserve, isEstimated: rolled.isEstimated, budgets: all, parts, used: rolled.used, borrower,
      charged: chargedTo(claims, uses), expected, windfalls: this.#windfallsNow(now, reserve, uses), paths: books.livingPaths(),
    };
  }

  #windfallsNow(now: Seconds, reserve: number, uses: readonly Use[]): Combined["windfalls"] {
    const weekOf = this.#weekOf();
    const onPool = Map.groupBy(uses, ({ provider, model }) => weekOf(provider, model));
    const refills = this.#known.store.books.payments(now - WEEK).filter(({ allowance, kind }) => kind === "windfall" && allowance === "refill");
    const own = new Set(independent(this.#pools.map(({ limit }) => limit)).map(poolId));
    return new Map(this.#pools.filter(({ limit }) => own.has(poolId(limit)) && this.#capacity.rates.has(poolId(limit))).map((pool) => {
      const id = poolId(pool.limit);
      const ends = this.#endsOf(pool, now - 2 * WEEK);
      const { expiring } = this.#weekAt(pool, ends, now, reserve, () => 0, true);
      const refill = this.#refillAt(pool, ends, now, reserve, (one) => onPool.get(one) ?? [], (one, since) => refills.reduce((sum, { provider, window, interval, usd }) => (poolId({ provider, window }) === one && interval >= since ? sum + usd : sum), 0));
      return [id, { expiring, refill }] as const;
    }));
  }

  /** What finished threads of the last four weeks took, by their type of work and model. */
  #expectedNow(by: Attributions): Expected {
    const { books } = this.#known.store;
    const events = this.#known.store.labelEventsNow();
    const key = JSON.stringify([this.#through, events]);
    if (events !== null && this.#expected?.key === key) return this.#expected.found;
    const threadOf = threadsBySession(this.#known.store);
    const works = books.worked(this.#through - (WEEKS_BEFORE + 1) * WEEK).flatMap(({ workspace, session, model, usd, latest }) => {
      const own = threadOf({ workspace, session });
      return own.workspace === null || own.thread === null ? [] : [{ type: by.reportedType(own.workspace, own.thread), model, workspace: own.workspace, thread: own.thread, work: usd, latest }];
    });
    this.#expected = { key, found: medianWork(works, this.#through) };
    return this.#expected.found;
  }

  /** What each budget used before the last seven days. */
  #lifetimesNow(by: Attributions, budgets: readonly StoredBudget[]): ReadonlyMap<BudgetId, number> {
    const { store } = this.#known;
    const until = intervalAt(this.#through - WEEK);
    const events = store.labelEventsNow();
    const key = JSON.stringify([until - (until % DAY), events, budgets]);
    if (events !== null && this.#lifetimes?.key === key) return this.#lifetimes.found;
    const found = new Map(store.lifetimeSpend());
    const threadOf = threadsBySession(store);
    for (const use of store.books.uses(0, by.cuts)) {
      if (use.first >= until) continue;
      const { workspace, thread } = threadOf(use);
      const id = by.of(workspace, thread, use.first).budget.id;
      found.set(id, (found.get(id) ?? 0) + use.usd);
    }
    this.#lifetimes = { key, found };
    return found;
  }
}

interface Counting {
  readonly active: ReadonlyMap<BudgetId, StoredBudget>;
  readonly reserve: number;
  readonly weekOf: (provider: KnownProvider, model: string | null) => PoolId | null;
  readonly ends: ReadonlyMap<PoolId, readonly Ended[]>;
  readonly onPool: ReadonlyMap<PoolId | null, readonly Use[]>;
  /** What early resets have paid, to which this adds. */
  readonly refills: { readonly pool: PoolId; readonly interval: Seconds; readonly usd: number }[];
  readonly purses: Pick<Purses, "overrides" | "releases">;
  readonly sumOf: (id: BudgetId) => { readonly spent: number; readonly real: number; readonly lent: number; readonly returned: number };
  readonly isLimited: boolean;
  readonly payers: Omit<Parameters<typeof settled>[1], "provider" | "interval" | "weekOf" | "isDown" | "purses">;
  readonly corrections: Corrections;
}

/** What the runs that set something aside used since, as far as nobody else can have. */
function chargedTo(claims: readonly Claim[], uses: readonly Use[]): ReadonlyMap<string, number> {
  const charged = new Map<string, number>();
  if (claims.length === 0) return charged;
  const own = Map.groupBy(claims, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const since = Math.min(...claims.map(({ at, beganAt }) => intervalAt(beganAt ?? at)));
  for (const { interval, workspace, thread, usd } of uses) {
    if (interval < since) continue;
    for (const claim of own.get(`${workspace}\n${thread}`) ?? []) {
      const part = chargeShareOf(claim, interval);
      if (part > 0) charged.set(claimKey(claim), (charged.get(claimKey(claim)) ?? 0) + usd * part);
    }
  }
  return charged;
}
