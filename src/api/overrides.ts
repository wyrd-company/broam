import { belongsToPeriod, overrideUsedOn, remainingOf, type PaidOf } from "../allowances/overrides.ts";
import { budgetFor } from "../budgets/division.ts";
import { NEARLY } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import { WEEKS_BEFORE } from "../budgets/waiting.ts";
import { budgetName, decide, drawnOn, NOTHING } from "../decisions/decisions.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { Blocked, KnownProvider, Override, OverrideOffer, PoolRef, ThreadView, TurnCheck } from "../interface/http-api.generated.ts";
import { ancestorsFrom, labelNow, type Covers, type Labels } from "../labels/labels.ts";
import { nameOf, type Corrections } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, INTERVAL, poolId, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { DRIVERS } from "../sources/sessions.ts";
import type { KnownThread, Store, StoredOverride } from "../store/store.ts";
import type { Front } from "./people.ts";
import { time, timeOrNull } from "./words.ts";

const ENOUGH_SMALL = 5;
const DEFAULT_AMOUNTS = [1, 3, 5] as const;

const poolRefOf = (limit: Pick<Limit, "provider" | "account" | "window" | "length">): PoolRef => ({
  id: poolId(limit),
  provider: limit.provider,
  name: nameOf(limit),
});

/** Resolves a T3 Code provider instance ID to the provider that Broam measures, or `null` for an unknown one. */
export function providerForInstance(workspace: Front["workspaces"][number] | undefined, instance: string): KnownProvider | null {
  return workspace?.drivers[instance] ?? DRIVERS[instance]?.provider ?? null;
}

/** Caches `paidBack` reads per pool for a single view pass. */
const cachedPaidOf = (paidOf: PaidOf): PaidOf => {
  const seen = new Map<string, ReturnType<PaidOf>>();
  return (pool) => seen.getOrInsertComputed(`${pool.provider}\n${pool.account}\n${pool.window}`, () => paidOf(pool));
};

/** One override as the people interface shows it, with its present state and use on each pool. */
export function overrideView(one: StoredOverride, standing: Standing, labels: Labels, threads: ReadonlyMap<string, KnownThread>, paidOf: PaidOf): Override {
  const presentPools = standing.measured.pools.filter((pool) => pool.state?.present != null);
  const entries = one.pools.map((pool) => {
    const measured = presentPools.find(
      ({ limit, prevEnd, state }) =>
        limit.provider === pool.provider &&
        limit.account === pool.account &&
        limit.window === pool.window &&
        belongsToPeriod(one, limit, { prevEnd, end: null, resetsAt: state!.present!.resetsAt }),
    );
    const isPresent = measured !== undefined;
    const used = overrideUsedOn(one, pool, paidOf);
    const until = isPresent ? measured.state!.present!.resetsAt : pool.until;
    const limit: Limit = measured?.limit ?? { provider: pool.provider, account: pool.account, window: pool.window, length: WEEK };
    return { pool: poolRefOf(limit), used, until, isPresent, hasLeft: isPresent && remainingOf(one.amount, used) > NEARLY };
  });
  const state: Override["state"] = !entries.some(({ isPresent }) => isPresent)
    ? "ended"
    : one.withdrawnAt !== null
      ? "withdrawn"
      : entries.some(({ hasLeft }) => hasLeft)
        ? "open"
        : "used";
  const thread = threads.get(`${one.workspace}\n${one.thread}`);
  const label = labels.present()(one.workspace, one.thread);
  const budgetId = budgetFor(standing.division, label.owner.value);
  return {
    id: one.id,
    thread: { workspace: one.workspace, thread: one.thread },
    title: thread?.title ?? null,
    budget: { id: budgetId, name: budgetName(standing.division, budgetId) },
    by: one.by.name ?? one.by.subject,
    at: time(one.at),
    amount: one.amount,
    state,
    pools: entries.map(({ pool, used, until }) => ({ pool, used: tenth(used), until: time(until) })),
  };
}

/** All overrides of the present periods, newest first, optionally filtered to one thread. */
export function presentOverrides(overrides: readonly StoredOverride[], standing: Standing, labels: Labels, threads: readonly KnownThread[], paidOf: PaidOf, only?: { readonly workspace: string; readonly thread: string }): Override[] {
  const byKey = new Map(threads.map((one) => [`${one.workspace}\n${one.id}`, one]));
  const paid = cachedPaidOf(paidOf);
  return overrides
    .filter((one) => only === undefined || (one.workspace === only.workspace && one.thread === only.thread))
    .toSorted((a, b) => b.at - a.at || b.number - a.number)
    .map((one) => overrideView(one, standing, labels, byKey, paid))
    .filter(({ state }) => state !== "ended");
}

/** How long 1% lasts at a thread's pace of the last day on a set of weekly pools, or `null` when unknown. */
function minutesForEachPercent(standing: Standing, weekly: readonly PoolNow[], measuredByPool: ReadonlyMap<string, Pool>, workspace: string, thread: string, now: Seconds): number | null {
  const rates: number[] = [];
  for (const pool of weekly) {
    const measured = measuredByPool.get(pool.id);
    if (measured?.state?.present == null || measured.state.present.workPerPercent === null) continue;
    const intervals = new Set<Seconds>();
    let percent = 0;
    for (const charge of measured.charges) {
      if (charge.interval < now - DAY) continue;
      const who = standing.workOf(charge);
      if (who.workspace !== workspace || who.thread !== thread) continue;
      intervals.add(charge.interval);
      percent += charge.percent;
    }
    if (intervals.size > 0 && percent > NEARLY) rates.push((intervals.size * (INTERVAL / 60)) / percent);
  }
  return rates.length === 0 ? null : Math.max(1, Math.round(Math.min(...rates)));
}

/** For a thread that has no requests yet, how many of ten finished threads of the last four weeks used less than 1%. */
function smallThreadsOf(standing: Standing, weekly: readonly PoolNow[], measuredByPool: ReadonlyMap<string, Pool>, workspace: string, thread: string): number | null {
  let lowest: number | null = null;
  for (const pool of weekly) {
    const measured = measuredByPool.get(pool.id);
    const present = measured?.state?.present ?? null;
    if (measured === undefined || present === null || present.workPerPercent === null) continue;
    const { workPerPercent, start, to } = present;
    const threads = new Map<string, { work: number; latest: Seconds }>();
    const add = (ws: string | null, th: string | null, work: number, latest: Seconds): void => {
      if (ws === null || th === null) return;
      const key = `${ws}\n${th}`;
      const sum = threads.getOrInsertComputed(key, () => ({ work: 0, latest }));
      sum.work += work;
      sum.latest = Math.max(sum.latest, latest);
    };
    for (const past of measured.before().filter(({ end }) => end > start - WEEKS_BEFORE * WEEK && end <= to)) {
      for (const one of past.works) {
        const who = standing.workOf(one);
        add(who.workspace, who.thread, one.work, one.interval);
      }
    }
    for (const charge of measured.charges) {
      const who = standing.workOf(charge);
      add(who.workspace, who.thread, charge.work, charge.interval);
    }
    if (threads.has(`${workspace}\n${thread}`)) return null;
    const finished = [...threads.values()].filter(({ latest }) => latest < to - DAY);
    if (finished.length < ENOUGH_SMALL) continue;
    const ratio = finished.filter(({ work }) => work / workPerPercent < 1).length / finished.length;
    lowest = lowest === null ? ratio : Math.min(lowest, ratio);
  }
  return lowest === null ? null : Math.round(lowest * 10);
}

/** What `override.grant` can offer for a blocked thread, or `null` when an override cannot help. */
function overrideOfferOf(standing: Standing, weekly: readonly PoolNow[], measuredByPool: ReadonlyMap<string, Pool>, workspace: string, thread: string, now: Seconds): OverrideOffer | null {
  const begun = weekly.filter(({ resetsAt }) => resetsAt !== null);
  if (begun.length === 0) return null;
  return {
    amounts: [...DEFAULT_AMOUNTS],
    "reserve-left": tenth(Math.min(...begun.map(({ reserveLeft }) => reserveLeft ?? 0))),
    "minutes-for-each-percent": minutesForEachPercent(standing, begun, measuredByPool, workspace, thread, now),
    until: time(Math.min(...begun.map(({ resetsAt }) => resetsAt!))),
  };
}

/** What blocks a thread's next turn and the ways on. */
function blockedView(standing: Standing, decision: ReturnType<typeof decide>, weekly: readonly PoolNow[], measuredByPool: ReadonlyMap<string, Pool>, workspace: string, thread: string, now: Seconds): Blocked {
  const isProviderLimit = decision.reasons.some(({ kind }) => kind === "provider-limit");
  return {
    reasons: decision.reasons,
    reopens: decision.reopens!,
    "another-provider": null,
    override: isProviderLimit ? null : overrideOfferOf(standing, weekly, measuredByPool, workspace, thread, now),
    ask: null,
    need: null,
    "small-threads": smallThreadsOf(standing, weekly, measuredByPool, workspace, thread),
  };
}

export interface CheckContext {
  readonly store: Store;
  readonly labels: Labels;
  readonly standing: Standing;
  readonly covers: Covers;
  readonly corrections: Corrections;
  readonly front: Front;
  readonly now: Seconds;
}

/** Says what would block the next turn of a thread or a draft, recording nothing, by the same decision as the hook. */
export function turnCheckView({ store, standing, covers, corrections, front, now }: CheckContext, { thread: { workspace, thread }, project, "provider-instance": instance, model }: { readonly thread: { readonly workspace: string; readonly thread: string }; readonly project: string; readonly "provider-instance": string; readonly model: string }): TurnCheck {
  const workspaceInfo = front.workspaces.find(({ id }) => id === workspace);
  const provider = providerForInstance(workspaceInfo, instance);
  if (provider === null) return { blocked: null, estimated: false, "read-at": null };

  const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
  const drawn = drawnOn(standing, provider, model, corrections).filter(({ kind }) => kind !== "other");
  const estimated = drawn.some(({ id }) => measuredByPool.get(id)?.state?.estimated === true);
  const readAts = drawn.flatMap(({ id }) => {
    const readAt = measuredByPool.get(id)?.state?.readAt ?? null;
    return readAt === null ? [] : [readAt];
  });
  const readAt = readAts.length === 0 ? null : time(Math.min(...readAts));

  const isHeld = workspaceInfo !== undefined && workspaceInfo.held;
  const place = (ws: string, id: string) => store.thread(ws, id) ?? (ws === workspace && id === thread ? { project, parent: null, group: null } : undefined);
  const label = labelNow(workspace, thread, { covers, place, said: (ws, id, part) => store.saidOf(ws, id, part) });
  const ancestors = ancestorsFrom(workspace, thread, place);
  const decision = decide(standing, { owner: label.owner.value, "work-type": label["work-type"].value, provider, model, isHeld, thread: { workspace, thread }, ancestors }, corrections);
  const weekly = drawn.filter(({ kind }) => kind === "weekly");
  return {
    blocked: decision.reasons.length === 0 ? null : blockedView(standing, decision, weekly, measuredByPool, workspace, thread, now),
    estimated,
    "read-at": readAt,
  };
}

/** Reads one known thread: its model, label, what blocks it, what it used and its overrides. `null` when Broam does not know the thread. */
export function threadView({ store, labels, standing, corrections, front, now }: CheckContext, { workspace, thread }: { readonly workspace: string; readonly thread: string }): ThreadView | null {
  const known = store.thread(workspace, thread);
  if (known === undefined || known.model == null) return null;

  const { instance, model } = known.model;
  const workspaceInfo = front.workspaces.find(({ id }) => id === workspace);
  const provider = providerForInstance(workspaceInfo, instance);
  const isHeld = workspaceInfo !== undefined && workspaceInfo.held;
  const label = labels.labelOf(workspace, thread);
  const budgetId = budgetFor(standing.division, label.owner.value);
  const ancestors = ancestorsFrom(workspace, thread, (ws, id) => store.thread(ws, id));
  const decision = provider === null ? NOTHING : decide(standing, { owner: label.owner.value, "work-type": label["work-type"].value, provider, model, isHeld, thread: { workspace, thread }, ancestors }, corrections);
  const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
  const weekly = provider === null ? [] : drawnOn(standing, provider, model, corrections).filter(({ kind }) => kind === "weekly");

  const isThreadHeld = front.held.some(({ after }) => after.workspace === workspace && after.thread === thread);
  const running = front.running.some((one) => one.workspace === workspace && one.thread === thread);
  const state: ThreadView["state"] = decision.reasons.length === 0 ? "free" : isThreadHeld ? "held" : "blocked";
  const workType = label["work-type"].value;

  const used = weekly.map((pool) => {
    const measured = measuredByPool.get(pool.id);
    let threadUsed = 0;
    for (const charge of measured?.state?.present?.charges ?? []) {
      const who = standing.workOf(charge);
      if (who.workspace === workspace && who.thread === thread) threadUsed += charge.percent;
    }
    const slice = pool.slices.get(budgetId)!;
    const capEntry = workType === null ? undefined : pool.types.get(workType);
    return {
      pool: poolRefOf(pool.limit),
      thread: tenth(threadUsed),
      budget: { used: slice.shown.used, share: slice.share },
      cap: capEntry?.cap != null ? { used: tenth(capEntry.used), share: capEntry.cap } : null,
      estimated: measured?.state?.estimated ?? false,
      "read-at": timeOrNull(measured?.state?.readAt ?? null),
    };
  });

  return {
    thread: { workspace, thread },
    model: { "provider-instance": instance, model },
    label,
    budget: { id: budgetId, name: budgetName(standing.division, budgetId) },
    state,
    running,
    blocked: decision.reasons.length === 0 ? null : blockedView(standing, decision, weekly, measuredByPool, workspace, thread, now),
    used,
    overrides: presentOverrides(store.overrides(), standing, labels, store.threads(), (limit) => store.paidBack(limit), { workspace, thread }),
    moved: null,
    continued: null,
    release: null,
  };
}
