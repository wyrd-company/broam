import { belongsToPeriod, isOverrideActiveInInterval, overridesIn } from "../allowances/overrides.ts";
import { releasesIn, releasesOf, type Release } from "../allowances/releases.ts";
import type { BudgetId, OverrideId, PoolId } from "../interface/v0-2/http-api.generated.ts";
import { expectedFor, GRACE, horizonOf } from "../pools/expected-resets.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import { summed, type Charge, type MeasuredPeriod } from "../pools/measure.ts";
import type { Corrections } from "../pools/limits.ts";
import type { KnownAt } from "../pools/pools.ts";
import { promotionsOf } from "../pools/promotions.ts";
import { DAY, INTERVAL, intervalAt, intervalFrom, poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { Counted, PaidBack, SettledCharge, Store, StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import { isAdmittedAskSpan, needsIn } from "../turns/need.ts";
import type { StoredRunSpan } from "../turns/types.ts";
import type { Budgets } from "./budgets.ts";
import { budgetFor, reserveOn, type Division } from "./division.ts";
import { estimatesBy, leftOn } from "./estimates.ts";
import { borrowedOf, comesBack, inProportion, lendersOf, lentOf, loansOf, totalOf, weigh, type Percents, type Weighed } from "./lending.ts";
import { isDownToReserve, NEARLY, pay, reserveLeft } from "./payments.ts";
import { stoodAt, type StoodAll } from "./settling.ts";
import { expectedIn, waitingOn, type HeldFor, type PastWeek } from "./waiting.ts";

/** An open period of a weekly pool, or one that is over and not settled. */
export interface OpenWeek {
  readonly start: Seconds;
  /** From when it is measured. */
  readonly from: Seconds;
  readonly end: Seconds | null;
  /** When the period before it ended, or 0 for the first period. */
  readonly prevEnd: Seconds;
  readonly resetsAt: Seconds;
  /** The period as it stood at the end of one of its intervals, by what was read until then, with what the pool had used and the limits that were found by then. It is `null` as long as nobody could see that it had begun. */
  readonly asOf: (end: Seconds) => { readonly period: MeasuredPeriod | null; readonly used: number; readonly limits: readonly Limit[] };
  /** The end of the preceding whole-account week as known by an interval end. */
  readonly outerEndAt: (outer: Limit, time: Seconds) => Seconds;
  /** Reads what was done in the weeks before it. */
  readonly before: () => readonly PastWeek[];
}

/** What was written down of the loans and allowances on a weekly pool in one period. */
export interface Noted {
  /** What each budget lent as the loans grew. What it has lent now is the present loans, divided by these parts. */
  readonly parts: Percents;
  /** What each budget's allowance as a lender that came back has paid. */
  readonly back: Percents;
  /** What overrides and returning lenders together have drawn from the reserve. */
  readonly drawn: number;
  /** What each override has paid on this pool. */
  readonly overrideUsed: ReadonlyMap<OverrideId, number>;
  /** All allowance payments (overrides, ready releases, returning lenders) of this period. */
  readonly paid: readonly PaidBack[];
}
export const NOTHING_NOTED: Noted = { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] };

interface Known {
  readonly budgets: Pick<Budgets, "now" | "limitedSince">;
  /** The threads that are held now. */
  readonly held: () => readonly HeldFor[];
  /** Observed run spans from `TurnStore.run_span`, handed in on each pass. */
  readonly runSpans?: () => readonly StoredRunSpan[];
  /** What ready work was given, handed in on each pass too. */
  readonly releases?: () => readonly Release[];
}

type Kept = Pick<Store, "transaction" | "counted" | "paidBack" | "keepCounted" | "uncountFrom" | "overrides" | "removals" | "recordedResets" | "promotions" | "estimates">;

/** Counts the intervals of one pool. */
export interface Counter {
  /** The interval that it begins with. */
  readonly first: Seconds;
  /** Counts every interval of some periods, the oldest first, that is over by a time and was not counted in its period yet. */
  readonly count: (weeks: readonly OpenWeek[], through: Seconds) => void;
}

/**
 * Marks what all allowances paid of some raw charges, each of one interval. Takes every payment of those charges at
 * once and refuses charges that already carry a `paid` part, so partial payment lists can never overwrite each other.
 */
export function withPaid<One extends Charge>(charges: readonly One[], paid: readonly PaidBack[]): readonly One[] {
  if (charges.some((charge) => charge.paid !== undefined)) throw new Error("withPaid takes raw charges and all of their payments at once.");
  if (paid.length === 0) return charges;
  const keyOf = ({ interval, client, session, model }: Pick<Charge, "interval" | "client" | "session" | "model">): string => JSON.stringify([interval, client, session, model]);
  const [parts, extra] = [new Map<string, number>(), new Map<string, number>()];
  for (const one of paid) {
    parts.set(keyOf(one), (parts.get(keyOf(one)) ?? 0) + one.percent);
    if (one.kind === "override") extra.set(keyOf(one), (extra.get(keyOf(one)) ?? 0) + one.percent);
  }
  const intervals = new Set(paid.map(({ interval }) => interval));
  return charges.map((charge) => {
    const part = intervals.has(charge.interval) ? parts.get(keyOf(charge)) : undefined;
    if (part === undefined) return charge;
    const own = extra.get(keyOf(charge));
    return { ...charge, paid: Math.min(part, charge.percent), ...(own === undefined ? {} : { extra: Math.min(own, charge.percent) }) };
  });
}

/**
 * Writes down once, for each interval of a weekly pool's open period, what nobody can tell later: who could lend what
 * the loans grew by, and what a lender that came back was paid from the reserve. A period's charges are worked out
 * again with every reading, and who waited then is not kept. So each interval is counted by the period as it stood at
 * the interval's end, whenever that happens, and an interval that turns out to belong to another period is counted
 * again there. What is written depends on what was known by that end, on the shares and on what waits, and never on when
 * it is counted, together with what, or on what is settled by then. So everything else is handed to it, as it was then.
 */
export class Counting {
  readonly #store: Kept;
  readonly #known: Known;

  constructor(store: Kept, known: Known) {
    this.#store = store;
    this.#known = known;
  }

  /** What was written down for one period, by the intervals that were counted in it. */
  noted(limit: Limit, { start, from }: Pick<MeasuredPeriod, "start" | "from">): Noted {
    const own = this.#store.counted(limit).filter((one) => one.start === start && one.from === from);
    const intervals = new Set(own.map(({ interval }) => interval));
    const paid = this.#store.paidBack(limit).filter(({ interval }) => intervals.has(interval));
    return {
      parts: sumsOf(own.flatMap(({ lent }) => [...lent])),
      back: sumsOf(paid.filter(({ kind }) => kind === "returning").map(({ budget, percent }) => [budget, percent])),
      drawn: paid.filter(({ kind }) => kind === "override" || kind === "need" || kind === "returning").reduce((sum, { percent }) => sum + percent, 0),
      overrideUsed: sumsOf(paid.filter(({ kind, allowance }) => kind === "override" && allowance !== null).map(({ allowance, percent }) => [allowance!, percent])),
      paid,
    };
  }

  /** How each budget and the reserve stood at the end of a week that is settled now, from its charges with what each was for and what paid for it. */
  stood(limit: Limit, period: MeasuredPeriod & { readonly charges: readonly SettledCharge[] }): StoodAll {
    const { budgets } = this.#known;
    const { division } = budgets.now();
    const { parts, drawn } = this.noted(limit, period);
    // A budget can have gone since it lent. What it lent is that of the one that has its share.
    return stoodAt(period, { parts: byBudget(division, parts), drawn }, division, poolId(limit), (charge) => budgetFor(division, charge, charge.interval), budgets.limitedSince() !== null);
  }

  /** Reads what is the same for each interval of a pool, and gives what counts them. `null` while nobody has set a limit or granted an override, and then nothing stays written down. */
  counter(limit: Limit, knownAt: KnownAt, corrections: Corrections): Counter | null {
    const { budgets, held } = this.#known;
    const limitedSince = budgets.limitedSince();
    const poolOverrides = this.#store.overrides().filter((one) => one.pools.some((p) => p.provider === limit.provider && p.account === limit.account && p.window === limit.window));
    const runs = this.#known.runSpans?.() ?? [];
    const poolAskSpans = runs.filter(isAdmittedAskSpan).filter((one) => one.provider === null || one.provider === limit.provider);
    const releases = this.#known.releases?.() ?? [];
    if (limitedSince === null && poolOverrides.length === 0 && poolAskSpans.length === 0) {
      this.#store.uncountFrom(limit, 0);
      return null;
    }
    const askAt = (one: { readonly beganAt: Seconds; readonly needAdmittedAt: Seconds }): Seconds => Math.max(one.beganAt, one.needAdmittedAt);
    const first = intervalAt(Math.min(limitedSince ?? Infinity, ...poolOverrides.map(({ at }) => at), ...poolAskSpans.map(askAt)));
    const facts = { corrections, limit, pool: poolId(limit), division: budgets.now().division, held: held(), knownAt, removals: this.#store.removals(), runs, entries: this.#store.recordedResets(), promotions: this.#store.promotions(), estimates: this.#store.estimates() };
    let counted = this.#store.counted(limit);
    const isIn = ({ interval, start, from }: Counted, week: OpenWeek): boolean => start === week.start && from === week.from && interval >= week.from && (week.end === null || interval < week.end);
    const count: Counter["count"] = (weeks, through) => this.#store.transaction(() => {
      const wrong = counted.findIndex((one) => !weeks.some((week) => isIn(one, week)));
      if (wrong !== -1) {
        this.#store.uncountFrom(limit, counted[wrong]!.interval);
        counted = counted.slice(0, wrong);
      }
      for (const week of weeks) {
        const own = counted.filter((one) => isIn(one, week));
        const weekOverrides = poolOverrides.filter((one) => one.at < through && belongsToPeriod(one, limit, week));
        const weekAskSpans = poolAskSpans.filter((one) => {
          const at = askAt(one);
          return at < through && at >= week.prevEnd && at < (week.end ?? week.resetsAt);
        });
        // Nothing is lent before a day was measured, unless an override, an answer or a release came earlier in the week.
        const weekReleases = releasesOf(releases, limit, week, through);
        const earliestPayer = Math.min(
          weekOverrides.length === 0 ? Infinity : Math.min(...weekOverrides.map(({ at }) => intervalAt(at))),
          weekAskSpans.length === 0 ? Infinity : Math.min(...weekAskSpans.map((one) => intervalAt(askAt(one)))),
          ...weekReleases.map(({ at }) => intervalAt(at)),
        );
        const begins = Math.max(intervalFrom(week.from), Math.min(intervalFrom(week.from + DAY) - 2 * INTERVAL, earliestPayer), first);
        for (let interval = own.length === 0 ? begins : own.at(-1)!.interval + INTERVAL; interval + INTERVAL <= through && (week.end === null || interval < week.end); interval += INTERVAL) {
          const one = this.#countOne(interval, own, week, weekOverrides, weekReleases, facts);
          own.push(one);
          counted.push(one);
        }
      }
    });
    return { first, count };
  }

  #countOne(interval: Seconds, before: readonly Counted[], { start, from, prevEnd, asOf, outerEndAt, before: weeksBefore }: OpenWeek, weekOverrides: readonly StoredOverride[], weekReleases: readonly Release[], { limit, pool, division, held, knownAt, corrections, removals, runs, entries, promotions, estimates }: Facts): Counted {
    const end = interval + INTERVAL;
    const { period, used, limits } = asOf(end);
    const { whoseOf, apart, purposeOf, ancestorsOf } = knownAt(end);
    const budgetOf: BudgetOf = (charge) => budgetFor(division, purposeOf(charge), charge.interval);
    const ahead = { promotions: promotionsOf(promotions, limit, end), left: leftOn(estimatesBy(estimates, end), limit, limits, corrections, division) };
    const stand = (all: readonly Charge[], planUntil?: Seconds): Weighed["own"] => {
      const present = period && { ...period, charges: summed(all, apart) };
      // What waits is expected to use what threads had used by then.
      const waiting = held.length === 0 ? new Map() : waitingOn(limit, expectedIn(present, weeksBefore(), whoseOf, (charge) => purposeOf(charge)["work-type"]), held, division, limits, corrections);
      return weigh({ present, used }, null, budgetOf, division, pool, waiting, planUntil === undefined ? ahead : { ...ahead, planUntil }).own;
    };

    const earlierIntervals = new Set(before.map((one) => one.interval));
    const paid = this.#store.paidBack(limit).filter((one) => earlierIntervals.has(one.interval));
    const raw = period?.charges ?? [];
    const charges = withPaid(raw, paid);
    // 1. Estimate question answers (solo full or time-proportional share) and overrides pay first from the reserve.
    const needPaid = needsIn(charges.filter((charge) => charge.interval === interval), limit.provider, interval, whoseOf, budgetOf, removals, runs);
    const paidAfterNeeds = needPaid.length === 0 ? paid : [...paid, ...needPaid];
    const afterNeeds = needPaid.length === 0 ? charges : withPaid(raw, paidAfterNeeds);
    const activeOverrides = weekOverrides.filter((one) => isOverrideActiveInInterval(one, interval, removals));
    const overrideUsedBefore = sumsOf(paid.filter(({ kind, allowance }) => kind === "override" && allowance !== null).map(({ allowance, percent }) => [allowance!, percent]));
    const overridePaid = overridesIn(afterNeeds.filter((charge) => charge.interval === interval), activeOverrides, overrideUsedBefore, whoseOf, ancestorsOf, budgetOf);
    const paidAfterOverrides = overridePaid.length === 0 ? paidAfterNeeds : [...paidAfterNeeds, ...overridePaid];
    const afterOverrides = overridePaid.length === 0 ? afterNeeds : withPaid(raw, paidAfterOverrides);
    // 2. A ready release pays for its work next, and takes nothing from the reserve.
    const releasedBefore = sumsOf(paid.filter(({ kind }) => kind === "release").map(({ allowance, percent }) => [allowance!, percent]));
    const released = releasesIn(afterOverrides.filter((charge) => charge.interval === interval), interval, weekReleases.filter(({ at }) => at < end), releasedBefore, { whoseOf, ancestorsOf, ownerOf: (charge) => purposeOf(charge).owner, budgetOf });
    const paidAfterReleases = [...paidAfterOverrides, ...released];
    const afterReleases = released.length === 0 ? afterOverrides : withPaid(raw, paidAfterReleases);
    let own = stand(afterReleases);
    const last = before.at(-1);
    // 3. Returning lenders pay with whatever of the reserve overrides and need answers left.
    const drawnBefore = paid.filter(({ kind }) => kind === "override" || kind === "need" || kind === "returning").reduce((sum, { percent }) => sum + percent, 0);
    const overrideNow = overridePaid.reduce((sum, { percent }) => sum + percent, 0) + needPaid.reduce((sum, { percent }) => sum + percent, 0);
    const backBefore = sumsOf(paid.filter(({ kind }) => kind === "returning").map((one) => [one.budget, one.percent]));
    const back = last === undefined ? [] : backIn(afterReleases.filter((charge) => charge.interval === interval), { own, last, division, pool, budgetOf, parts: sumsOf(before.flatMap(({ lent }) => [...lent])), back: backBefore, drawnBefore, overrideNow });
    const final = back.length === 0 ? afterReleases : withPaid(raw, [...paidAfterReleases, ...back]);
    if (back.length > 0) own = stand(final);
    const loans = totalOf(loansOf(own));
    const growth = loans - (last?.loans ?? 0);
    // Only the division of new borrowing among its lenders follows the plan at the interval end.
    if (growth > NEARLY && period !== null && entries.length > 0) {
      const then = new Map(entries.filter(({ at, goneAt, expectedAt }) => at < end && (goneAt === null || goneAt >= end) && end < expectedAt + GRACE).map((entry) => [entry.of, entry]));
      const expected = expectedFor(then, limit, limits, end, period.resetsAt, (one) => one === limit ? prevEnd : outerEndAt(one, end));
      const horizon = horizonOf(expected, period.to);
      if (horizon !== undefined) own = stand(final, horizon);
    }
    const one: Counted = { interval, start, from, used, loans, lent: growth > NEARLY ? inProportion(growth, new Map([...own].map(([id, { lends }]) => [id, lends]))) : new Map() };
    this.#store.keepCounted(limit, one, [...needPaid, ...overridePaid, ...released, ...back]);
    return one;
  }
}

/** What does not change from one interval to the next. */
interface Facts {
  readonly limit: Limit;
  readonly pool: PoolId;
  readonly division: Division;
  readonly held: readonly HeldFor[];
  readonly knownAt: KnownAt;
  readonly corrections: Corrections;
  readonly removals: readonly WorkspaceRemoval[];
  readonly runs: readonly StoredRunSpan[];
  readonly entries: ReturnType<Store["recordedResets"]>;
  readonly promotions: ReturnType<Store["promotions"]>;
  readonly estimates: ReturnType<Store["estimates"]>;
}

const sumsOf = (parts: Iterable<readonly [BudgetId, number]>): Percents => {
  const sums = new Map<BudgetId, number>();
  for (const [id, part] of parts) sums.set(id, (sums.get(id) ?? 0) + part);
  return sums;
};
/** Has what was written down of a budget that is gone count for the one that has its share and its charges now. */
export const byBudget = (division: Division, parts: Percents): Percents => sumsOf([...parts].map(([id, part]) => [budgetFor(division, { owner: id }), part]));

/** What the allowances of lenders pay of the charges of an interval that began with the pool down to its reserve, after overrides drew from it. */
function backIn(charges: readonly Charge[], { own, last, division, pool, budgetOf, parts, back, drawnBefore, overrideNow }: { readonly own: Weighed["own"]; readonly last: Counted; readonly division: Division; readonly pool: PoolId; readonly budgetOf: BudgetOf; readonly drawnBefore: number; readonly overrideNow: number } & Pick<Noted, "parts" | "back">): PaidBack[] {
  const reserve = reserveOn(division, pool);
  const leftBefore = reserveLeft({ reserve, drawn: drawnBefore, used: last.used });
  if (leftBefore <= NEARLY || !isDownToReserve({ used: last.used, reserveLeft: leftBefore })) return [];
  const left = reserveLeft({ reserve, drawn: drawnBefore + overrideNow, used: last.used + overrideNow });
  if (left <= NEARLY) return [];
  const charged = sumsOf(charges.map((charge) => [budgetOf(charge), ordinaryOf(charge)]));
  const earlier = new Map([...own].map(([id, { share, ordinary }]) => [id, { share, ordinary: Math.max(0, ordinary - (charged.get(id) ?? 0)) }]));
  const lent = lentOf(lendersOf(new Map([...earlier].map(([id, one]) => [id, borrowedOf(one)])), byBudget(division, parts)));
  const had = byBudget(division, back);
  const pays = new Map([...charged].map(([id, charge]) => {
    const { share, ordinary } = earlier.get(id)!;
    return [id, pay(charge, { returning: comesBack({ share, ordinary, lent: lent.get(id) ?? 0, back: had.get(id) ?? 0, left: Infinity }), share, ordinary }).returning] as const;
  }));
  // Together they get no more than is left of the reserve.
  const part = Math.min(1, left / totalOf(pays));
  return charges.flatMap((charge): PaidBack[] => {
    const budget = budgetOf(charge);
    const percent = charged.get(budget)! > 0 ? (pays.get(budget)! * part * ordinaryOf(charge)) / charged.get(budget)! : 0;
    const { interval, client, session, model } = charge;
    return percent > 0 ? [{ interval, client, session, model, budget, kind: "returning", allowance: null, percent }] : [];
  });
}
