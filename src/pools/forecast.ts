import type { Charge, MeasuredPeriod, PoolState } from "./measure.ts";
import { DAY, type Promotion, type Seconds } from "./types.ts";

/** What a budget, or everything together, is on course to use of a pool. */
export interface Course {
  /** Percent used so far. */
  readonly used: number;
  /** Percent of the pool's period for each second. */
  readonly pace: number;
  /** Percent used at the reset. */
  readonly forecast: number;
}

export interface Forecast {
  /** The time that the pace counts on from: the end of the last interval. */
  readonly from: Seconds;
  readonly resetsAt: Seconds;
  /** The promotion that ends before the reset. From then on every pace is `factor` times what it was. */
  readonly promotion: Promotion | null;
  readonly pool: Course;
  readonly budgets: ReadonlyMap<string, Course>;
}

/** Which budget a charge falls in. */
export type BudgetOf = (charge: Pick<Charge, "workspace" | "session" | "interval">) => string;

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
  for (const charge of period.charges) budgets.set(budgetOf(charge), (budgets.get(budgetOf(charge)) ?? 0) + charge.work / seconds);
  return { budgets, outside: ((period.outside ?? 0) * (period.workPerPercent ?? 0)) / seconds };
}

/**
 * Where a pool lands at its reset when every budget goes on as it does. `null` while nothing is known about how much one
 * percent takes. In a period's first day the paces are those of the period before it, which `settled` gives.
 */
export function forecastOf(state: PoolState, settled: () => MeasuredPeriod | null, budgetOf: BudgetOf, promotions: readonly Promotion[] = []): Forecast | null {
  const period = state.present;
  const workPerPercent = period?.workPerPercent ?? null;
  if (period === null || workPerPercent === null) return null;
  // Work of a period in which nothing had a price is in tokens, and gives no pace in dollars.
  const before = period.to - period.start < DAY ? settled() : null;
  const paces = pacesOf(before !== null && before.to > before.from && before.workPerPercent !== null ? before : period, budgetOf);

  const promotion = promotions.find(({ until }) => until > period.to && until < period.resetsAt) ?? null;
  const after = promotion === null ? 0 : period.resetsAt - promotion.until;
  /** The seconds that are left, with those after a promotion counted as often as they take more. */
  const left = Math.max(0, period.resetsAt - period.to) + after * ((promotion?.factor ?? 1) - 1);
  const course = (used: number, work: number): Course => ({ used, pace: work / workPerPercent, forecast: used + (work / workPerPercent) * left });
  const charged = new Map<string, number>();
  for (const charge of period.charges) charged.set(budgetOf(charge), (charged.get(budgetOf(charge)) ?? 0) + charge.percent);
  const budgets = new Map([...new Set([...charged.keys(), ...paces.budgets.keys()])].map((budget) => [budget, course(charged.get(budget) ?? 0, paces.budgets.get(budget) ?? 0)] as const));

  const all = [...budgets.values(), course(period.outside ?? 0, paces.outside)];
  const total = (of: (one: Course) => number): number => all.reduce((sum, one) => sum + of(one), period.before);
  const pool = { used: total(({ used }) => used), pace: all.reduce((sum, { pace }) => sum + pace, 0), forecast: Math.max(total(({ forecast }) => forecast), state.used ?? 0) };
  return { from: period.to, resetsAt: period.resetsAt, promotion, pool, budgets };
}

/** When a course reaches a level, or `null` when that is not before the reset or has happened. */
export function reaches({ used, pace }: Course, level: number, { from, resetsAt, promotion }: Pick<Forecast, "from" | "resetsAt" | "promotion">): Seconds | null {
  if (used >= level || pace <= 0) return null;
  const even = from + (level - used) / pace;
  const at = promotion === null || even <= promotion.until ? even : promotion.until + (even - promotion.until) / promotion.factor;
  return at < resetsAt ? at : null;
}

/** The part of a period that has passed, from 0 to 1. */
export const elapsed = ({ start, resetsAt }: Pick<MeasuredPeriod, "start" | "resetsAt">, now: Seconds): number => Math.min(1, Math.max(0, (now - start) / (resetsAt - start)));
