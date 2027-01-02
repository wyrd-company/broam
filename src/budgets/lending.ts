import type { BudgetId, PoolId } from "../interface/v0-2/http-api.generated.ts";
import { coursesOf, elapsed, isFirstDay, lasting, stillTakes, sumsOf, type BudgetOf, type Course, type Courses } from "../pools/forecast.ts";
import type { MeasuredPeriod, PoolState } from "../pools/measure.ts";
import type { Promotion, Seconds } from "../pools/types.ts";
import { inOrder, sliceOn, type Division } from "./division.ts";
import { countsOf } from "./estimates.ts";
import { isUsedUp, NEARLY } from "./payments.ts";

// What each budget is on course for on one weekly pool, what it lends, and what the others borrowed. Every number is a
// percentage of that pool. This is the only place that works these out: whatever is written down for an interval and
// whatever is decided or shown comes from here.

/** A budget opens when this much can be borrowed, so that a loan is worth a turn. */
export const STEP = 1;

export type Percents = ReadonlyMap<BudgetId, number>;
export const totalOf = (parts: Percents | readonly number[]): number => [...parts.values()].reduce((sum, part) => sum + part, 0);

/** A budget by its own part of the pool, beside its epics. */
export interface Own {
  readonly share: number;
  /** Everything charged to it. */
  readonly used: number;
  /** The part that its share and loans paid. */
  readonly ordinary: number;
  /** What it leaves unused by its own forecast. 0 while that is not known, or when it keeps its share. */
  readonly spare: number;
  /** What it lends of that by now. */
  readonly lends: number;
  /** Whether it borrows once its share is used, as every budget does that a person did not set otherwise. */
  readonly borrows: boolean;
}
export interface Weighed {
  readonly own: ReadonlyMap<BudgetId, Own>;
  /** Where everything would come to if nothing closed, or `null` when nobody can say. */
  readonly courses: Courses | null;
  /** What all of them would leave unused once more of the week has passed, from 0 to 1, if each goes on at its pace. */
  readonly spareAt: (passed: number) => number;
}

/** What a budget is not on course to use: its share without its ordinary use, what waits, and the larger of what its pace adds until the reset and what an estimate still asks for. */
export const spareOf = ({ share, ordinary, waiting = 0, adds, needs = 0 }: { readonly share: number; readonly ordinary: number; readonly waiting?: number; readonly adds: number; readonly needs?: number }): number => Math.max(0, share - ordinary - waiting - Math.max(adds, needs));

/** What a course adds until the reset. */
const growthOf = (course: Pick<Course, "used" | "heading"> | undefined): number => (course === undefined ? 0 : course.heading - course.used);

/** What a budget has borrowed: its ordinary use beyond the share that it has now. */
export const borrowedOf = ({ share, ordinary }: Pick<Own, "share" | "ordinary">): number => (ordinary > share + NEARLY ? ordinary - share : 0);

/** What was said of the time to come on a weekly pool. */
export interface Ahead {
  readonly planUntil?: Seconds;
  readonly promotions?: readonly Promotion[];
  /** The work that is left of each budget's estimate, where it has one for the pool. */
  readonly left?: ReadonlyMap<BudgetId, number>;
}

/** Works out where each budget stands on a weekly pool, and what it can lend. `waiting` is what the work that waits in it is expected to use. */
export function weigh(state: Pick<PoolState, "present" | "used"> | null, previous: MeasuredPeriod | null, budgetOf: BudgetOf, division: Division, pool: PoolId, waiting: Percents = new Map(), { promotions, planUntil, left = new Map() }: Ahead = {}): Weighed {
  const period = state?.present ?? null;
  const sums = sumsOf(period?.charges ?? [], budgetOf);
  const byPace = state === null ? null : coursesOf(state, sums, previous, budgetOf, promotions, planUntil);
  // A pace says nothing before a day of it was measured.
  const isEarly = period === null || isFirstDay(period);
  const passed = period === null ? 0 : elapsed({ start: period.start, resetsAt: planUntil ?? period.resetsAt }, period.to);
  // An epic with an estimate goes on until that is done, and not at its pace.
  const shares = new Map(inOrder(division).map((id) => [id, sliceOn(division, id, pool)]));
  const budgets = new Map(byPace?.budgets);
  for (const [id, work] of byPace === null ? [] : left) {
    const { used, ordinary, heading } = budgets.get(id) ?? { used: 0, ordinary: 0, heading: 0 };
    const takes = stillTakes(work, period!.workPerPercent!, byPace!);
    const adds = planUntil !== undefined && passed === 1 ? 0 : isEarly ? takes : countsOf({ takes, byPace: heading - used, shareLeft: shares.get(id)! - ordinary, weekLeft: 1 - passed });
    const seconds = lasting(byPace!, byPace!.from, byPace!.resetsAt);
    budgets.set(id, { used, ordinary, pace: seconds > 0 ? adds / seconds : 0, heading: used + adds });
  }
  const courses = byPace === null ? null : { ...byPace, budgets };
  /** What a budget leaves unused once so much of the week has passed, if it goes on at its pace until then. */
  const spareOn = (id: BudgetId, then: number): number => {
    if (courses === null || isEarly || division.keeps.has(id)) return 0;
    const share = shares.get(id)!;
    const { ordinary } = sums.get(id) ?? { ordinary: 0 };
    const adds = growthOf(byPace?.budgets.get(id));
    // What it does until then is a part of what its pace adds. It is done of its estimate and of its share too, and less of what is left counts.
    const done = left.has(id) && passed < 1 ? (adds * (then - passed)) / (1 - passed) : 0;
    const needs = left.has(id) ? countsOf({ takes: Math.max(0, stillTakes(left.get(id)!, period.workPerPercent!, courses) - done), byPace: adds - done, shareLeft: share - ordinary - done, weekLeft: 1 - then }) : 0;
    return spareOf({ share, ordinary: ordinary + done, waiting: waiting.get(id) ?? 0, adds: adds - done, needs });
  };
  const own = new Map([...shares].map(([id, share]) => {
    const { used, ordinary } = sums.get(id) ?? { used: 0, ordinary: 0 };
    const spare = spareOn(id, passed);
    return [id, { share, used, ordinary, spare, lends: spare * passed ** 2, borrows: !division.neverBorrows.has(id) }] as const;
  }));
  const spareAt = (then: number): number => totalOf([...own.keys()].map((id) => spareOn(id, then)));
  return { own, courses, spareAt };
}

/** Whether a loan is what a budget needs to go on, and can be had: it has used its share, and has one. A budget without a share on a pool borrows nothing there, and neither does one that never borrows. Both wait for the reset. */
export const mayBorrow = ({ share, ordinary, borrows }: Pick<Own, "share" | "ordinary" | "borrows">): boolean => borrows && share > 0 && isUsedUp({ share, ordinary });

/** What every budget has borrowed, of those that did. */
export const loansOf = (own: Weighed["own"]): Percents => new Map([...own].flatMap(([id, one]) => (borrowedOf(one) > 0 ? [[id, borrowedOf(one)]] : [])));

/** Divides an amount in proportion to some weights. Nobody gets anything when there are none. */
export function inProportion(amount: number, weights: Percents): Percents {
  const all = totalOf(weights);
  return new Map(all > 0 ? [...weights].flatMap(([id, weight]) => (weight > 0 ? [[id, (amount * weight) / all]] : [])) : []);
}

/** Who lent what each budget borrowed, by the parts that were written down as the loans grew. What a budget lent before counts for the loans of others, and never for one of its own. */
export function lendersOf(loans: Percents, parts: Percents): ReadonlyMap<BudgetId, Percents> {
  return new Map([...loans].map(([borrower, borrowed]) => [borrower, inProportion(borrowed, new Map([...parts].filter(([lender]) => lender !== borrower)))]));
}
/** What each budget lent, over all who borrowed it. */
export function lentOf(lenders: ReturnType<typeof lendersOf>): Percents {
  const lent = new Map<BudgetId, number>();
  for (const parts of lenders.values()) for (const [lender, part] of parts) lent.set(lender, (lent.get(lender) ?? 0) + part);
  return lent;
}

/** What a lender may take from the reserve once the pool is down to it: what it lent and has not had back, never past its share, and no more than is left there. */
export const comesBack = ({ share, ordinary, lent, back, left }: { readonly share: number; readonly ordinary: number; readonly lent: number; readonly back: number; readonly left: number }): number => Math.max(0, Math.min(lent - back, share - ordinary - back, left));

/** What can be borrowed, before what runs have claimed of it: the smaller of what all lend together without what is borrowed, and what the pool has above its reserve. */
export const canBorrow = (own: Weighed["own"], above: number): number => Math.max(0, Math.min(totalOf([...own.values()].map(({ lends }) => lends)) - totalOf(loansOf(own)), above));

/** A budget that is on course to borrow. */
interface Borrowing {
  readonly id: BudgetId;
  readonly share: number;
  readonly borrowed: number;
  /** How much more it would use. */
  readonly wants: number;
}
/** Divides what is on course to be lent between those that would use it. The one that has borrowed least for the size of its share is served first, until it has borrowed as much for it as the next one, and so on. */
export function shareOut(amount: number, wanting: readonly Borrowing[]): Percents {
  const loads = wanting.filter(({ share, wants }) => share > 0 && wants > 0).map(({ id, share, borrowed, wants }) => ({ id, share, from: borrowed / share, to: (borrowed + wants) / share }));
  const given = new Map(loads.map(({ id }) => [id, 0]));
  let left = amount;
  const levels = [...new Set(loads.flatMap(({ from, to }) => [from, to]))].sort((one, other) => one - other);
  for (const [index, level] of levels.slice(1).entries()) {
    const taking = loads.filter(({ from, to }) => from < level && to >= level);
    const all = taking.reduce((sum, { share }) => sum + share, 0);
    const rise = all === 0 ? 0 : Math.min(level - levels[index]!, left / all);
    for (const { id, share } of taking) given.set(id, given.get(id)! + rise * share);
    left -= rise * all;
    if (left <= NEARLY) break;
  }
  return given;
}
