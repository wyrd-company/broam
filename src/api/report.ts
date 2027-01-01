import { tenth } from "../budgets/tenths.ts";
import type { UsedByPool, WorkType } from "../interface/http-api.generated.ts";
import { kindOf } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import type { Store } from "../store/store.ts";

/** What each work type used in the last finished week of each weekly pool. */
export function lastWeekByType(store: Pick<Store, "lastPeriods" | "chargedIn">, pools: readonly Pick<Pool, "id" | "limit">[]): ReadonlyMap<WorkType, UsedByPool> {
  const found = new Map<WorkType, { readonly pool: string; readonly used: number }[]>();
  for (const { id: pool, limit } of pools.filter((one) => kindOf(one.limit) === "weekly")) {
    for (const last of store.lastPeriods(limit, 1)) {
      for (const { name: type, percent } of store.chargedIn(last, "work-type")) {
        if (type !== null && tenth(percent) > 0) found.getOrInsertComputed(type, () => []).push({ pool, used: tenth(percent) });
      }
    }
  }
  return found;
}
