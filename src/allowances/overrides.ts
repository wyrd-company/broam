import { NEARLY, pay } from "../budgets/payments.ts";
import type { Amount, BudgetId, OverrideId, PoolId } from "../interface/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool, WhoseOf } from "../pools/pools.ts";
import { INTERVAL, poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { OverridePool, PaidBack, StoredOverride, WorkspaceRemoval } from "../store/store.ts";

/** Reads all recorded allowance payments of a pool whose period has not settled yet. */
export type PaidOf = (pool: Pick<Limit, "provider" | "account" | "window">) => readonly Pick<PaidBack, "kind" | "allowance" | "percent">[];

/** What remains of one override on one weekly pool, with when that pool resets. */
export interface ActiveOverridePool {
  readonly limit: Limit;
  readonly left: number;
  readonly until: Seconds;
}

/** An open override as decisions and turns need it, on each weekly pool that it still covers. */
export interface ActiveOverride {
  readonly number: number;
  readonly id: OverrideId;
  readonly changeId: string;
  readonly workspace: string;
  readonly thread: string;
  readonly amount: Amount;
  readonly at: Seconds;
  /** Remaining amount on each weekly pool (`Infinity` for `no-limit`), with when that pool resets. */
  readonly pools: ReadonlyMap<PoolId, ActiveOverridePool>;
}

/** A period of a weekly pool by when the one before it ended and when this one ends or resets. */
export interface PeriodSpan {
  readonly prevEnd: Seconds;
  readonly end: Seconds | null;
  readonly resetsAt: Seconds;
}

/** Whether an override was granted for this pool in this period, and not in an earlier or later one. */
export function belongsToPeriod(override: Pick<StoredOverride, "at" | "pools">, limit: Pick<Limit, "provider" | "account" | "window">, { prevEnd, end, resetsAt }: PeriodSpan): boolean {
  return (
    override.pools.some((one) => one.provider === limit.provider && one.account === limit.account && one.window === limit.window) &&
    override.at >= prevEnd &&
    override.at < (end ?? resetsAt)
  );
}

/**
 * The earliest removal of the override's workspace that happened after the override was granted (by action order number)
 * and still stands (`undoneNumber === null` for live state, or active at interval end `asOf` for interval counting).
 */
export function removalOf(override: Pick<StoredOverride, "workspace" | "number">, removals: readonly WorkspaceRemoval[], asOf?: Seconds): WorkspaceRemoval | null {
  for (const rem of removals) {
    if (rem.workspace !== override.workspace || rem.number <= override.number) continue;
    if (asOf === undefined ? rem.undoneNumber === null : rem.at < asOf && (rem.undoneAt === null || rem.undoneAt >= asOf)) return rem;
  }
  return null;
}

/**
 * Whether an override pays for charges in an interval: it was granted before the interval ended, and neither withdrawn
 * nor ended by a workspace removal before it began (nor in the same second it was granted). Because an interval is
 * counted only once it has ended, this depends only on what was recorded until then, never on when the interval is counted.
 */
export function isOverrideActiveInInterval(
  override: Pick<StoredOverride, "workspace" | "number" | "at" | "withdrawnAt">,
  interval: Seconds,
  removals: readonly WorkspaceRemoval[] = [],
): boolean {
  const to = interval + INTERVAL;
  if (override.at >= to) return false;
  if (override.withdrawnAt !== null && !(interval < override.withdrawnAt && override.withdrawnAt > override.at)) return false;
  const removed = removalOf(override, removals, to);
  if (removed !== null && !(interval < removed.at && removed.at > override.at)) return false;
  return true;
}

/**
 * What an override has used on one weekly pool, read from its payments whatever state the week is in: settled
 * (`settledUsed` was written in the settlement transaction), or open / past reset / waiting to settle (the sum of its
 * `paid` rows on that pool). It never goes down.
 */
export function overrideUsedOn(
  override: Pick<StoredOverride, "id">,
  pool: Pick<OverridePool, "provider" | "account" | "window" | "settledUsed">,
  paidOf: PaidOf,
): number {
  if (pool.settledUsed !== null) return pool.settledUsed;
  return paidOf(pool).reduce((sum, one) => (one.kind === "override" && one.allowance === override.id ? sum + one.percent : sum), 0);
}

/** How much of an override is left on a pool. What it has paid never goes back to it. */
export const remainingOf = (amount: Amount, used: number): number => (amount === "no-limit" ? Infinity : Math.max(0, amount - used));

/**
 * What overrides pay of the charges of one interval on one weekly pool. An override covers its thread and the threads
 * T3 Code recorded as started from it; another override on the same thread adds to the first, and a thread's own comes
 * before its parent's. An override pays up to its amount whether or not the pool's reserve still has room.
 */
export function overridesIn(
  charges: readonly Charge[],
  overrides: readonly StoredOverride[],
  usedBefore: ReadonlyMap<OverrideId, number>,
  whoseOf: WhoseOf,
  ancestorsOf: (workspace: string, thread: string) => readonly string[],
  budgetOf: BudgetOf,
): PaidBack[] {
  if (charges.length === 0 || overrides.length === 0) return [];
  const left = new Map(overrides.map((one) => [one.id, remainingOf(one.amount, usedBefore.get(one.id) ?? 0)]));
  const byThread = Map.groupBy(overrides, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const paid: PaidBack[] = [];
  for (const charge of charges) {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) continue;
    let remaining = ordinaryOf(charge);
    if (remaining <= NEARLY) continue;
    const chain = ancestorsOf(workspace, thread);
    const budget: BudgetId = budgetOf(charge);
    for (const covered of chain) {
      const own = byThread.get(`${workspace}\n${covered}`);
      if (own === undefined) continue;
      for (const one of own) {
        const has = left.get(one.id) ?? 0;
        if (has <= NEARLY || remaining <= NEARLY) continue;
        const part = pay(remaining, { override: has, share: 0, ordinary: 0 }).override;
        if (part <= 0) continue;
        paid.push({ interval: charge.interval, client: charge.client, session: charge.session, model: charge.model, budget, kind: "override", allowance: one.id, percent: part });
        left.set(one.id, has - part);
        remaining -= part;
      }
    }
  }
  return paid;
}

/** The open overrides on the present periods of all weekly pools, for decisions and turns. */
export function activeOverridesOf(overrides: readonly StoredOverride[], pools: readonly Pool[], paidOf: PaidOf, removals: readonly WorkspaceRemoval[] = []): ActiveOverride[] {
  const openPools = pools.filter((pool) => pool.state?.present != null);
  const active: ActiveOverride[] = [];
  for (const one of overrides) {
    if (one.withdrawnAt !== null || removalOf(one, removals) !== null) continue;
    const covered = new Map<PoolId, ActiveOverridePool>();
    for (const pool of openPools) {
      const present = pool.state!.present!;
      const ovPool = one.pools.find((p) => p.provider === pool.limit.provider && p.account === pool.limit.account && p.window === pool.limit.window);
      if (ovPool === undefined || !belongsToPeriod(one, pool.limit, { prevEnd: pool.prevEnd, end: null, resetsAt: present.resetsAt })) continue;
      const left = remainingOf(one.amount, overrideUsedOn(one, ovPool, paidOf));
      if (left > NEARLY) covered.set(poolId(pool.limit), { limit: pool.limit, left, until: present.resetsAt });
    }
    if (covered.size > 0) active.push({ number: one.number, id: one.id, changeId: one.changeId, workspace: one.workspace, thread: one.thread, amount: one.amount, at: one.at, pools: covered });
  }
  return active;
}

/** Drops overrides whose pools have passed their reset time. */
export function activeOverridesAfter(overrides: readonly ActiveOverride[], now: Seconds): ActiveOverride[] {
  if (!overrides.some(({ pools }) => [...pools.values()].some(({ until }) => until <= now))) return [...overrides];
  return overrides.flatMap((one) => {
    const pools = new Map([...one.pools].filter(([, { until }]) => until > now));
    return pools.size === 0 ? [] : [{ ...one, pools }];
  });
}
