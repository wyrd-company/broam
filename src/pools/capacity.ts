import type { PoolId } from "../interface/http-api.generated.ts";
import { kindOf, outerOf } from "./limits.ts";
import { figureOf, type Learned } from "./measure.ts";
import { promotionsOf, type RecordedPromotion } from "./promotions.ts";
import { poolId, type Limit, type Seconds } from "./types.ts";

// What all provider weeks take together, in US dollars at list price for seven days. Everything here comes from what it is given.

/** The weeks that are inside no other, so that what each takes counts once. */
export const independent = (limits: readonly Limit[]): Limit[] => limits.filter((limit) => kindOf(limit) === "weekly" && outerOf(limit, limits) === null);

/**
 * What one percent of a week takes now. A promotion that a person recorded multiplies what was learned before it, until
 * five points that rose while it held say it themselves. What those said is divided again once it is over, until five
 * points after its end do. A promotion that ended before five points rose was never in the figure, so nothing is divided.
 */
export function rateNow(learned: Learned | null, promotions: readonly RecordedPromotion[], now: Seconds): number | null {
  if (learned === null || learned.stretches.length === 0) return null;
  const figure = figureOf(learned);
  const last = learned.latest ?? { since: learned.since, to: learned.since };
  return promotions.filter(({ at }) => at <= now).reduce((rate, { at, until, factor }) => {
    const isLearned = last.since >= at;
    if (now < until) return isLearned ? rate : rate * factor;
    // What was learned after its end shows it already, also where the end itself was counted.
    return isLearned && last.since < until && learned.since < until ? rate / factor : rate;
  }, figure);
}

/** What a week of one provider limit takes. */
export interface Rate {
  readonly limit: Limit;
  /** US dollars behind one percent, or `null` until the first five points of rise. */
  readonly rate: number | null;
}
export interface Capacity {
  /** `null` while no independent week has shown what it takes. */
  readonly total: number | null;
  /** What one percent of each week takes, those inside another included. */
  readonly rates: ReadonlyMap<PoolId, number>;
  /** The independent weeks that are left out of `total`, because nobody knows yet what they take. */
  readonly unlearned: readonly PoolId[];
}

export function capacityOf(pools: readonly { readonly limit: Limit; readonly learned: Learned | null }[], promotions: readonly RecordedPromotion[], now: Seconds): Capacity {
  const weekly = pools.filter(({ limit }) => kindOf(limit) === "weekly");
  const rates = new Map(weekly.flatMap(({ limit, learned }) => {
    const rate = rateNow(learned, promotionsOf(promotions, limit), now);
    return rate === null ? [] : [[poolId(limit), rate] as const];
  }));
  const own = independent(weekly.map(({ limit }) => limit)).map(poolId);
  const learned = own.filter((id) => rates.has(id));
  return { total: learned.length === 0 ? null : learned.reduce((sum, id) => sum + 100 * rates.get(id)!, 0), rates, unlearned: own.filter((id) => !rates.has(id)) };
}
