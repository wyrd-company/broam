import type { Charge, MeasuredPeriod, PoolState } from "./measure.ts";
import { DAY, type Promotion, type Seconds } from "./types.ts";

/** What a budget, or everything together, is on course to use of a pool. */
export interface Course {
  /** Percent used so far. */
  readonly used: number;
  /** Percent of the pool's period for each second. */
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

/** Which budget a charge of a period falls in. */
export type BudgetOf = (charge: Pick<Charge, "workspace" | "session" | "interval">, period: Pick<MeasuredPeriod, "end">) => string;

/** What was worked in a period, in US dollars at list price, for each budget and outside. */
interface Paces {
  readonly budgets: ReadonlyMap<string, number>;
  readonly outside: number;
}

/** The work for each second of a period since it is measured. */
function pacesOf(period: MeasuredPeriod, budgetOf: BudgetOf): Paces {
  const seconds = period.to - period.from;
  const budgets = new Map<string, number>();
  if (seconds <= 0) return { budgets, outside: 0 };
  for (const charge of period.charges) budgets.set(budgetOf(charge, period), (budgets.get(budgetOf(charge, period)) ?? 0) + charge.work / seconds);
  return { budgets, outside: ((period.outside ?? 0) * (period.workPerPercent ?? 0)) / seconds };
}

/**
 * Where a pool lands at its reset when every budget goes on as it does. `null` while nothing is known about how much one
 * percent takes. In a period's first day the paces are those of the period before it. `closesAt` gives what a budget can
 * use before it is closed until the reset, and it grows no further then.
 */
export function forecastOf(state: PoolState, previous: MeasuredPeriod | null, budgetOf: BudgetOf, closesAt: (budget: string) => number = () => Infinity, promotions: readonly Promotion[] = []): Forecast | null {
  const period = state.present;
  const workPerPercent = period?.workPerPercent ?? null;
  if (period === null || workPerPercent === null) return null;
  // Work of a period in which nothing had a price is in tokens, and gives no pace in dollars.
  const before = isFirstDay(period) ? previous : null;
  const paces = pacesOf(before !== null && before.to > before.from && before.workPerPercent !== null ? before : period, budgetOf);

  const promotion = promotions.find(({ until }) => until > period.to && until < period.resetsAt) ?? null;
  const left = Math.max(0, lasting({ promotion }, period.to, period.resetsAt));
  const course = (used: number, work: number, most = Infinity): Course => {
    const heading = used + (work / workPerPercent) * left;
    return { used, pace: work / workPerPercent, heading, forecast: Math.min(heading, Math.max(used, most)) };
  };
  const charged = new Map<string, number>();
  for (const charge of period.charges) charged.set(budgetOf(charge, period), (charged.get(budgetOf(charge, period)) ?? 0) + charge.percent);
  const budgets = new Map([...new Set([...charged.keys(), ...paces.budgets.keys()])].map((budget) => [budget, course(charged.get(budget) ?? 0, paces.budgets.get(budget) ?? 0, closesAt(budget))] as const));

  const outside = course(period.outside ?? 0, paces.outside);
  const all = [...budgets.values(), outside];
  const total = (of: (one: Course) => number): number => all.reduce((sum, one) => sum + of(one), period.before);
  const pool = { used: total(({ used }) => used), pace: all.reduce((sum, { pace }) => sum + pace, 0), forecast: Math.max(total(({ forecast }) => forecast), state.used ?? 0) };
  return { from: period.to, resetsAt: period.resetsAt, promotion, pool, budgets, outside };
}

/** Whether too little of a period has passed for its own pace to say anything. */
export const isFirstDay = ({ start, to }: Pick<MeasuredPeriod, "start" | "to">): boolean => to - start < DAY;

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
    if (used >= level && at < resetsAt) return at;
  }
  return null;
}

/** The seconds between two times, with those after a promotion counted as often as they take more. */
const lasting = ({ promotion }: Pick<Forecast, "promotion">, from: Seconds, to: Seconds): number => to - from + (promotion === null ? 0 : Math.max(0, to - Math.max(from, promotion.until)) * (promotion.factor - 1));

/** The part of a period that has passed, from 0 to 1. */
export const elapsed = ({ start, resetsAt }: Pick<MeasuredPeriod, "start" | "resetsAt">, now: Seconds): number => Math.min(1, Math.max(0, (now - start) / (resetsAt - start)));
