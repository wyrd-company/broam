import type { PoolNow } from "../decisions/standing.ts";
import type { PoolId } from "../interface/http-api.generated.ts";
import type { HeldReset } from "../store/store.ts";
import { poolReaches } from "./forecast.ts";
import { DAY, type Seconds } from "./types.ts";

/** Why a held reset is worth claiming, and until when. */
export type Due =
  | { readonly because: "runs-out"; readonly claimBy: Seconds; /** The pool that it would refill, and its present period. */ readonly pool: PoolId; readonly beganAt: Seconds }
  | { readonly because: "expires"; readonly claimBy: Seconds };

/**
 * Whether each held reset is due: when a weekly pool of its provider is forecast to be down to its reserve before that
 * resets, or in the last day before the held reset expires. One claim refills the pool, so only the one that expires
 * first is due for that, and not one that is gone by then.
 */
export function dueResets<One extends HeldReset>(resets: readonly One[], pools: Iterable<Pick<PoolNow, "id" | "limit" | "kind" | "beganAt" | "reserve" | "forecast">>, now: Seconds): (One & { readonly due: Due | null })[] {
  const all = [...pools];
  const seen = new Set<string>();
  return resets.toSorted((one, other) => (one.expiresAt ?? Infinity) - (other.expiresAt ?? Infinity)).map((reset) => {
    const { provider, expiresAt } = reset;
    if (expiresAt !== null && expiresAt <= now) return { ...reset, due: null };
    const isFirst = !seen.has(provider);
    seen.add(provider);
    const runsOut = (isFirst ? all : []).flatMap(({ id, limit, kind, beganAt, reserve, forecast }) => {
      if (kind !== "weekly" || limit.provider !== provider || forecast === null || beganAt === null) return [];
      const at = forecast.pool.used >= 100 - reserve ? now : poolReaches(forecast, 100 - reserve);
      return at === null || at > (expiresAt ?? Infinity) ? [] : [{ because: "runs-out", claimBy: Math.floor(at), pool: id, beganAt } as const];
    });
    const [first] = runsOut.sort((one, other) => one.claimBy - other.claimBy);
    return { ...reset, due: first ?? (expiresAt !== null && expiresAt - now <= DAY ? { because: "expires", claimBy: expiresAt } : null) };
  });
}
