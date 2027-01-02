import { NEARLY } from "../budgets/payments.ts";
import type { BudgetId, KnownProvider, PoolId } from "../interface/http-api.generated.ts";
import type { ReadyItemId } from "../interface/v0-2/http-api.generated.ts";
import { ordinaryOf, type BudgetOf } from "../pools/forecast.ts";
import type { Charge } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { INTERVAL, MINUTE, poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { PaidBack } from "../store/store.ts";

/** A thread that a launch began. Those that T3 Code records as started from it belong to its work too. */
export interface Root {
  readonly workspace: string;
  readonly thread: string;
  /** When its run was seen to begin. */
  readonly since: Seconds;
}
/** Whose threads may use a release: all that count in a budget, or those of a workflow's launches. A budget can be named by its path of 0.2. */
export type ReleasedTo = { readonly owner: string } | { readonly roots: readonly Root[] };

/** What ready work was given, in US dollars. */
export interface Release {
  readonly id: string;
  readonly item: ReadyItemId;
  readonly to: ReleasedTo;
  /** The week whose windfall it is a part of, or `null` for a part of combined capacity. */
  readonly limit: Pick<Limit, "provider" | "account" | "window"> | null;
  readonly amount: number;
  readonly at: Seconds;
  /** The providers that the work may use, or `null` for all. */
  readonly providers?: readonly KnownProvider[] | null;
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
export interface OpenRelease extends Pick<Release, "id" | "item" | "to" | "at" | "providers"> {
  readonly pool: PoolId | null;
  readonly left: number;
}

/** Some work, by what says whether it is an item's. The lineage is a thread and those that started it. */
interface Worker {
  readonly owner: BudgetId | null;
  readonly workspace?: string;
  readonly lineage?: readonly string[];
}
export const isReleasedTo = (to: ReleasedTo, { owner, workspace, lineage = [] }: Worker, before: Seconds = Infinity): boolean =>
  "owner" in to ? to.owner === owner : to.roots.some((root) => root.since < before && root.workspace === workspace && lineage.includes(root.thread));

/** Has releases name budgets by their IDs, where a path of 0.2 leads to one. */
export const byBudget = <One extends Pick<Release, "to">>(releases: readonly One[], paths: ReadonlyMap<string, BudgetId>): One[] =>
  releases.map((one) => ("owner" in one.to ? { ...one, to: { owner: paths.get(one.to.owner) ?? one.to.owner } } : one));

/** Whether a release pays for work with a provider. */
export const mayUse = ({ providers }: Pick<Release, "providers">, provider: KnownProvider): boolean => providers?.includes(provider) ?? true;

/**
 * What releases pay of the charges of one interval, the older first. One pays for its work's threads until it is spent,
 * from the interval in which it was made to the one in which it ended, and one of a week's windfall only for what draws on
 * that. `left` has what each can still pay, and gets less by what it pays here.
 */
export function releasesIn(charges: readonly Charge[], interval: Seconds, releases: readonly Release[], left: Map<string, number>, { provider, whoseOf, ancestorsOf, budgetOf, drawsOn }: { readonly provider: KnownProvider; readonly whoseOf: WhoseOf; readonly ancestorsOf: (workspace: string, thread: string) => readonly string[]; readonly budgetOf: BudgetOf; readonly drawsOn: (charge: Charge, pool: PoolId) => boolean }): PaidBack[] {
  const open = releases.filter(({ at, endedAt, limit, ...one }) => at < interval + INTERVAL && (endedAt === null || endedAt > interval) && (limit === null || limit.provider === provider) && mayUse(one, provider));
  if (open.length === 0) return [];
  return charges.flatMap((charge) => {
    const { workspace, thread } = whoseOf(charge);
    if (workspace === null || thread === null) return [];
    const budget = budgetOf(charge);
    const worker = { owner: budget, workspace, lineage: ancestorsOf(workspace, thread) };
    let remaining = ordinaryOf(charge);
    return open.flatMap(({ id, to, limit }): PaidBack[] => {
      const percent = Math.min(remaining, Math.max(0, left.get(id) ?? 0));
      if (percent <= NEARLY || (limit !== null && !drawsOn(charge, poolId(limit))) || !isReleasedTo(to, worker, interval + INTERVAL)) return [];
      left.set(id, left.get(id)! - percent);
      remaining -= percent;
      const { client, session, model } = charge;
      return [{ interval, client, session, model, budget, kind: "release", allowance: id, percent }];
    });
  });
}

/** After how long without a run of its work a release ends. */
export const IDLE = 10 * MINUTE;

/** What a release can be over by, beside what it has paid. */
export interface Around {
  /** The weeks that go on, each with when it began. A release of a week's windfall ends with that week. */
  readonly weeks: ReadonlyMap<PoolId, Seconds>;
  /** The budgets that are active. The work of one that was closed has nothing released for it any more. */
  readonly isActive: (budget: BudgetId) => boolean;
}
/** The releases that are open at a time, by what each has paid in all. One can be over before anybody has written that down, as after a stop. */
export function openReleases(all: readonly Release[], paid: ReadonlyMap<string, number>, now: Seconds, { weeks, isActive }: Around): OpenRelease[] {
  return all.flatMap(({ id, item, to, limit, amount, at, endedAt, idleSince, providers }) => {
    const pool = limit === null ? null : poolId(limit);
    const left = amount - (paid.get(id) ?? 0);
    if (endedAt !== null || ("owner" in to && !isActive(to.owner)) || (idleSince !== null && now >= idleSince + IDLE) || left <= NEARLY || (pool !== null && at < (weeks.get(pool) ?? Infinity))) return [];
    return [{ id, item, to, at, pool, left, ...(providers == null ? {} : { providers }) }];
  });
}
