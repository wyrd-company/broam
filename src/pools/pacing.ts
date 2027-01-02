import { guardOf, shortOf, whenAllAreOver, type Stands } from "../decisions/decisions.ts";
import type { PoolNow } from "../decisions/standing.ts";
import { saidOf } from "../events/gates.ts";
import type { GateState, HeldReset as HeldResetView, ProviderPacing } from "../interface/http-api.generated.ts";
import type { HeldReset } from "../store/store.ts";
import { holdingsOn } from "../time-reservations/ceiling.ts";
import { tenth } from "../budgets/tenths.ts";
import { elapsed, poolReaches } from "./forecast.ts";
import { dueResets } from "./held-resets.ts";
import { drawsOn, familyNameOf, fullNameOf, insideOf, providerName, windowNameOf, type Corrections } from "./limits.ts";
import type { Pool } from "./pools.ts";
import { HOUR, type Seconds } from "./types.ts";

// How each provider's week goes against time, so that whoever starts work can choose between them. Nothing is decided by it.

/** By how many points use can be ahead of or behind time and still be on its pace. */
const PACE = 10;

const time = (at: Seconds | null): string | null => (at === null ? null : new Date(at * 1000).toISOString().replace(".000Z", "Z"));
const tenthOrNull = (value: number | null): number | null => (value === null ? null : tenth(value));
const cents = (usd: number): number => Math.round(usd * 100) / 100;

/** How to choose a limit, by the first of these that is so. */
function urgencyOf(guard: GateState, windfall: number, delta: number | null): ProviderPacing["urgency"] {
  if (guard === "closed") return "exhausted";
  if (guard === "narrowed") return "scarce";
  if (windfall > 0) return "high-surplus";
  if (delta === null) return null;
  return delta >= PACE ? "ahead" : delta <= -PACE ? "surplus" : "on-pace";
}

export interface Paced {
  readonly standing: Stands;
  readonly measured: readonly Pool[];
  /** The models of the last seven days. */
  readonly models: readonly { readonly provider: string; readonly model: string }[];
  readonly heldResets: readonly HeldReset[];
  readonly corrections: Corrections;
  readonly now: Seconds;
}

/** Every weekly limit as it stands now. */
export function pacingOf({ standing, measured, models, heldResets, corrections, now }: Paced): ProviderPacing[] {
  const { combined, pools } = standing;
  const limits = [...pools.values()].map(({ limit }) => limit);
  const states = new Map(measured.map((pool) => [pool.id, pool.state]));
  const resets = dueResets(heldResets, pools.values(), now);

  const paced = (pool: PoolNow): ProviderPacing => {
    const { id, limit, used, beganAt, resetsAt, planUntil, expectedReset, forecast, promotion, shown } = pool;
    const state = states.get(id) ?? null;
    const inside = insideOf(limit, limits, corrections);
    const short = shortOf(pools.values(), pool);
    const passed = beganAt === null || planUntil === null ? null : 100 * elapsed({ start: beganAt, resetsAt: planUntil }, now);
    const delta = used === null || passed === null ? null : used - passed;
    // What is inside another limit draws on the windfall of that one, and has none of its own.
    const windfall = combined.windfalls.get(id);
    const usd = windfall === undefined ? 0 : windfall.expiring + windfall.refill;
    const guards = [pool, ...(inside === null ? [] : [pools.get(inside.pool)!]), ...short].map((one) => guardOf(standing, one));
    const own = (["closed", "narrowed"] as const).map((of) => guards.filter((one) => one.state === of)).find((found) => found.length > 0) ?? [];
    const guard = own[0]?.state ?? "open";
    const rate = combined.rates.get(id);
    const reaches = forecast === null || (used ?? 0) >= 100 - combined.reserve ? null : poolReaches(forecast, 100 - combined.reserve);
    const provider = models.filter((one) => one.provider === limit.provider);
    return {
      pool: id,
      provider: limit.provider,
      label: [providerName(limit.provider), familyNameOf(limit)?.replace(/ models$/u, "")].filter((one) => one !== undefined).join(" · "),
      "full-name": fullNameOf(limit),
      window: limit.window,
      inside,
      "used-pct": tenthOrNull(used),
      estimated: state?.estimated ?? false,
      "read-at": time(state?.readAt ?? null),
      "began-at": time(beganAt),
      "resets-at": time(resetsAt),
      "expected-reset": expectedReset === null ? null : { ...expectedReset, at: time(expectedReset.at)! },
      "plan-until": time(planUntil),
      "elapsed-pct": tenthOrNull(passed),
      "pace-delta-pct": tenthOrNull(delta),
      "hours-to-reset": planUntil === null ? null : tenth(Math.max(0, planUntil - now) / HOUR),
      "weekly-capacity-usd": rate === undefined ? null : cents(100 * rate),
      "windfall-usd": cents(usd),
      urgency: used === null || beganAt === null ? null : urgencyOf(guard, usd, delta),
      promotion: promotion === null ? null : { factor: promotion.factor, until: time(promotion.until)! },
      "held-resets": resets.filter((one) => one.provider === limit.provider && (one.refills === null || one.refills.includes(limit.window))).map((one): HeldResetView => ({
        provider: { id: one.provider, name: providerName(one.provider) },
        name: one.name,
        refills: one.pools,
        count: one.count,
        "expires-at": time(one.expiresAt),
        "claim-by": time(one.due?.claimBy ?? null),
        because: one.due?.because ?? null,
        pool: one.due?.because === "runs-out" ? one.due.pool : null,
      })),
      "short-limits": short.map((one) => ({ id: one.id, name: windowNameOf(one.limit), "used-pct": tenthOrNull(one.used), "resets-at": time(one.resetsAt), "reserved-pct": tenth(Math.min(100, reservedOn(standing, one, now))) })),
      "reaches-reserve-at": reaches === null ? null : time(Math.max(now, Math.floor(reaches))),
      "outside-pct": shown.outside,
      "before-measuring-pct": shown.before,
      "not-divided-pct": shown.notDivided,
      "has-models": drawsOn(limit, null, limits, corrections) || provider.length === 0 || provider.some(({ model }) => drawsOn(limit, model, limits, corrections)),
      guard,
      reasons: own.flatMap(({ reasons }) => reasons.map(saidOf)),
      reopens: guard === "closed" ? whenAllAreOver(own.map(({ reopens }) => reopens)) : null,
    };
  };
  return [...pools.values()].filter(({ kind }) => kind === "weekly").map(paced);
}

/** What all time reservations together keep of a shorter limit now, in percent of it. */
function reservedOn({ reservations, short }: Stands, { id, limit, used, resetsAt }: PoolNow, now: Seconds): number {
  const found = short.get(id);
  const on = { provider: limit.provider, used: used ?? 0, resetsAt, length: limit.length!, capacityUsd: found?.capacityUsd ?? null };
  const workedBetween = (budget: string, from: Seconds, until: Seconds): boolean => (found?.worked.get(budget) ?? []).some((span) => span.from < until && (span.until ?? Infinity) > from);
  return holdingsOn(reservations, on, { used: found?.used ?? new Map(), workedBetween }, now).reduce((sum, { remainingPct }) => sum + remainingPct, 0);
}
