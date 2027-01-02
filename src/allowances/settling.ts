import { withPaid } from "../budgets/counting.ts";
import { NEARLY } from "../budgets/payments.ts";
import type { BudgetId, KnownProvider, PoolId } from "../interface/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { PaidBack, StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import { needsIn } from "../turns/need.ts";
import type { StoredRunSpan } from "../turns/types.ts";
import { isOverrideActiveInInterval, overridesIn } from "./overrides.ts";
import { releasesIn, type Release } from "./releases.ts";

// What pays for a charge before its budget does, settled once for each interval. All amounts are in US dollars.

/** What is left of everything that can pay. Each gets less as it does, over all providers of an interval and all intervals of a pass. */
export interface Purses {
  readonly overrides: Map<string, number>;
  readonly releases: Map<string, number>;
  /** What can be used of each week as it was at the beginning of the interval. */
  readonly windfalls: Map<PoolId, { expiring: number; refill: number }>;
  /** What each budget may have back from the reserve of a week that is down to it. */
  readonly returning: Map<BudgetId, number>;
}

export interface Payers {
  readonly provider: KnownProvider;
  readonly interval: Seconds;
  readonly whoseOf: WhoseOf;
  readonly budgetOf: BudgetOf;
  readonly ancestorsOf: (workspace: string, thread: string) => readonly string[];
  readonly runs: readonly StoredRunSpan[];
  readonly removals: readonly WorkspaceRemoval[];
  readonly overrides: readonly StoredOverride[];
  readonly releases: readonly Release[];
  /** The week that a charge counts on and that is inside no other, or `null` when it draws on none. */
  readonly weekOf: (charge: Charge) => PoolId | null;
  /** Whether a week was down to its reserve when the interval began. */
  readonly isDown: (pool: PoolId) => boolean;
  readonly purses: Purses;
}

/**
 * What allowances pay of the charges of one provider in one interval, in this order, each what the ones before it left:
 *
 * 1. The question that a thread answers, and then an override.
 * 2. The windfall of the week that it draws on, what is about to expire first.
 * 3. A ready release for its work.
 * 4. What its budget may have back from the reserve, once the week is down to that.
 *
 * What is left is ordinary use of the budget: its share's, and then a loan. What is paid here never is, also not later.
 */
export function settled(charges: readonly Charge[], { provider, interval, whoseOf, budgetOf, ancestorsOf, runs, removals, overrides, releases, weekOf, isDown, purses }: Payers): PaidBack[] {
  if (charges.length === 0) return [];
  const paid: PaidBack[] = [];
  const left = (): readonly Charge[] => withPaid(charges, paid);

  paid.push(...needsIn(charges, provider, interval, whoseOf, budgetOf, removals, runs));
  paid.push(...overridesIn(left(), overrides.filter((one) => isOverrideActiveInInterval(one, interval, removals)), purses.overrides, whoseOf, ancestorsOf, budgetOf));

  for (const [pool, own] of Map.groupBy(left(), weekOf)) {
    const purse = pool === null ? undefined : purses.windfalls.get(pool);
    if (purse === undefined) continue;
    let open = own;
    for (const kind of ["expiring", "refill"] as const) {
      const all = open.reduce((sum, charge) => sum + ordinaryOf(charge), 0);
      if (all <= NEARLY || purse[kind] <= NEARLY) continue;
      const part = Math.min(1, purse[kind] / all);
      const now = open.flatMap((charge) => paidOf(charge, budgetOf(charge), "windfall", kind, ordinaryOf(charge) * part));
      purse[kind] -= all * part;
      paid.push(...now);
      open = open.map((charge) => ({ ...charge, paid: (charge.paid ?? 0) + ordinaryOf(charge) * part }));
    }
  }

  paid.push(...releasesIn(left(), interval, releases, purses.releases, { provider, whoseOf, ancestorsOf, budgetOf, drawsOn: (charge, pool) => weekOf(charge) === pool }));

  for (const charge of left()) {
    const pool = weekOf(charge);
    const [budget, ordinary] = [budgetOf(charge), ordinaryOf(charge)];
    const has = purses.returning.get(budget) ?? 0;
    if (pool === null || ordinary <= NEARLY || has <= NEARLY || !isDown(pool)) continue;
    const part = Math.min(has, ordinary);
    purses.returning.set(budget, has - part);
    paid.push(...paidOf(charge, budget, "returning", null, part));
  }
  return paid;
}

const paidOf = ({ interval, client, session, model }: Charge, budget: BudgetId, kind: PaidBack["kind"], allowance: string | null, percent: number): PaidBack[] =>
  percent > NEARLY ? [{ interval, client, session, model, budget, kind, allowance, percent }] : [];
