import { endOf, intervalAt, MINUTE, type Seconds } from "../pools/types.ts";
import type { PoolId, WorkType } from "../interface/http-api.generated.ts";
import type { Claim } from "../turns/types.ts";

/** After how long a claim ends whose run has not begun. */
const BEGINS_WITHIN = 10 * MINUTE;
/** What a run is expected to use of a pool while nothing says it. */
const UNKNOWN = 0.5;

/** Names a claim in what was worked out from it. Its run can become known after that. */
export const claimKey = ({ workspace, thread, at }: Pick<Claim, "workspace" | "thread" | "at">): string => `${workspace}\n${thread}\n${at}`;

/** The claims that count at a time. `through` is the end of the last interval that is measured. */
export const liveClaims = <One extends Claim>(claims: readonly One[], through: Seconds, now: Seconds): One[] => claims.filter(({ run, at, endedAt }) => (run === null ? now < at + BEGINS_WITHIN : endedAt === null || endOf({ start: intervalAt(endedAt) }) > through));

/** What a claim still sets aside on a pool: without what its run was charged there. */
export const remainsOf = (claim: Claim, pool: PoolId, charged: ReadonlyMap<string, number>): number => Math.max(0, (claim.parts[pool] ?? 0) - (charged.get(claimKey(claim)) ?? 0));

/** What a run is expected to use of a pool, by what threads of its work type and model used. */
export const expectedKey = (type: WorkType | null, model: string | null): string => JSON.stringify([type, model]);
export const expectedOf = (expected: ReadonlyMap<string, number>, type: WorkType | null, model: string | null): number => expected.get(expectedKey(type, model)) ?? UNKNOWN;
