import { NEARLY } from "../budgets/payments.ts";
import type { Charge, MeasuredPeriod, PoolState } from "./measure.ts";
import { DAY, type Promotion, type Seconds } from "./types.ts";

/** What a budget, or everything together, is on course to use of a pool. */
export interface Course {
  /** Percent used so far. */
  readonly used: number;
  /** The part of that which its share and loans paid. For everything together and for outside use, all of it. */
  readonly ordinary: number;
  /** What it uses in that way, in percent of the pool's period for each second. */
  readonly pace: number;
  /** Percent used at the reset if nothing closed before. */
  readonly heading: number;
  /** Percent used at the reset. */
  readonly forecast: number;
}

export interface Forecast {
  /** The time that the pace counts on from: the end of the last interval. */
  readonly from: Seconds;
  readonly resetsAt: Seconds;
  /** The promotion that ends before the reset. From then on every pace is `factor` times what it was. */
  readonly promotion: Promotion | null;
  readonly pool: Pick<Course, "used" | "pace" | "forecast">;
  readonly budgets: ReadonlyMap<string, Course>;
  readonly outside: Course;
}

/** Where everything would come to if nothing closed. */
export interface Courses extends Pick<Forecast, "from" | "resetsAt" | "promotion"> {
  readonly budgets: ReadonlyMap<string, Omit<Course, "forecast">>;
  readonly outside: Course;
  /** What was used before Broam measured the period. */
  readonly before: number;
  /** What the pool used in all, as it was read last. */
  readonly used: number;
}

/** Which budget a charge falls in. */
export type BudgetOf = (charge: Pick<Charge, "workspace" | "session" | "interval">) => string;

/** The part of a charge that its budget's share and loans paid. */
export const ordinaryOf = ({ percent, paid = 0 }: Pick<Charge, "percent" | "paid">): number => Math.max(0, percent - paid);

/** The work behind that part. */
export const ordinaryWorkOf = (charge: Pick<Charge, "percent" | "paid" | "work" | "ordinaryWork">): number =>
  charge.ordinaryWork ?? (charge.paid ? (charge.work * ordinaryOf(charge)) / charge.percent : charge.work);

/** What a budget used in a period: all of it, the part that its share and loans paid, and the work behind that part, in US dollars at list price. */
export interface Sum {
  readonly used: number;
  readonly ordinary: number;
  readonly work: number;
}
export function sumsOf(charges: readonly Charge[], budgetOf: BudgetOf): ReadonlyMap<string, Sum> {
  const sums = new Map<string, { -readonly [Key in keyof Sum]: number }>();
  for (const charge of charges) {
    const sum = sums.getOrInsertComputed(budgetOf(charge), () => ({ used: 0, ordinary: 0, work: 0 }));
    sum.used += charge.percent;
    sum.ordinary += ordinaryOf(charge);
    sum.work += ordinaryWorkOf(charge);
  }
  return sums;
}
const NO_USE: Sum = { used: 0, ordinary: 0, work: 0 };

/**
 * Where every budget would come to at the reset if it went on as it does and nothing closed, by what each used so far.
 * Before a day of a period was measured the paces are those of `previous`, the last period that stands for a week, by
 * what `budgetOf` says of its charges now. `null` while nothing is known about how much one percent takes, and while
 * there is no pace to go by.
 */
export function coursesOf(state: Pick<PoolState, "present" | "used">, sums: ReadonlyMap<string, Sum>, previous: MeasuredPeriod | null, budgetOf: BudgetOf, promotions: readonly Promotion[] = []): Courses | null {
  const period = state.present;
  const workPerPercent = period?.workPerPercent ?? null;
  if (period === null || workPerPercent === null) return null;
  const paced = isFirstDay(period) ? previous : period;
  // Work of a period in which nothing had a price is in tokens, and gives no pace in dollars.
  if (paced === null || paced.workPerPercent === null) return null;
  const paces = paced === period ? sums : sumsOf(paced.charges, budgetOf);
  const seconds = paced.to - paced.from;

  const promotion = promotions.find(({ until }) => until > period.to && until < period.resetsAt) ?? null;
  const left = Math.max(0, lasting({ promotion }, period.to, period.resetsAt));
  /** `work` is what the pace comes from. */
  const course = ({ used, ordinary }: Pick<Sum, "used" | "ordinary">, work: number): Omit<Course, "forecast"> => {
    const pace = work / seconds / workPerPercent;
    return { used, ordinary, pace, heading: used + pace * left };
  };
  const budgets = new Map([...new Set([...sums.keys(), ...paces.keys()])].map((budget) => [budget, course(sums.get(budget) ?? NO_USE, (paces.get(budget) ?? NO_USE).work)] as const));
  const used = period.outside ?? 0;
  const outside = course({ used, ordinary: used }, (paced.outside ?? 0) * paced.workPerPercent);
  return { from: period.to, resetsAt: period.resetsAt, promotion, budgets, outside: { ...outside, forecast: outside.heading }, before: period.before, used: state.used ?? 0 };
}

/** What some work takes of a pool when it is spread evenly until the reset, in percent. What is done after the end of a promotion takes more. */
export const stillTakes = (work: number, workPerPercent: number, { from, resetsAt, promotion }: Pick<Forecast, "from" | "resetsAt" | "promotion">): number =>
  (work / workPerPercent) * (resetsAt > from ? lasting({ promotion }, from, resetsAt) / (resetsAt - from) : 1);

/** Where a pool lands at its reset. `closesAt` gives how far a budget's ordinary use can grow before the budget is closed until the reset, and it grows no further then. */
export function forecastOf({ budgets: courses, before, used, ...rest }: Courses, closesAt: (budget: string) => number = () => Infinity): Forecast {
  const { outside } = rest;
  const budgets = new Map([...courses].map(([budget, course]) => [budget, { ...course, forecast: Math.min(course.heading, Math.max(course.used, closesAt(budget) + (course.used - course.ordinary))) }] as const));
  const all = [...budgets.values(), outside];
  const total = (of: (one: Course) => number): number => all.reduce((sum, one) => sum + of(one), before);
  return { ...rest, budgets, pool: { used: total((one) => one.used), pace: all.reduce((sum, { pace }) => sum + pace, 0), forecast: Math.max(total(({ forecast }) => forecast), used) } };
}

/** Whether less than a day of a period was measured, so that its own pace says nothing yet. */
export const isFirstDay = ({ from, to }: Pick<MeasuredPeriod, "from" | "to">): boolean => to - from < DAY;

/** How much of a period has to be measured for its pace to stand for a week. Any six days in a row have their nights and a day of the weekend, and five can be all work. */
export const WEEK_MEASURED = 6 * DAY;

/** When a course reaches a level, or `null` when that is not before the reset or has happened. */
export function reaches({ used, pace }: Pick<Course, "used" | "pace">, level: number, { from, resetsAt, promotion }: Pick<Forecast, "from" | "resetsAt" | "promotion">): Seconds | null {
  if (used >= level || pace <= 0) return null;
  const even = from + (level - used) / pace;
  const since = Math.max(from, promotion?.until ?? from);
  const at = promotion === null || even <= promotion.until ? even : since + (even - since) / promotion.factor;
  return at < resetsAt ? at : null;
}

/** When a pool reaches a level, with every budget growing until it closes, or `null` when that is not before the reset or has happened. */
export function poolReaches(forecast: Forecast, level: number): Seconds | null {
  const { from, resetsAt, pool, budgets, outside } = forecast;
  if (pool.used >= level) return null;
  const courses = [...budgets.values(), outside].filter(({ pace }) => pace > 0);
  /** When each of them stops growing. */
  const ends = courses.map((course) => (course.forecast < course.heading ? (reaches(course, course.forecast, forecast) ?? from) : resetsAt));
  let used = pool.used;
  let at = from;
  for (const end of [...new Set(ends)].filter((one) => one > from).sort((one, other) => one - other)) {
    const pace = courses.reduce((sum, course, index) => (ends[index]! >= end ? sum + course.pace : sum), 0);
    const found = reaches({ used, pace }, level, { ...forecast, from: at, resetsAt: end });
    if (found !== null) return found;
    used += pace * lasting(forecast, at, end);
    at = end;
    // Budgets that all end at their shares come to the reserve exactly, but for how small numbers are added up.
    if (used >= level - NEARLY && at < resetsAt) return at;
  }
  return null;
}

/** The seconds between two times, with those after a promotion counted as often as they take more. */
export const lasting = ({ promotion }: Pick<Forecast, "promotion">, from: Seconds, to: Seconds): number => to - from + (promotion === null ? 0 : Math.max(0, to - Math.max(from, promotion.until)) * (promotion.factor - 1));

/** The part of a period that has passed, from 0 to 1. */
export const elapsed = ({ start, resetsAt }: Pick<MeasuredPeriod, "start" | "resetsAt">, now: Seconds): number => Math.min(1, Math.max(0, (now - start) / (resetsAt - start)));
