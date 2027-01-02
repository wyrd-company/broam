import { removalOf } from "../allowances/overrides.ts";
import { NEARLY } from "../budgets/payments.ts";
import { Stand } from "../decisions/combined.ts";
import { blockersOf, type BlockersFacts } from "../decisions/blockers.ts";
import { drawnOn, type Decision } from "../decisions/decisions.ts";
import type { Standing } from "../decisions/standing.ts";
import { saidOf } from "../events/gates.ts";
import type {
  Amount,
  AskOffer,
  Blocked,
  KnownProvider,
  Need,
  Override,
  OverrideOffer,
  PoolRef,
  ThreadRef,
  ThreadView,
  TurnCheck,
  TurnCheckPayload,
} from "../interface/http-api.generated.ts";
import { attributions, type Attributions } from "../labels/attribution.ts";
import { fullNameOf, kindOf, nameOf, type Corrections } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, INTERVAL, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { DRIVERS } from "../sources/sessions.ts";
import type { KnownThread, Store, StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import { askOfferOf } from "../turns/need.ts";
import { heldRunForView, questionViewOf } from "../turns/question.ts";
import type { HeldThread } from "../turns/turns.ts";
import type { Question } from "../turns/types.ts";
import type { KnownWorkspace } from "./environments.ts";
import type { Front } from "./people.ts";
import { releaseOf } from "./ready.ts";
import { attributionView } from "./threads.ts";
import { reopensAt, time, timeOrNull } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;
const centsOrNull = (usd: number | null): number | null => (usd === null ? null : cents(usd));

export const poolRefOf = (limit: Limit): PoolRef => ({
  id: `${limit.provider}/${limit.window}`,
  provider: limit.provider,
  name: nameOf(limit),
  "full-name": fullNameOf(limit),
});

export function providerForInstance(workspace: KnownWorkspace | undefined, instance: string): KnownProvider | null {
  return workspace?.drivers[instance] ?? workspace?.catalog?.find((one) => one.instance === instance)?.provider ?? DRIVERS[instance]?.provider ?? null;
}

export const isHeldAutomation = (held: HeldThread | undefined): boolean =>
  held !== undefined && held.hold.kind === "after-run" && held.hold.wait?.isAutomation === true;

export const questionOf = (front: Front, workspace: string, thread: string): Question | null =>
  front.questions?.find((one) => one.workspace === workspace && one.thread === thread) ?? null;

export const waitRunOf = (held: HeldThread | undefined): string | null => (held === undefined ? null : held.hold.run);

export function presentWaitRunOf(front: Front, workspace: string, thread: string, held: HeldThread | undefined): string | null {
  const sent = front.sentWaits?.find((one) => one.workspace === workspace && one.thread === thread)?.run ?? null;
  return waitRunOf(held) ?? sent;
}

/** Converts a stored override into the 0.3 `Override` view. */
export function overrideView(
  stored: StoredOverride,
  standing: Standing,
  by: Attributions,
  threadsByKey: ReadonlyMap<string, KnownThread>,
  paidByOverride: ReadonlyMap<string, number>,
  now: Seconds,
  removals: readonly WorkspaceRemoval[] = [],
): Override {
  const thread = threadsByKey.get(`${stored.workspace}\n${stored.thread}`);
  const resolved = by.of(stored.workspace, stored.thread);
  const amountUsd = stored.amount === "no-limit" ? null : (stored.usd ?? null);
  const usedUsd = paidByOverride.get(stored.id) ?? 0;
  const until = stored.expiresAt ?? stored.pools.reduce((min, p) => Math.min(min, p.until), stored.at + 7 * DAY);
  const amount: Amount = stored.amount === "no-limit" ? "no-limit" : amountUsd !== null ? { usd: cents(amountUsd) } : { "capacity-pct": stored.amount };
  const isRemoved = removalOf(stored, removals) !== null;
  const state: Override["state"] =
    stored.withdrawnAt !== null || isRemoved
      ? "withdrawn"
      : until <= now
        ? "expired"
        : amountUsd !== null && usedUsd >= amountUsd - NEARLY
          ? "used"
          : "open";
  return {
    id: stored.id,
    thread: { workspace: stored.workspace, thread: stored.thread },
    title: thread?.title ?? null,
    budget: { id: resolved.budget.id, name: resolved.budget.name },
    by: stored.by.name ?? stored.by.subject,
    at: time(stored.at),
    amount,
    "amount-usd": centsOrNull(amountUsd),
    "used-usd": cents(usedUsd),
    until: time(until),
    "confirms-reservations": stored.confirmsReservations === true,
    state,
  };
}

export function presentOverrides(
  overrides: readonly StoredOverride[],
  standing: Standing,
  by: Attributions,
  threads: readonly KnownThread[],
  paidByOverride: ReadonlyMap<string, number>,
  now: Seconds,
  removals: readonly WorkspaceRemoval[] = [],
): Override[] {
  const byKey = new Map(threads.map((one) => [`${one.workspace}\n${one.id}`, one]));
  const cutoff = now - 7 * DAY;
  return overrides
    .filter((one) => removalOf(one, removals) === null)
    .filter((one) => one.at >= cutoff || (one.expiresAt ?? 0) > now)
    .sort((a, b) => b.number - a.number)
    .map((one) => overrideView(one, standing, by, byKey, paidByOverride, now, removals));
}

const ENOUGH_SMALL = 5;
const WEEKS_BEFORE = 4;

function workPerPercentOf(weekly: readonly Pool[]): number | null {
  let max: number | null = null;
  for (const pool of weekly) {
    const wpp = pool.state?.present?.workPerPercent ?? null;
    if (wpp !== null && wpp > 0) max = max === null ? wpp : Math.max(max, wpp);
  }
  return max;
}

function defaultWeeklyPools(store: Store, standing: Standing, front: Front, workspace: string, thread: string): Pool[] {
  const known = store.thread(workspace, thread);
  const ws = front.workspaces.find(({ id }) => id === workspace);
  const provider = known?.model ? providerForInstance(ws, known.model.instance) : null;
  return standing.measured.pools.filter((p) => kindOf(p.limit) === "weekly" && (provider === null || p.limit.provider === provider));
}

function minutesForEachUsd(standing: Standing, weekly: readonly Pool[], workspace: string, thread: string, now: Seconds): number | null {
  const rates: number[] = [];
  for (const pool of weekly) {
    const wpp = pool.state?.present?.workPerPercent ?? null;
    if (wpp === null || wpp <= 0) continue;
    const intervals = new Set<Seconds>();
    let usd = 0;
    for (const charge of pool.charges) {
      if (charge.interval < now - DAY) continue;
      const who = standing.workOf(charge);
      if (who.workspace !== workspace || who.thread !== thread) continue;
      intervals.add(charge.interval);
      usd += charge.work;
    }
    if (intervals.size > 0 && usd > NEARLY) rates.push((intervals.size * (INTERVAL / 60)) / usd);
  }
  return rates.length === 0 ? null : Math.max(1, Math.round(Math.min(...rates)));
}

function smallThreadsOf(standing: Standing, weekly: readonly Pool[], workspace: string, thread: string): number | null {
  let lowest: number | null = null;
  for (const pool of weekly) {
    const present = pool.state?.present ?? null;
    if (present === null || present.workPerPercent === null) continue;
    const { workPerPercent, start, to } = present;
    const threads = new Map<string, { work: number; latest: Seconds }>();
    const add = (ws: string | null, th: string | null, work: number, latest: Seconds): void => {
      if (ws === null || th === null) return;
      const key = `${ws}\n${th}`;
      const sum = threads.getOrInsertComputed(key, () => ({ work: 0, latest }));
      sum.work += work;
      sum.latest = Math.max(sum.latest, latest);
    };
    for (const past of pool.before().filter(({ end }) => end > start - WEEKS_BEFORE * WEEK && end <= to)) {
      for (const one of past.works) {
        const who = standing.workOf(one);
        add(who.workspace, who.thread, one.work, one.interval);
      }
    }
    for (const charge of pool.charges) {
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

export function needOfThread(
  store: Store,
  standing: Standing,
  front: Front,
  workspace: string,
  thread: string,
  weeklyPools?: readonly Pool[],
): { readonly need: Need | null; readonly isAsking: boolean } {
  const weekly = weeklyPools ?? defaultWeeklyPools(store, standing, front, workspace, thread);
  const qv = questionViewOf({
    press: store.latestNeed(workspace, thread),
    row: questionOf(front, workspace, thread),
    removals: store.removals(),
    weekly,
    workOf: (charge) => standing.workOf(charge),
    extraSamples: (pool) => store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account),
  });
  const isAsking = qv.phase === "asking";
  if (qv.need === null) return { need: null, isAsking };
  if (qv.need.state === "asking") return { need: { state: "asking", since: qv.need.since }, isAsking };
  if (qv.need.state === "none") return { need: { state: "none" }, isAsking: false };
  const wpp = workPerPercentOf(weekly) ?? 1;
  return {
    need: {
      state: "given",
      "low-usd": cents(qv.need.low * wpp),
      "high-usd": cents(qv.need.high * wpp),
      what: qv.need.what,
      how: qv.need.how,
    },
    isAsking: false,
  };
}

export interface CheckContext {
  readonly caller: string;
  readonly store: Store;
  readonly standing: Standing;
  readonly now: Seconds;
  readonly corrections: Corrections;
  readonly front: Front;
}

function buildBlocked(
  context: CheckContext,
  decision: Decision,
  { workspace, thread, need, weekly }: { readonly workspace: string; readonly thread: string; readonly need: Need | null; readonly weekly: readonly Pool[] },
  canAsk: boolean,
): Blocked {
  const { standing, store, now } = context;
  const reasons = decision.reasons.map(saidOf);
  const reopens = reopensAt(decision.reasons, decision.reopens, now);
  const isProviderLimit = decision.reasons.some(({ kind }) => kind === "provider-limit");
  const isOnlyNarrowed = decision.reasons.length > 0 && decision.reasons.every(({ kind }) => kind === "narrowed");

  let override: OverrideOffer | null = null;
  if (!isProviderLimit) {
    const cap = standing.combined.capacity;
    const stand = new Stand(standing.combined, standing.claims);
    const reserveUsd = cap === null ? null : Math.max(0, (standing.combined.reserve / 100) * cap - stand.loans);
    const amounts: Amount[] = [];
    if (need?.state === "given" && need["high-usd"] > 0) amounts.push({ usd: need["high-usd"] });
    if (cap !== null) amounts.push({ "capacity-pct": 1 }, { "capacity-pct": 3 }, { "capacity-pct": 5 });
    const crosses = decision.crosses;
    const crossesBudget = crosses === undefined ? null : store.books.budget(crosses.budget);
    override = {
      amounts,
      "capacity-usd": centsOrNull(cap),
      "reserve-left-usd": centsOrNull(reserveUsd),
      "minutes-for-each-usd": minutesForEachUsd(standing, weekly, workspace, thread, now),
      "crosses-reservation":
        crosses === undefined
          ? null
          : {
              id: crosses.id,
              name: crosses.name,
              budget: { id: crosses.budget, name: crossesBudget?.name ?? crosses.name },
              until: time(crosses.until),
            },
    };
  }

  let ask: AskOffer | null = null;
  if (canAsk && !isProviderLimit && !isOnlyNarrowed && need === null) {
    const rawAsk = askOfferOf({
      weekly,
      workOf: (charge) => standing.workOf(charge),
      workspace,
      thread,
      startedThreads: store.childCount(workspace, thread),
      hasNeed: false,
      extraSamples: (pool) => store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account),
    });
    if (rawAsk !== null) {
      const wpp = workPerPercentOf(weekly) ?? 1;
      ask = {
        "cost-usd": cents(rawAsk.cost * wpp),
        "worth-it": rawAsk["worth-it"],
        "used-usd": cents(rawAsk.used * wpp),
        "started-threads": rawAsk["started-threads"],
      };
    }
  }

  return {
    reasons,
    reopens,
    override,
    ask,
    need,
    "small-threads": smallThreadsOf(standing, weekly, workspace, thread),
  };
}

/** Builds the 0.3 `ThreadView` for the `thread` people action. */
export function threadView(context: CheckContext, ref: ThreadRef): ThreadView | null {
  const { caller, store, standing, now, corrections, front } = context;
  const known = store.thread(ref.workspace, ref.thread);
  if (known === undefined) return null;
  const by = attributions(store);
  const ws = front.workspaces.find(({ id }) => id === ref.workspace);
  const modelChoice = known.model ?? { instance: "", model: "" };
  const provider = providerForInstance(ws, modelChoice.instance);
  const heldWorkspaces = new Set(store.workspaces().filter((w) => w.held).map((w) => w.id));
  const held = front.held.find(({ after }) => after.workspace === ref.workspace && after.thread === ref.thread);
  const facts: BlockersFacts = {
    standing: { ...standing, narrowedHolders: front.narrowedHolders ?? [] },
    now,
    held: standing.isLimited ? heldWorkspaces : new Set(),
    place: (w, id) => store.thread(w, id),
    by,
    corrections,
  };
  const decision = blockersOf(facts, {
    workspace: ref.workspace,
    thread: ref.thread,
    provider,
    model: modelChoice.model || null,
    ...(held === undefined ? {} : { start: { isAutomation: isHeldAutomation(held) } }),
  });

  const drawn = provider === null ? [] : drawnOn(standing, provider, modelChoice.model || null, corrections);
  const measuredByPool = new Map(standing.measured.pools.map((p) => [p.id, p]));
  const weeklyPools = drawn
    .filter(({ kind }) => kind === "weekly")
    .flatMap(({ id }) => {
      const found = measuredByPool.get(id);
      return found === undefined ? [] : [found];
    });
  const { need, isAsking } = needOfThread(store, standing, front, ref.workspace, ref.thread, weeklyPools);
  const isHeldActive = held !== undefined && decision.reasons.length > 0;
  const state: ThreadView["state"] = isAsking && decision.reasons.length > 0
    ? "answering"
    : isHeldActive
      ? "held"
      : decision.reasons.length > 0
        ? "blocked"
        : "free";
  const heldRun =
    state === "held" || state === "answering"
      ? heldRunForView(store.latestNeed(ref.workspace, ref.thread), questionOf(front, ref.workspace, ref.thread), presentWaitRunOf(front, ref.workspace, ref.thread, held), true, store.removals())
      : null;
  const running = front.running.some((r) => r.workspace === ref.workspace && r.thread === ref.thread);

  const sessions = new Set(store.threadSessions().filter((s) => s.workspace === ref.workspace && s.thread === ref.thread).map((s) => s.session));
  let spent7d = 0;
  let spent90d = 0;
  for (const w of store.books.worked(now - 90 * DAY)) {
    if (w.workspace === ref.workspace && w.session !== null && sessions.has(w.session)) {
      spent90d += w.usd;
      if (w.latest >= now - 7 * DAY) spent7d += w.usd;
    }
  }

  const states = drawn.flatMap((p) => {
    const m = measuredByPool.get(p.id)?.state;
    return m == null ? [] : [m];
  });
  const estimated = states.some((s) => s.estimated);
  const readAt = states.length === 0 ? null : states.reduce<Seconds | null>((min, s) => (s.readAt === null ? min : min === null ? s.readAt : Math.min(min, s.readAt)), null);

  const paidByOverride = store.books.paidBy("override");
  const ownOverrides = presentOverrides(
    store.overrides().filter((o) => o.workspace === ref.workspace && o.thread === ref.thread),
    standing,
    by,
    [known],
    paidByOverride,
    now,
    store.removals(),
  );
  const continuedEntry = front.continued?.find((c) => c.workspace === ref.workspace && c.thread === ref.thread) ?? null;
  const release = releaseOf(front.going.releases ?? [], standing, drawn);

  return {
    caller,
    thread: ref,
    model: { "provider-instance": modelChoice.instance, model: modelChoice.model },
    attribution: attributionView(store, by, ref.workspace, ref.thread),
    state,
    "held-run": heldRun,
    running,
    blocked: decision.reasons.length === 0 ? null : buildBlocked(context, decision, { workspace: ref.workspace, thread: ref.thread, need, weekly: weeklyPools }, state === "held"),
    "spent-7d-usd": cents(spent7d),
    "spent-usd": cents(spent90d),
    estimated,
    "read-at": timeOrNull(readAt),
    overrides: ownOverrides,
    continued: continuedEntry === null ? null : { at: time(continuedEntry.at), text: continuedEntry.kind === "override" ? "An override was granted" : release !== null ? "It is ready work" : `${by.of(ref.workspace, ref.thread).budget.name} opened` },
    release,
  };
}

/** Builds the 0.3 `TurnCheck` for the `turn.check` people action. */
export function turnCheckView(context: CheckContext, payload: TurnCheckPayload): TurnCheck {
  const { caller, store, standing, now, corrections, front } = context;
  const { workspace, thread } = payload.thread;
  const ws = front.workspaces.find(({ id }) => id === workspace);
  const provider = providerForInstance(ws, payload["provider-instance"]);
  const heldWorkspaces = new Set(store.workspaces().filter((w) => w.held).map((w) => w.id));
  const by = attributions(store, (w, id) => {
    const known = store.books.factsOf({ workspace: w, thread: id });
    if (w === workspace && id === thread && known.project === null && payload.project !== undefined) {
      return { ...known, project: payload.project };
    }
    return known;
  });
  const facts: BlockersFacts = {
    standing: { ...standing, narrowedHolders: front.narrowedHolders ?? [] },
    now,
    held: standing.isLimited ? heldWorkspaces : new Set(),
    place: (w, id) => store.thread(w, id) ?? (w === workspace && id === thread ? { project: payload.project, parent: null, group: null } : undefined),
    by,
    corrections,
  };
  const decision = blockersOf(facts, { workspace, thread, provider, model: payload.model });
  const drawn = provider === null ? [] : drawnOn(standing, provider, payload.model, corrections);
  const measuredByPool = new Map(standing.measured.pools.map((p) => [p.id, p]));
  const states = drawn.flatMap((p) => {
    const m = measuredByPool.get(p.id)?.state;
    return m == null ? [] : [m];
  });
  const estimated = states.some((s) => s.estimated);
  const readAt = states.length === 0 ? null : states.reduce<Seconds | null>((min, s) => (s.readAt === null ? min : min === null ? s.readAt : Math.min(min, s.readAt)), null);
  const weeklyPools = drawn
    .filter(({ kind }) => kind === "weekly")
    .flatMap(({ id }) => {
      const found = measuredByPool.get(id);
      return found === undefined ? [] : [found];
    });
  const { need } = needOfThread(store, standing, front, workspace, thread, weeklyPools);
  return {
    caller,
    blocked: decision.reasons.length === 0 ? null : buildBlocked(context, decision, { workspace, thread, need, weekly: weeklyPools }, true),
    estimated,
    "read-at": timeOrNull(readAt),
  };
}
