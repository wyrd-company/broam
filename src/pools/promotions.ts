import type { PoolId } from "../interface/v0-2/http-api.generated.ts";
import type { Since } from "../store/store.ts";
import { poolId, type Limit, type Promotion, type Seconds } from "./types.ts";

/** A promotion of the account that was measured when a person recorded it. Another account's limit of the same name is another pool. */
export interface PromotionOf extends Promotion {
  readonly account: string;
}
export type RecordedPromotion = PromotionOf & Since & { readonly of: PoolId };

/** The promotions of a pool that were known by a time: the one it had then, and those that it still had when they ended. One that is put back after its end was not there when it ended. */
export const promotionsOf = (all: readonly RecordedPromotion[], limit: Limit, by: Seconds = Infinity): readonly RecordedPromotion[] =>
  all.filter(({ of, account, at, goneAt, until }) => of === poolId(limit) && account === limit.account && at < Math.min(by, until) && (goneAt === null || goneAt >= by || goneAt >= until));

/** The promotion that a pool has now. */
export const promotionNow = (all: readonly RecordedPromotion[], limit: Limit, now: Seconds): RecordedPromotion | null => promotionsOf(all, limit).find(({ goneAt, until }) => goneAt === null && until > now) ?? null;
