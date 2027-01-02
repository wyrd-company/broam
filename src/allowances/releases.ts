import { NEARLY } from "../budgets/payments.ts";
import type { BudgetId, Owner, PoolId, ReadyItemId } from "../interface/v0-2/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { INTERVAL, MINUTE, poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { PaidBack } from "../store/store.ts";
import type { PeriodSpan } from "./overrides.ts";

/** A thread that a launch began. Those that T3 Code records as started from it belong to its work too. */
export interface Root {
  readonly workspace: string;
  readonly thread: string;
  /** When its run was seen to begin. */
  readonly since: Seconds;
}
/** Whose threads may use a release: all with an owner's label, or those of a workflow's launches. */
export type ReleasedTo = { readonly owner: Owner } | { readonly roots: readonly Root[] };

/** What ready work was given of what a weekly pool would leave over. */
export interface Release {
  readonly id: string;
  readonly item: ReadyItemId;
  readonly to: ReleasedTo;
  readonly limit: Pick<Limit, "provider" | "account" | "window">;
  readonly amount: number;
  readonly at: Seconds;
  /** `null` while it is open. What is unspent of one that has ended is free again. */
  readonly endedAt: Seconds | null;
  /** Since when none of its threads runs, or `null` while one does. */
  readonly idleSince: Seconds | null;
  /** Whether a run of the work was seen in progress since. */
  readonly hasRun: boolean;
  /** What a workspace asks to begin the work with. */
  readonly launch: string;
}
/** An open release, with what it has not paid yet. */
export interface OpenRelease extends Pick<Release, "id" | "item" | "to" | "at"> {
  readonly pool: PoolId;
  readonly left: number;
}

/** Some work, by what says whether it is an item's. The lineage is a thread and those that started it. */
interface Worker {
  readonly owner: Owner | null;
  readonly workspace?: string;
  readonly lineage?: readonly string[];
}
export const isReleasedTo = (to: ReleasedTo, { owner, workspace, lineage = [] }: Worker, before: Seconds = Infinity): boolean =>
  "owner" in to ? to.owner === owner : to.roots.some((root) => root.since < before && root.workspace === workspace && lineage.includes(root.thread));

const isOn = ({ limit }: Pick<Release, "limit">, { provider, account, window }: Release["limit"]): boolean => limit.provider === provider && limit.account === account && limit.window === window;

/** The releases on a pool that were made in one of its periods and by a time. */
export const releasesOf = (all: readonly Release[], limit: Release["limit"], { prevEnd, end, resetsAt }: PeriodSpan, by: Seconds): Release[] => all.filter((one) => isOn(one, limit) && one.at < by && one.at >= prevEnd && one.at < (end ?? resetsAt));

/** What releases pay of the charges of one interval, the older first. One pays for its work's threads until it is spent, from the interval in which it was made to the one in which it ended. */
export function releasesIn(charges: readonly Charge[], interval: Seconds, releases: readonly Release[], usedBefore: ReadonlyMap<string, number>, { whoseOf, ancestorsOf, ownerOf, budgetOf }: { readonly whoseOf: WhoseOf; readonly ancestorsOf: (workspace: string, thread: string) => readonly string[]; readonly ownerOf: (charge: Charge) => Owner | null; readonly budgetOf: BudgetOf }): PaidBack[] {
  const open = releases.filter(({ endedAt }) => endedAt === null || endedAt > interval).map(({ id, to, amount }) => ({ id, to, left: amount - (usedBefore.get(id) ?? 0) }));
  if (open.length === 0) return [];
  return charges.flatMap((charge) => {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) return [];
    const worker = { owner: ownerOf(charge), workspace, lineage: ancestorsOf(workspace, thread) };
    let remaining = ordinaryOf(charge);
    return open.flatMap((one): PaidBack[] => {
      const percent = Math.min(remaining, Math.max(0, one.left));
      if (percent <= NEARLY || !isReleasedTo(one.to, worker, interval + INTERVAL)) return [];
      one.left -= percent;
      remaining -= percent;
      const { client, session, model } = charge;
      return [{ interval, client, session, model, budget: budgetOf(charge) as BudgetId, kind: "release", allowance: one.id, percent }];
    });
  });
}

/** After how long without a run of its work a release ends. */
export const IDLE = 10 * MINUTE;

/** The releases that are open at a time, on the present periods of some pools, and not for an epic that is finished. One can be over before anybody has written that down, as after a stop. */
export function openReleases(all: readonly Release[], pools: ReadonlyMap<PoolId, { readonly limit: Release["limit"]; readonly beganAt: Seconds | null; readonly resetsAt: Seconds | null }>, used: ReadonlyMap<string, number>, now: Seconds, finished: ReadonlySet<Owner>): OpenRelease[] {
  return all.flatMap(({ id, item, to, limit, amount, at, endedAt, idleSince }) => {
    const pool = pools.get(poolId(limit));
    const left = amount - (used.get(id) ?? 0);
    if (endedAt !== null || ("owner" in to && finished.has(to.owner)) || (idleSince !== null && now >= idleSince + IDLE) || left <= NEARLY || pool === undefined || !isOn({ limit }, pool.limit) || pool.resetsAt === null || at < (pool.beganAt ?? Infinity)) return [];
    return [{ id, item, to, at, pool: poolId(limit), left }];
  });
}
