import type { BudgetId, PoolId, Share } from "../interface/v0-2/http-api.generated.ts";
import { sumsOf } from "../pools/forecast.ts";
import type { MeasuredPeriod } from "../pools/measure.ts";
import type { Noted } from "./counting.ts";
import { inOrder, productOf, reserveOn, sliceOn, UNASSIGNED, type Division } from "./division.ts";
import { borrowedOf, lendersOf, lentOf, type Percents } from "./lending.ts";
import { reserveLeft } from "./payments.ts";

/** How a budget stood beside its epics when a week was settled, in percent of the pool. */
export interface Stood {
  readonly budget: BudgetId;
  readonly name: string;
  /** The product whose share its own was a part of. */
  readonly product: BudgetId | null;
  readonly share: Share;
  /** Everything charged to it. */
  readonly used: number;
  /** What overrides paid of that. */
  readonly extra: number;
  /** What it used beyond its share, without what allowances paid. */
  readonly borrowed: number;
  readonly lent: number;
  /** What of its share neither it nor anybody else used. */
  readonly expired: number;
}
/** How everybody stood then, each product before its epics and Unassigned last. */
export interface StoodAll {
  readonly reserve: Share;
  readonly reserveLeft: number;
  readonly budgets: readonly Stood[];
}

/** Works out once how each budget stood at the end of a week, from its charges with what paid for them. `parts` is what each of the budgets that are there now lent as the loans grew. Before anybody had set a limit, nothing stopped at a share, so nothing was borrowed. */
export function stoodAt<One extends MeasuredPeriod["charges"][number]>({ divided, charges }: Pick<MeasuredPeriod, "divided"> & { readonly charges: readonly One[] }, { parts, drawn }: Pick<Noted, "parts" | "drawn">, division: Division, pool: PoolId, budgetOf: (charge: One) => BudgetId, isLimited: boolean): StoodAll {
  const sums = sumsOf(charges, budgetOf as Parameters<typeof sumsOf>[1]);
  const extra = new Map<BudgetId, number>();
  for (const charge of charges) if (charge.extra !== undefined) extra.set(budgetOf(charge), (extra.get(budgetOf(charge)) ?? 0) + charge.extra);
  const own = inOrder(division).map((budget) => ({ budget, share: sliceOn(division, budget, pool), ...(sums.get(budget) ?? { used: 0, ordinary: 0 }) }));
  const loans: Percents = new Map(isLimited ? own.flatMap((one) => (borrowedOf(one) > 0 ? [[one.budget, borrowedOf(one)]] : [])) : []);
  const lentBy = lentOf(lendersOf(loans, parts));
  const reserve = reserveOn(division, pool);
  return {
    reserve,
    reserveLeft: reserveLeft({ reserve, drawn, used: divided }),
    budgets: own.map(({ budget, share, used, ordinary }) => {
      const lent = lentBy.get(budget) ?? 0;
      return { budget, name: budget === UNASSIGNED ? "Unassigned" : division.budgets.get(budget)!.name, product: productOf(division, budget), share, used, extra: extra.get(budget) ?? 0, borrowed: loans.get(budget) ?? 0, lent, expired: Math.max(0, share - ordinary - lent) };
    }),
  };
}
