import { endOf, intervalAt, MINUTE, type Seconds } from "../pools/types.ts";
import type { PoolId } from "../interface/http-api.generated.ts";
import type { Claim } from "../turns/types.ts";

/** After how long a claim ends whose run has not begun. */
const BEGINS_WITHIN = 10 * MINUTE;

/** Names a claim in what was worked out from it. Its run can become known after that. */
export const claimKey = ({ id, workspace, thread, at }: Pick<Claim, "id" | "workspace" | "thread" | "at">): string => id ?? `${workspace}\n${thread}\n${at}`;

/** The claims that count at a time. `through` is the end of the last interval that is measured. */
export const liveClaims = <One extends Claim>(claims: readonly One[], through: Seconds, now: Seconds): One[] => claims.filter(({ run, at, endedAt }) => (run === null ? now < at + BEGINS_WITHIN : endedAt === null || endOf({ start: intervalAt(endedAt) }) > through));

/** Whether a claim belongs to a pool's current period (never carried across a weekly reset). */
export const isOfPeriod = ({ at }: Pick<Claim, "at">, beganAt: Seconds | null): boolean => beganAt === null || at >= beganAt;

/** Whether a charge in an interval can only be the work of a claim's own run. The run before it in the same thread can have worked in the interval in which the claim was made. */
export const isOfClaim = ({ at }: Pick<Claim, "at">, interval: Seconds): boolean => interval > at;

/** What a claim still sets aside on a pool: without what its run was charged there. */
export const remainsOf = (claim: Claim, pool: PoolId, charged: ReadonlyMap<string, number>): number => Math.max(0, (claim.parts[pool] ?? 0) - (charged.get(claimKey(claim)) ?? 0));
