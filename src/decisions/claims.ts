import { endOf, intervalAt, MINUTE, type Seconds } from "../pools/types.ts";
import { budgetFor, type Division } from "../budgets/division.ts";
import type { BudgetId, PoolId } from "../interface/v0-2/http-api.generated.ts";
import type { Claim } from "../turns/types.ts";

/** After how long a claim ends whose run has not begun. */
const BEGINS_WITHIN = 10 * MINUTE;

/** Names a claim in what was worked out from it. Its run can become known after that. */
export const claimKey = ({ id, workspace, thread, at }: Pick<Claim, "id" | "workspace" | "thread" | "at">): string => id ?? `${workspace}\n${thread}\n${at}`;

/** The budget that a claim is of now. */
export const budgetOfClaim = (division: Pick<Division, "budgets" | "types" | "gone">, { budget, "work-type": type }: Pick<Claim, "budget" | "work-type">): BudgetId => budgetFor(division, { owner: budget, "work-type": type ?? null });

/** The claims that count at a time. `through` is the end of the last interval that is measured. */
export const liveClaims = <One extends Claim>(claims: readonly One[], through: Seconds, now: Seconds): One[] => claims.filter(({ run, at, endedAt }) => (run === null ? now < at + BEGINS_WITHIN : endedAt === null || endOf({ start: intervalAt(endedAt) }) > through));

/** Whether a claim belongs to a pool's current period (never carried across a weekly reset). */
export const isOfPeriod = ({ at }: Pick<Claim, "at">, beganAt: Seconds | null): boolean => beganAt === null || at >= beganAt;

/** Whether a charge in an interval can only be the work of a loan claim's own run. The run before it in the same thread can have worked in the interval in which the claim was made. */
export const isOfClaim = ({ at }: Pick<Claim, "at">, interval: Seconds): boolean => interval > at;

/**
 * Fraction of a thread's charge in `interval` that shrinks `claim` (0..1).
 *
 * A start's reservation belongs strictly to its own run: it shrinks by 0 before its run begins, and from the interval in
 * which Broam saw that run begin onward it shrinks by its run's share of active time in that interval, less what other
 * runs of the thread used in the same interval.
 */
export function chargeShareOf(claim: Claim, interval: Seconds): number {
  if (claim.isReservation !== true) return isOfClaim(claim, interval) ? 1 : 0;
  if (claim.run === null || claim.beganAt == null) return 0;
  const start = interval;
  const end = endOf({ start: interval });
  if (interval < intervalAt(claim.beganAt)) return 0;
  if (claim.endedAt !== null && interval > intervalAt(claim.endedAt)) return 0;

  const segments: [Seconds, Seconds][] = [];
  for (const other of claim.otherRuns ?? []) {
    if (other.run === claim.run) continue;
    let s: Seconds;
    let e: Seconds;
    if (other.endedAt !== null && other.endedAt <= claim.beganAt) {
      s = other.beganAt;
      e = other.endedAt;
    } else if (other.beganAt < claim.beganAt) {
      s = other.beganAt;
      e = Math.min(other.endedAt ?? claim.beganAt, claim.beganAt);
    } else {
      s = Math.max(other.beganAt, claim.endedAt ?? other.beganAt);
      e = other.endedAt ?? end;
    }
    if (e < start || s >= end) continue;
    const cs = Math.max(start, s);
    const ce = Math.min(end, e);
    if (ce > cs) segments.push([cs, ce]);
    else if (other.endedAt !== null && other.beganAt === other.endedAt && other.beganAt >= start && other.beganAt < end) {
      segments.push([cs, Math.min(end, cs + 1)]);
    }
  }
  segments.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let otherSecs = 0;
  let mergedEnd = -Infinity;
  for (const [a, b] of segments) {
    if (b <= mergedEnd) continue;
    otherSecs += b - Math.max(a, mergedEnd);
    mergedEnd = b;
  }

  const runEnd = claim.endedAt ?? end;
  const rawOwn = Math.max(0, Math.min(end, runEnd) - Math.max(start, claim.beganAt));
  if (rawOwn > 0) return rawOwn / (rawOwn + otherSecs);
  if (claim.endedAt === claim.beganAt && interval === intervalAt(claim.beganAt)) return 1 / (1 + otherSecs);
  return otherSecs > 0 ? 0 : 1;
}

/** What a claim still sets aside of a budget's share or a loan on a pool: without what its run was charged there. */
export const remainsOf = (claim: Claim, pool: PoolId, charged: ReadonlyMap<string, number>): number => (claim.releases?.[pool] === undefined ? setAsideOf(claim, pool, charged) : 0);
/** The same of whatever is to pay for it, which can be a ready release. */
export const setAsideOf = (claim: Claim, pool: PoolId, charged: ReadonlyMap<string, number>): number => Math.max(0, (claim.parts[pool] ?? 0) - (charged.get(claimKey(claim)) ?? 0));
