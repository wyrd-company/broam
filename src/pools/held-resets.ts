import { isDownToReserve } from "../budgets/payments.ts";
import type { PoolNow } from "../decisions/standing.ts";
import type { PoolId } from "../interface/v0-2/http-api.generated.ts";
import type { HeldReset } from "../store/store.ts";
import { live } from "./expected-resets.ts";
import { resetNameOf } from "./limits.ts";
import { DAY, poolId, type Seconds } from "./types.ts";

type Known = Pick<PoolNow, "id" | "limit" | "kind" | "used" | "beganAt" | "reserveLeft" | "expectedReset">;

/** Why a held reset is worth claiming, and until when. */
export type Due =
  | { readonly because: "runs-out"; readonly claimBy: Seconds; /** The pool that it would refill. */ readonly pool: PoolId; /** When the present week began of the first weekly pool that it refills, whichever is down to its reserve. */ readonly week: Seconds }
  | { readonly because: "expires"; readonly claimBy: Seconds };

/** What a page needs to know of a held reset beside what the provider said. */
export interface Placed {
  /** What a page calls it, such as "Fable reset". */
  readonly name: string;
  /** The pools that it refills, or `null` when nobody knows. */
  readonly pools: readonly PoolId[] | null;
  readonly due: Due | null;
}

/**
 * The held resets that are still there, each with whether it is due. This is the only rule for that: a weekly pool that it
 * refills is down to its reserve, or it expires within a day. One of which nobody knows what it refills is due only
 * before it expires. One claim refills a pool, so one reset is due for each: of those that refill it the one that refills
 * the fewest, because a claim throws away what the others still have, and then the one that expires first.
 */
export function dueResets<One extends HeldReset>(resets: readonly One[], pools: Iterable<Known>, now: Seconds): (One & Placed)[] {
  const all = [...pools];
  const limits = all.map(({ limit }) => limit);
  const present = resets
    .filter(({ expiresAt }) => expiresAt === null || expiresAt > now)
    .sort((one, other) => (one.expiresAt ?? Infinity) - (other.expiresAt ?? Infinity))
    .map((reset) => {
      const { provider, refills } = reset;
      const own = refills === null ? null : refills.map((window) => poolId({ provider, window }));
      const weekly = all.filter(({ id, kind, beganAt }) => kind === "weekly" && beganAt !== null && own?.includes(id)).sort((one, other) => (one.id < other.id ? -1 : 1));
      return { reset, own, weekly, name: resetNameOf(reset, limits) };
    });

  const runsOut = new Map<(typeof present)[number], PoolId>();
  // A provider's whole week comes before the one for a family of models inside it, which a reset of the whole refills too.
  for (const { id } of all.filter((pool) => isDownToReserve(pool) && !live(pool.expectedReset)).sort((one, other) => (one.id < other.id ? -1 : 1))) {
    const refilling = present.filter(({ weekly }) => weekly.some((pool) => pool.id === id));
    if (refilling.length === 0 || refilling.some((one) => runsOut.has(one))) continue;
    runsOut.set(refilling.reduce((best, one) => (one.weekly.length < best.weekly.length ? one : best)), id);
  }
  return present.map((one) => {
    const { reset, own, weekly, name } = one;
    const pool = runsOut.get(one);
    const refilled = all.filter(({ id, kind, limit, beganAt }) => kind === "weekly" && beganAt !== null && limit.provider === reset.provider && (own === null || own.includes(id)));
    const covered = refilled.length > 0 && refilled.every((one) => live(one.expectedReset));
    const expires = !covered && reset.expiresAt !== null && reset.expiresAt - now <= DAY ? ({ because: "expires", claimBy: reset.expiresAt } as const) : null;
    return { ...reset, name, pools: own, due: pool === undefined ? expires : { because: "runs-out", claimBy: now, pool, week: weekly[0]!.beganAt! } };
  });
}
