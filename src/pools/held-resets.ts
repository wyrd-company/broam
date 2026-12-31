import { isDownToReserve, usableOf } from "../budgets/payments.ts";
import type { PoolNow } from "../decisions/standing.ts";
import type { PoolId } from "../interface/http-api.generated.ts";
import type { HeldReset } from "../store/store.ts";
import { poolReaches } from "./forecast.ts";
import { DAY, type Seconds } from "./types.ts";

type Known = Pick<PoolNow, "id" | "limit" | "kind" | "used" | "beganAt" | "reserveLeft" | "forecast">;

/** When a weekly pool is down to what is left of its reserve, which is now when it is already, or `null` when that is not before its reset. */
export function runsOutAt(pool: Pick<Known, "used" | "reserveLeft" | "forecast">, now: Seconds): Seconds | null {
  if (isDownToReserve(pool)) return now;
  if (pool.forecast === null || pool.reserveLeft === null) return null;
  const at = poolReaches(pool.forecast, usableOf(pool.reserveLeft));
  return at === null ? null : Math.max(now, Math.floor(at));
}

/** Why a held reset is worth claiming, and until when. */
export type Due =
  | { readonly because: "runs-out"; readonly claimBy: Seconds; /** The pool that it would refill. */ readonly pool: PoolId; /** The provider's present week, by when it began, whichever pool that is. */ readonly week: Seconds }
  | { readonly because: "expires"; readonly claimBy: Seconds };

/**
 * The held resets that are still there, each with whether it is due: when a weekly pool of its provider is forecast to be
 * down to its reserve before that resets, or in the last day before the held reset expires. One claim refills the pool,
 * so only the one that expires first is due for that, and not one that is gone by then.
 */
export function dueResets<One extends HeldReset>(resets: readonly One[], pools: Iterable<Known>, now: Seconds): (One & { readonly due: Due | null })[] {
  const weekly = [...pools].filter(({ kind, beganAt }) => kind === "weekly" && beganAt !== null).sort((one, other) => (one.id < other.id ? -1 : 1));
  const seen = new Set<string>();
  return resets.filter(({ expiresAt }) => expiresAt === null || expiresAt > now).sort((one, other) => (one.expiresAt ?? Infinity) - (other.expiresAt ?? Infinity)).map((reset) => {
    const { provider, expiresAt } = reset;
    const own = seen.has(provider) ? [] : weekly.filter(({ limit }) => limit.provider === provider);
    seen.add(provider);
    const [first] = own.flatMap((pool) => {
      const at = runsOutAt(pool, now);
      return at === null || at > (expiresAt ?? Infinity) ? [] : [{ because: "runs-out", claimBy: at, pool: pool.id, week: own[0]!.beganAt! } as const];
    }).sort((one, other) => one.claimBy - other.claimBy);
    return { ...reset, due: first ?? (expiresAt !== null && expiresAt - now <= DAY ? { because: "expires", claimBy: expiresAt } : null) };
  });
}
