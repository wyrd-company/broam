import { NEARLY, pay } from "../budgets/payments.ts";
import type { Amount, BudgetId, OverrideId } from "../interface/v0-2/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import type { OverridePool, PaidBack, StoredOverride, WorkspaceRemoval } from "../store/store.ts";

// What a person grants one thread past its budget, in US dollars of combined capacity and until a time.

/** For how long an override holds. One without a limit ends sooner. */
export const expiryOf = (amount: Amount, at: Seconds): Seconds => at + (amount === "no-limit" ? DAY : WEEK);

/** Reads what allowances paid on one limit, in percent of it. */
export type PaidOf = (pool: Pick<Limit, "provider" | "account" | "window">) => readonly Pick<PaidBack, "kind" | "allowance" | "percent">[];

/** An open override as decisions and turns need it. */
export interface ActiveOverride {
  readonly number: number;
  readonly id: OverrideId;
  readonly changeId: string;
  readonly workspace: string;
  readonly thread: string;
  readonly amount: Amount;
  readonly at: Seconds;
  /** What it may pay in all, in US dollars, and what is left of that: `Infinity` for `no-limit`, and while nobody knows what its amount comes to. */
  readonly granted: number;
  readonly left: number;
  readonly until: Seconds;
  /** Whether the person confirmed that it may use what a time reservation keeps for another budget. */
  readonly confirmsReservations?: boolean;
}

/**
 * The earliest removal of a record's workspace that happened after the record (by action order number)
 * and still stands (`undoneNumber === null` for live state, or active at interval end `asOf` for interval counting).
 */
export function removalOf(record: { readonly workspace: string; readonly number: number }, removals: readonly WorkspaceRemoval[], asOf?: Seconds): WorkspaceRemoval | null {
  for (const rem of removals) {
    if (rem.workspace !== record.workspace || rem.number <= record.number) continue;
    if (asOf === undefined ? rem.undoneNumber === null : rem.at < asOf && (rem.undoneAt === null || rem.undoneAt >= asOf)) return rem;
  }
  return null;
}

/**
 * Whether an override pays for charges in an interval: it was granted before the interval ended, and had not expired, been
 * withdrawn or ended by a workspace removal before it began (nor in the same second it was granted). Because an interval
 * is counted only once it has ended, this depends only on what was recorded until then, never on when it is counted.
 */
export function isOverrideActiveInInterval(
  override: Pick<StoredOverride, "workspace" | "number" | "at" | "withdrawnAt" | "expiresAt">,
  interval: Seconds,
  removals: readonly WorkspaceRemoval[] = [],
): boolean {
  const to = interval + INTERVAL;
  if (override.at >= to || override.expiresAt === null || override.expiresAt <= interval) return false;
  if (override.withdrawnAt !== null && !(interval < override.withdrawnAt && override.withdrawnAt > override.at)) return false;
  const removed = removalOf(override, removals, to);
  if (removed !== null && !(interval < removed.at && removed.at > override.at)) return false;
  return true;
}

/** What an override may pay in all. An amount that was granted before anybody knew what capacity there is comes to that part of it once somebody does. */
export const grantedUsd = ({ amount, usd }: Pick<StoredOverride, "amount" | "usd">, capacity: number | null): number =>
  usd ?? (amount === "no-limit" || capacity === null ? Infinity : (amount / 100) * capacity);

/**
 * What overrides pay of the charges of one interval, in the unit of the charges. An override covers its thread and the
 * threads T3 Code recorded as started from it; another override on the same thread adds to the first, and a thread's own
 * comes before its parent's. `left` has what each can still pay, and gets less by what it pays here.
 */
export function overridesIn(
  charges: readonly Charge[],
  overrides: readonly Pick<StoredOverride, "id" | "workspace" | "thread">[],
  left: Map<OverrideId, number>,
  whoseOf: WhoseOf,
  ancestorsOf: (workspace: string, thread: string) => readonly string[],
  budgetOf: BudgetOf,
): PaidBack[] {
  if (charges.length === 0 || overrides.length === 0) return [];
  const byThread = Map.groupBy(overrides, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const paid: PaidBack[] = [];
  for (const charge of charges) {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) continue;
    let remaining = ordinaryOf(charge);
    const budget: BudgetId = budgetOf(charge);
    for (const covered of ancestorsOf(workspace, thread)) {
      for (const one of byThread.get(`${workspace}\n${covered}`) ?? []) {
        const has = left.get(one.id) ?? 0;
        if (has <= NEARLY || remaining <= NEARLY) continue;
        const part = pay(remaining, { override: has, share: 0, ordinary: 0 }).override;
        paid.push({ interval: charge.interval, client: charge.client, session: charge.session, model: charge.model, budget, kind: "override", allowance: one.id, percent: part });
        left.set(one.id, has - part);
        remaining -= part;
      }
    }
  }
  return paid;
}

/** The open overrides at a time, by what each has paid in all. */
export function activeOverridesOf(overrides: readonly StoredOverride[], paid: ReadonlyMap<OverrideId, number>, capacity: number | null, now: Seconds, removals: readonly WorkspaceRemoval[] = []): ActiveOverride[] {
  return overrides.flatMap((one) => {
    if (one.withdrawnAt !== null || one.expiresAt === null || one.expiresAt <= now || removalOf(one, removals) !== null) return [];
    const granted = grantedUsd(one, capacity);
    const left = Math.max(0, granted - (paid.get(one.id) ?? 0));
    if (left <= NEARLY) return [];
    return [{ number: one.number, id: one.id, changeId: one.changeId, workspace: one.workspace, thread: one.thread, amount: one.amount, at: one.at, granted, left, until: one.expiresAt, confirmsReservations: one.confirmsReservations }];
  });
}

/** What an override has paid on one limit, in percent of it, also once the week in which it did is settled. */
export function overrideUsedOn(override: Pick<StoredOverride, "id">, pool: Pick<OverridePool, "provider" | "account" | "window" | "settledUsed">, paidOf: PaidOf): number {
  if (pool.settledUsed !== null) return pool.settledUsed;
  return paidOf(pool).reduce((sum, one) => (one.kind === "override" && one.allowance === override.id ? sum + one.percent : sum), 0);
}
