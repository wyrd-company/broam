import { belongsToPeriod, overrideUsedOn, remainingOf, removalOf, type PaidOf } from "../allowances/overrides.ts";
import { budgetFor } from "../budgets/division.ts";
import { NEARLY } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import { WEEKS_BEFORE } from "../budgets/waiting.ts";
import { blockersOf, otherProviderOf, type BlockersFacts } from "../decisions/blockers.ts";
import { budgetName, drawnOn, typeName, type Decision } from "../decisions/decisions.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { AnotherProvider, AskOffer, Blocked, KnownProvider, Need, Override, OverrideOffer, PoolRef, ThreadView, TurnCheck } from "../interface/http-api.generated.ts";
import type { Covers, Labels } from "../labels/labels.ts";
import { kindOf, nameOf, providerName, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, INTERVAL, poolId, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { DRIVERS } from "../sources/sessions.ts";
import type { KnownThread, Store, StoredMove, StoredNeed, StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import { amountsWithNeed, askOfferOf, needViewOf } from "../turns/need.ts";
import type { AnsweringThread, ContinuedThread, HeldThread } from "../turns/turns.ts";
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
export function overrideView(one: StoredOverride, standing: Standing, labels: Labels, threads: ReadonlyMap<string, KnownThread>, paidOf: PaidOf, removals: readonly WorkspaceRemoval[] = []): Override {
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
  const state: Override["state"] = removalOf(one, removals) !== null || !entries.some(({ isPresent }) => isPresent)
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
export function presentOverrides(overrides: readonly StoredOverride[], standing: Standing, labels: Labels, threads: readonly KnownThread[], paidOf: PaidOf, removals: readonly WorkspaceRemoval[] = [], only?: { readonly workspace: string; readonly thread: string }): Override[] {
  const byKey = new Map(threads.map((one) => [`${one.workspace}\n${one.id}`, one]));
  const paid = cachedPaidOf(paidOf);
  return overrides
    .filter((one) => only === undefined || (one.workspace === only.workspace && one.thread === only.thread))
    .toSorted((a, b) => b.number - a.number)
    .map((one) => overrideView(one, standing, labels, byKey, paid, removals))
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

/** Picks one other provider with at least 1% left (furthest behind its line) and names the model T3 Code would show. */
function anotherProviderView(
  store: Store,
  front: Front,
  facts: BlockersFacts,
  workspace: string,
  thread: string,
  currentProvider: KnownProvider | null,
): AnotherProvider | null {
  const workspaceInfo = front.workspaces.find(({ id }) => id === workspace);
  const available = (workspaceInfo?.catalog ?? []).filter(({ isAvailable }) => isAvailable);
  if (available.length === 0) return null;
  const remembered = store.threadModels(workspace, thread);
  const byProvider = Map.groupBy(available, ({ provider }) => provider);
  const candidates: { readonly provider: KnownProvider; readonly instance: string; readonly providerName: string; readonly model: string; readonly modelName: string }[] = [];
  for (const [provider, instances] of byProvider) {
    if (provider === currentProvider) continue;
    const last = remembered.get(provider);
    if (last !== undefined) {
      const inst = instances.find(({ instance }) => instance === last.instance);
      if (inst !== undefined) {
        const known = inst.models.find(({ slug }) => slug === last.model);
        if (known !== undefined || inst.models.length === 0) {
          candidates.push({ provider, instance: inst.instance, providerName: inst.name, model: last.model, modelName: known?.name ?? last.model });
          continue;
        }
      }
    }
    const inst = instances.find(({ defaultModel }) => defaultModel !== null);
    if (inst?.defaultModel != null) {
      candidates.push({ provider, instance: inst.instance, providerName: inst.name, model: inst.defaultModel.slug, modelName: inst.defaultModel.name });
    }
  }
  const picked = otherProviderOf(facts, { workspace, thread, provider: currentProvider }, candidates, 1);
  if (picked === null) return null;
  return {
    pool: poolRefOf(picked.pool.limit),
    "provider-instance": picked.instance,
    "provider-name": picked.providerName,
    model: picked.model,
    "model-name": picked.modelName,
    left: tenth(picked.left),
  };
}

/** Shows the latest automatic move while the period of the provider it moved from is still open and its workspace was not removed since. */
function movedView(stored: StoredMove | null, standing: Standing, now: Seconds, removals: readonly WorkspaceRemoval[] = []): ThreadView["moved"] {
  if (stored === null || removalOf(stored, removals) !== null) return null;
  const fromMeasured = standing.measured.pools.find(
    ({ limit }) => limit.provider === stored.from.provider && limit.account === stored.from.account && limit.window === stored.from.window,
  );
  if (stored.from.periodStart !== null) {
    if (fromMeasured?.state?.present == null) return null;
    if (
      !belongsToPeriod(
        { at: stored.at, pools: [{ provider: stored.from.provider, account: stored.from.account, window: stored.from.window, periodStart: stored.from.periodStart, until: stored.from.until ?? 0, settledUsed: null }] },
        fromMeasured.limit,
        { prevEnd: fromMeasured.prevEnd, end: null, resetsAt: fromMeasured.state.present.resetsAt },
      )
    ) return null;
  } else if (stored.from.until !== null && now >= stored.from.until) {
    return null;
  }
  const toMeasured = standing.measured.pools.find(
    ({ limit }) => limit.provider === stored.to.provider && limit.account === stored.to.account && limit.window === stored.to.window,
  );
  const fromLimit: Limit = fromMeasured?.limit ?? { provider: stored.from.provider, account: stored.from.account, window: stored.from.window, length: WEEK };
  const toLimit: Limit = toMeasured?.limit ?? { provider: stored.to.provider, account: stored.to.account, window: stored.to.window, length: WEEK };
  return { from: poolRefOf(fromLimit), to: poolRefOf(toLimit), at: time(stored.ranAt ?? stored.at), text: stored.text };
}

const waitRunOf = (held: HeldThread): string => (held.after.state === "passed" ? (held.seen.latest?.id ?? held.after.run) : held.after.run);

/** Highest need-question order number already ended synchronously for a thread across its live wait and TurnStore. */
export const endedNeedFloor = (front: Front, workspace: string, thread: string, heldEntry?: HeldThread, answeringEntry?: AnsweringThread): number =>
  Math.max(heldEntry?.after.endedNeed ?? 0, answeringEntry?.wait.endedNeed ?? 0, front.endedNeeds?.[`${workspace}\n${thread}`] ?? 0);

/**
 * Returns the thread's currently effective `StoredNeed` (hiding rows ended synchronously, removed with their workspace,
 * or undispatched held-thread questions whose `heldRun` no longer matches the present wait). Drafts (`heldRun === null`)
 * stay effective until they run or are retired.
 */
export function activeNeedOf(
  store: Store,
  front: Front,
  workspace: string,
  thread: string,
  heldEntry?: HeldThread,
  answeringEntry?: AnsweringThread,
): StoredNeed | null {
  const raw = store.activeNeedOfThread(workspace, thread);
  if (raw === null || raw.endedAt !== null || removalOf(raw, store.removals()) !== null) return null;
  if (raw.number <= endedNeedFloor(front, workspace, thread, heldEntry, answeringEntry)) return null;
  if (raw.heldRun !== null && raw.askRun === null && raw.answeredAt === null) {
    const matchesHeld = heldEntry !== undefined && waitRunOf(heldEntry) === raw.heldRun;
    const matchesAnswering = answeringEntry !== undefined && answeringEntry.wait.run === raw.heldRun;
    if (!matchesHeld && !matchesAnswering) return null;
  }
  return raw;
}

/**
 * The run ID that a thread currently waits after (`ThreadView["held-run"]`), derived strictly from the present wait
 * (either `heldEntry` or `answeringEntry`) and never from an older obsolete question. Stays steady while the agent
 * answers a question and until the thread has gone on.
 */
export function heldRunOf(
  heldEntry: HeldThread | undefined,
  answeringEntry: AnsweringThread | undefined,
  activeNeed: StoredNeed | null,
  isActive: boolean,
): string | null {
  if (!isActive) return null;
  if (heldEntry !== undefined) {
    if (
      activeNeed !== null &&
      activeNeed.heldRun !== null &&
      heldEntry.after.isAsked === true &&
      (activeNeed.askRun === heldEntry.after.run || activeNeed.askRun === null)
    ) {
      return activeNeed.heldRun;
    }
    return waitRunOf(heldEntry);
  }
  if (answeringEntry !== undefined) {
    if (
      activeNeed !== null &&
      activeNeed.heldRun !== null &&
      (answeringEntry.wait.run === activeNeed.heldRun ||
        (answeringEntry.wait.isAsked === true && (activeNeed.askRun === answeringEntry.wait.run || activeNeed.askRun === null)))
    ) {
      return activeNeed.heldRun;
    }
    return answeringEntry.wait.run;
  }
  return null;
}

/** Renders a thread's active need question on its weekly pools, hiding retired or obsolete rows. */
export function needOfThread(
  store: Store,
  standing: Standing,
  weeklyPools: readonly Pool[],
  workspace: string,
  thread: string,
  stored: StoredNeed | null,
): Need | null {
  return needViewOf({
    stored,
    removals: store.removals(),
    weekly: weeklyPools,
    workOf: (charge) => standing.workOf(charge),
    extraSamples: (pool) => store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account),
  });
}

const itsPool = (limit: Limit, what: string): string => {
  const [name, rest] = nameOf(limit).split(", ");
  return `${name}'s ${what}${rest === undefined ? "" : ` for ${rest}`}`;
};

/** Describes why Broam continued a previously held thread while that run is still in progress. */
function continuedView(
  entry: ContinuedThread | undefined,
  standing: Standing,
  budgetId: string,
  workType: string | null,
  isWorkspaceHeld: boolean,
): ThreadView["continued"] {
  if (entry === undefined) return null;
  if (entry.kind === "override") return { at: time(entry.at), text: "An override was granted" };
  if (!isWorkspaceHeld) return { at: time(entry.at), text: "Environment is measured only" };
  if (!standing.isLimited) return { at: time(entry.at), text: "Limits were cleared" };
  const first = entry.after.reasons[0];
  const poolIdOfReason = first?.pool ?? entry.after.pool;
  const pool = standing.pools.get(poolIdOfReason);
  const poolLabel = pool !== undefined ? nameOf(pool.limit) : providerName(poolIdOfReason.split("/")[0] as KnownProvider);
  const resetAt = entry.after.reopens !== null && !entry.after.reopens.about ? Math.floor(Date.parse(entry.after.reopens.at) / 1000) : null;
  const didReset = (pool?.beganAt != null && entry.after.since < pool.beganAt) || (resetAt !== null && entry.at >= resetAt);
  if (didReset || first?.kind === "provider-limit") {
    if (pool !== undefined) {
      const unit = kindOf(pool.limit) === "weekly" ? "week" : windowNameOf(pool.limit);
      return { at: time(entry.at), text: `${itsPool(pool.limit, unit)} reset` };
    }
    return { at: time(entry.at), text: `${poolLabel}'s week reset` };
  }
  if (first?.kind === "short-limit" && pool !== undefined) return { at: time(entry.at), text: `${itsPool(pool.limit, windowNameOf(pool.limit))} opened` };
  if (first?.kind === "reserve") return { at: time(entry.at), text: pool !== undefined ? `${itsPool(pool.limit, "reserve")} opened` : `${poolLabel}'s reserve opened` };
  if (first?.kind === "type-cap") {
    const label = workType !== null ? typeName(workType) : first.text.split(" has ")[0]!;
    return { at: time(entry.at), text: `${label} opened on ${poolLabel}` };
  }
  return { at: time(entry.at), text: `${budgetName(standing.division, budgetId)} opened on ${poolLabel}` };
}

/** What blocks a thread's next turn and the ways on. */
function blockedView(
  standing: Standing,
  decision: Decision,
  weekly: readonly PoolNow[],
  measuredByPool: ReadonlyMap<string, Pool>,
  workspace: string,
  thread: string,
  now: Seconds,
  another: AnotherProvider | null,
  need: Need | null,
  ask: AskOffer | null,
): Blocked {
  const isProviderLimit = decision.reasons.some(({ kind }) => kind === "provider-limit");
  const baseOverride = isProviderLimit ? null : overrideOfferOf(standing, weekly, measuredByPool, workspace, thread, now);
  const override = baseOverride === null ? null : { ...baseOverride, amounts: amountsWithNeed(baseOverride.amounts, need) };
  return {
    reasons: decision.reasons,
    reopens: decision.reopens!,
    "another-provider": another,
    override,
    ask: override === null ? null : ask,
    need,
    "small-threads": smallThreadsOf(standing, weekly, measuredByPool, workspace, thread),
  };
}

export interface CheckContext {
  readonly caller: string;
  readonly store: Store;
  readonly labels: Labels;
  readonly standing: Standing;
  readonly covers: Covers;
  readonly corrections: Corrections;
  readonly front: Front;
  readonly now: Seconds;
}

/** Says what would block the next turn of a thread or a draft, recording nothing, by the same decision as the hook. */
export function turnCheckView({ caller, store, standing, covers, corrections, front, now }: CheckContext, { thread: { workspace, thread }, project, "provider-instance": instance, model }: { readonly thread: { readonly workspace: string; readonly thread: string }; readonly project: string; readonly "provider-instance": string; readonly model: string }): TurnCheck {
  const workspaceInfo = front.workspaces.find(({ id }) => id === workspace);
  const provider = providerForInstance(workspaceInfo, instance);
  if (provider === null) return { caller, blocked: null, estimated: false, "read-at": null };

  const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
  const drawn = drawnOn(standing, provider, model, corrections).filter(({ kind }) => kind !== "other");
  const estimated = drawn.some(({ id }) => measuredByPool.get(id)?.state?.estimated === true);
  const readAts = drawn.flatMap(({ id }) => {
    const readAt = measuredByPool.get(id)?.state?.readAt ?? null;
    return readAt === null ? [] : [readAt];
  });
  const readAt = readAts.length === 0 ? null : time(Math.min(...readAts));

  const held = new Set(front.workspaces.filter((one) => one.held).map(({ id }) => id));
  const place = (ws: string, id: string) => store.thread(ws, id) ?? (ws === workspace && id === thread ? { project, parent: null, group: null } : undefined);
  const facts: BlockersFacts = { standing, covers, now, held, place, said: (ws, id, part) => store.saidOf(ws, id, part), corrections };
  const decision = blockersOf(facts, { workspace, thread, provider, model });
  const weekly = drawn.filter(({ kind }) => kind === "weekly");
  const weeklyPools = weekly.flatMap(({ id }) => {
    const found = measuredByPool.get(id);
    return found === undefined ? [] : [found];
  });
  const heldEntry = front.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
  const answeringEntry = front.answering?.find((one) => one.workspace === workspace && one.thread === thread);
  const storedNeed = decision.reasons.length === 0 ? null : activeNeedOf(store, front, workspace, thread, heldEntry, answeringEntry);
  const need = decision.reasons.length === 0 ? null : needOfThread(store, standing, weeklyPools, workspace, thread, storedNeed);
  const ask = decision.reasons.length === 0
    ? null
    : askOfferOf({
        weekly: weeklyPools,
        workOf: (charge) => standing.workOf(charge),
        workspace,
        thread,
        startedThreads: store.childCount(workspace, thread),
        hasNeed: need !== null,
        extraSamples: (pool) => store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account),
      });
  const another = decision.reasons.length === 0 ? null : anotherProviderView(store, front, facts, workspace, thread, provider);
  return {
    caller,
    blocked: decision.reasons.length === 0 ? null : blockedView(standing, decision, weekly, measuredByPool, workspace, thread, now, another, need, ask),
    estimated,
    "read-at": readAt,
  };
}

/** Reads one known thread: its model, label, what blocks it, what it used and its overrides. `null` when Broam does not know the thread. */
export function threadView({ caller, store, labels, standing, covers, corrections, front, now }: CheckContext, { workspace, thread }: { readonly workspace: string; readonly thread: string }): ThreadView | null {
  const known = store.thread(workspace, thread);
  if (known === undefined || known.model == null) return null;

  const { instance, model } = known.model;
  const workspaceInfo = front.workspaces.find(({ id }) => id === workspace);
  const provider = providerForInstance(workspaceInfo, instance);
  const held = new Set(front.workspaces.filter((one) => one.held).map(({ id }) => id));
  const label = labels.labelOf(workspace, thread);
  const budgetId = budgetFor(standing.division, label.owner.value);
  const facts: BlockersFacts = { standing, covers, now, held, place: (ws, id) => store.thread(ws, id), said: (ws, id, part) => store.saidOf(ws, id, part), corrections };
  const decision = blockersOf(facts, { workspace, thread, provider, model });
  const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
  const weekly = provider === null ? [] : drawnOn(standing, provider, model, corrections).filter(({ kind }) => kind === "weekly");
  const weeklyPools = weekly.flatMap(({ id }) => {
    const found = measuredByPool.get(id);
    return found === undefined ? [] : [found];
  });

  const heldEntry = front.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
  const answeringEntry = front.answering?.find((one) => one.workspace === workspace && one.thread === thread);
  const continuedEntry = front.continued?.find((one) => one.workspace === workspace && one.thread === thread);
  const isThreadHeld = heldEntry !== undefined;
  const running = front.running.some((one) => one.workspace === workspace && one.thread === thread);
  const activeNeed = activeNeedOf(store, front, workspace, thread, heldEntry, answeringEntry);
  const need = decision.reasons.length === 0 ? null : needOfThread(store, standing, weeklyPools, workspace, thread, activeNeed);
  const state: ThreadView["state"] = decision.reasons.length === 0 ? "free" : need?.state === "asking" ? "answering" : isThreadHeld ? "held" : "blocked";
  const heldRun = state === "held" || state === "answering" ? heldRunOf(heldEntry, answeringEntry, activeNeed, true) : null;
  // Only a held thread can go on with `thread.move` or be asked without a draft `message-id`.
  const another = state === "held" ? anotherProviderView(store, front, facts, workspace, thread, provider) : null;
  const ask = state === "held"
    ? askOfferOf({
        weekly: weeklyPools,
        workOf: (charge) => standing.workOf(charge),
        workspace,
        thread,
        startedThreads: store.childCount(workspace, thread),
        hasNeed: need !== null,
        extraSamples: (pool) => store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account),
      })
    : null;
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
    caller,
    thread: { workspace, thread },
    model: { "provider-instance": instance, model },
    label,
    budget: { id: budgetId, name: budgetName(standing.division, budgetId) },
    state,
    "held-run": heldRun,
    running,
    blocked: decision.reasons.length === 0 ? null : blockedView(standing, decision, weekly, measuredByPool, workspace, thread, now, another, need, ask),
    used,
    overrides: presentOverrides(store.overrides(), standing, labels, store.threads(), (limit) => store.paidBack(limit), store.removals(), { workspace, thread }),
    moved: movedView(store.latestAutoMove(workspace, thread), standing, now, store.removals()),
    continued: continuedView(continuedEntry, standing, budgetId, workType, workspaceInfo?.held ?? true),
    release: null,
  };
}
