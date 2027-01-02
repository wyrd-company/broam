import { lastShare, living, reserveOf } from "../budgets/catalog.ts";
import { progressOf } from "../budgets/progress.ts";
import { tenth } from "../budgets/tenths.ts";
import { Stand } from "../decisions/combined.ts";
import { budgetGate, guardOf, partGate, type Stands } from "../decisions/decisions.ts";
import type { Standing } from "../decisions/standing.ts";
import { saidOf } from "../events/gates.ts";
import type {
  Attribution,
  Blocker,
  Budget,
  BudgetGate,
  BudgetId,
  BudgetList,
  Capacity,
  EpicProgress,
  EpicStanding,
  GateList,
  PendingChangeSet,
  ProviderGuard,
  Reopening,
  ScheduledShare,
  SubSlice,
  ThreadId,
  TimeReservation,
  UnreadProviders,
  WorkTypeEntry,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import { providerName, type Corrections } from "../pools/limits.ts";
import { pacingOf } from "../pools/pacing.ts";
import { DAY, HOUR, type Seconds } from "../pools/types.ts";
import type { Books, StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { holdingsOn } from "../time-reservations/ceiling.ts";
import { windowsBetween } from "../time-reservations/schedule.ts";
import { time, timeOrNull } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;
const centsOrNull = (usd: number | null): number | null => (usd === null ? null : cents(usd));

export function gateList(standing: Stands, now: Seconds): GateList {
  const { combined, pools } = standing;
  const mapReopens = (r: Reopening | null): Reopening | null =>
    r === null ? null : { at: r.at, about: r.about, ...(r.expected === undefined ? {} : { expected: r.expected }) };
  const budgets: BudgetGate[] = [
    ...[...combined.budgets.keys()].map((budget): BudgetGate => {
      const g = budgetGate(standing, budget);
      return { kind: "budget", budget, parent: null, state: g.state, reasons: g.reasons.map(saidOf), reopens: mapReopens(g.reopens) };
    }),
    ...[...combined.parts.values()].map(({ id, parent }): BudgetGate => {
      const g = partGate(standing, id);
      return { kind: "budget", budget: id, parent, state: g.state, reasons: g.reasons.map(saidOf), reopens: mapReopens(g.reopens) };
    }),
  ];
  const providers: ProviderGuard[] = [...pools.values()]
    .filter(({ kind }) => kind !== "other")
    .map((pool): ProviderGuard => {
      const g = guardOf(standing, pool);
      return { kind: "provider", pool: pool.id, state: g.state, reasons: g.reasons.map(saidOf), reopens: mapReopens(g.reopens) };
    });
  return { at: time(now), budgets, providers };
}

export function capacityView(standing: Stands): Capacity {
  const { combined, claims } = standing;
  const stand = new Stand(combined, claims);
  const reserved = [...combined.budgets.keys()].reduce((sum, id) => sum + stand.liveOf(id), 0);
  return {
    "total-usd": centsOrNull(combined.capacity),
    "reserve-pct": tenth(combined.reserve),
    "unlearned-pools": [...combined.unlearned],
    "spent-7d-usd": cents(combined.used),
    "reserved-usd": cents(reserved),
    "lendable-usd": combined.capacity === null ? null : cents(stand.lendable),
    "loans-usd": cents(stand.loans),
    estimated: combined.isEstimated,
  };
}

export function epicProgressView(
  budget: StoredBudget,
  { spent, spent7d, capacity, now }: { readonly spent: number; readonly spent7d: number; readonly capacity: number | null; readonly now: Seconds },
): EpicProgress {
  const progress = progressOf(
    {
      isActive: budget.status === "active",
      createdAt: budget.createdAt,
      firstUse: null,
      estimate: budget.estimateUsd,
      spent,
      spent7d,
      tasksTotal: budget.tasksTotal,
      tasksDone: budget.tasksDone,
      share: budget.share,
      capacity,
    },
    now,
  );
  return {
    outcomes: budget.outcomes ?? "",
    "github-url": budget.githubUrl,
    "estimate-usd": budget.estimateUsd === null ? null : cents(budget.estimateUsd),
    "spent-usd": cents(spent),
    "tasks-total": budget.tasksTotal,
    "tasks-done": budget.tasksDone ?? 0,
    "projected-usd": centsOrNull(progress.projected),
    "remaining-usd": centsOrNull(progress.remaining),
    "eta-days": progress.etaDays,
    "eta-note": progress.etaNote,
    "bet-status": progress.betStatus,
    "auto-close-grant": budget.autoCloseGrant,
    "close-authority-from": timeOrNull(budget.closeAuthorityFrom),
  };
}

export function epicStanding(store: Pick<Store, "books" | "lifetimeSpend">, standing: Stands, budgetId: BudgetId, now: Seconds): EpicStanding | null {
  const budget = living(budgetId, (id) => store.books.budget(id));
  if (budget === null || budget.kind !== "epic") return null;
  const lifetime = store.lifetimeSpend().get(budget.id) ?? 0;
  const stood = standing.combined.budgets.get(budget.id);
  const spent7d = stood?.real ?? 0;
  return {
    budget: { id: budget.id, name: budget.name },
    epic: epicProgressView(budget, { spent: lifetime + spent7d, spent7d, capacity: standing.combined.capacity, now }),
  };
}

export function workTypeViews(books: Books): WorkTypeEntry[] {
  const activeBudgets = books.budgets().filter((b) => b.parent === null && b.status === "active");
  const byType = new Map<string, { id: BudgetId; name: string }>();
  for (const b of activeBudgets) {
    for (const wt of b.rules["work-types"]) byType.set(wt, { id: b.id, name: b.name });
  }
  return books.workTypes().map((wt) => ({
    name: wt.name,
    description: wt.description,
    budget: byType.get(wt.name) ?? null,
    "review-needed": wt.reviewNeeded,
  }));
}

export function reservationViews(standing: Stands, books: Books, now: Seconds, within24hOnly = false): TimeReservation[] {
  const byId = new Map(books.budgets().map((b) => [b.id, b]));
  const shortPools = [...standing.pools.values()].filter(({ kind }) => kind === "short");
  const result: TimeReservation[] = [];

  for (const res of books.reservations()) {
    const budget = byId.get(res.budget);
    const budgetRef = { id: res.budget, name: budget?.name ?? res.budget };
    const next24 = windowsBetween(res, now, now + DAY);
    const nextYear = next24.length > 0 ? next24 : windowsBetween(res, now, now + 365 * DAY);
    const currentWin = nextYear[0] ?? null;

    const remaining: { readonly pool: string; readonly "remaining-pct": number }[] = [];
    let activeState: TimeReservation["state"] | null = null;
    if (!res.enabled) {
      activeState = "disabled";
    } else {
      for (const pool of shortPools) {
        if (pool.limit.length === null) continue;
        const found = standing.short.get(pool.id);
        const on = { provider: pool.limit.provider, used: pool.used ?? 0, resetsAt: pool.resetsAt, length: pool.limit.length, capacityUsd: found?.capacityUsd ?? null };
        const workedBetween = (b: string, from: Seconds, until: Seconds): boolean => (found?.worked.get(b) ?? []).some((span) => span.from < until && (span.until ?? Infinity) > from);
        const holdings = holdingsOn([res], on, { used: found?.used ?? new Map(), workedBetween }, now);
        for (const h of holdings) {
          remaining.push({ pool: pool.id, "remaining-pct": tenth(h.remainingPct) });
          if (h.state === "lead-in" && activeState === null) activeState = "lead-in";
          else if (h.state === "active") activeState = "active";
        }
      }
      if (activeState === null) {
        if (currentWin === null) activeState = "over";
        else if (currentWin.from <= now && now < currentWin.until) activeState = "released";
        else activeState = "upcoming";
      }
    }

    if (within24hOnly) {
      const isSoon = activeState === "active" || activeState === "lead-in" || (currentWin !== null && currentWin.from <= now + 24 * HOUR);
      if (!isSoon) continue;
    }

    result.push({
      id: res.id,
      budget: budgetRef,
      name: res.name,
      providers: res.providers,
      "reserved-pct": res.reservedPct,
      kind: res.kind,
      tz: res.tz,
      days: res.kind === "recurring" ? res.days : null,
      "start-local": res.kind === "recurring" ? res.startLocal : null,
      "start-at": res.kind === "once" ? time(res.startAt) : null,
      "duration-min": res.durationMin,
      "release-idle-min": res.releaseIdleMin,
      enabled: res.enabled,
      state: activeState,
      window: currentWin === null ? null : { from: time(currentWin.from), until: time(currentWin.until) },
      remaining,
    });
  }

  return result.sort((a, b) => {
    const aAt = a.window === null ? Infinity : Date.parse(a.window.from);
    const bAt = b.window === null ? Infinity : Date.parse(b.window.from);
    return aAt - bAt || (a.id < b.id ? -1 : 1);
  });
}

export function budgetViews(
  store: Pick<Store, "books" | "threadGroups" | "lifetimeSpend">,
  standing: Stands,
  heldByBudget: ReadonlyMap<BudgetId, number>,
  now: Seconds,
): Budget[] {
  const { combined, claims } = standing;
  const stand = new Stand(combined, claims);
  const all = store.books.budgets();
  const active = all.filter((b) => b.parent === null && b.status === "active");
  const slicesByParent = Map.groupBy(all.filter((b) => b.parent !== null && b.status === "active"), (b) => b.parent!);
  const groupsById = new Map(store.threadGroups().map((g) => [g.id, g.name]));
  const scheduledByBudget = Map.groupBy(store.books.scheduled(), (s) => s.budget);
  const sparedSet = new Set(store.books.spared().map((s) => s.budget));
  const lifetime = store.lifetimeSpend();

  return active.map((b): Budget => {
    const stood = combined.budgets.get(b.id);
    const allowance = stand.allowanceOf(b.id);
    const spent7d = stood?.spent ?? 0;
    const real7d = stood?.real ?? 0;
    const reserved = stand.liveOf(b.id);
    const left = stand.leftOf(b.id);
    const borrowed = stand.loanOf(b.id);
    const lent = stood?.lent ?? 0;
    const backFromReserve = stand.returningOf(b.id);
    const g = budgetGate(standing, b.id);
    const gate: BudgetGate = {
      kind: "budget",
      budget: b.id,
      parent: null,
      state: g.state,
      reasons: g.reasons.map(saidOf),
      reopens: g.reopens === null ? null : { at: g.reopens.at, about: g.reopens.about, ...(g.reopens.expected === undefined ? {} : { expected: g.reopens.expected }) },
    };
    const scheduled: ScheduledShare[] = (scheduledByBudget.get(b.id) ?? []).map((s) => ({
      "effective-at": time(s.at),
      share: tenth(s.share),
      "grandfather-spent": s.isSpared,
      state: s.status,
      "change-set-id": s.changeSet,
    }));
    const subSlices: SubSlice[] = (slicesByParent.get(b.id) ?? []).map((s) => {
      const part = combined.parts.get(s.id);
      const sg = part !== undefined ? partGate(standing, s.id) : { state: "open" as const, reasons: [], reopens: null };
      const sAllowance = allowance === null ? null : (s.share / 100) * allowance;
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        share: tenth(s.share),
        priority: s.priority,
        rules: { repos: s.rules.repos, projects: s.rules.projects, workspaces: s.rules.workspaces },
        gate: {
          kind: "budget",
          budget: s.id,
          parent: b.id,
          state: sg.state,
          reasons: sg.reasons.map(saidOf),
          reopens: sg.reopens === null ? null : { at: sg.reopens.at, about: sg.reopens.about, ...(sg.reopens.expected === undefined ? {} : { expected: sg.reopens.expected }) },
        },
        "allowance-usd": centsOrNull(sAllowance),
        "spent-7d-usd": cents(part?.spent ?? 0),
      };
    });
    const epic: EpicProgress | null =
      b.kind !== "epic"
        ? null
        : epicProgressView(b, { spent: (lifetime.get(b.id) ?? 0) + real7d, spent7d: real7d, capacity: combined.capacity, now });

    return {
      id: b.id,
      kind: b.kind,
      name: b.name,
      description: b.description,
      share: tenth(b.share),
      scheduled,
      lends: b.lends,
      "never-borrows": b.neverBorrows,
      rules: b.rules,
      "thread-group": b.threadGroup === null ? null : { id: b.threadGroup, name: groupsById.get(b.threadGroup) ?? b.threadGroup },
      gate,
      "allowance-usd": centsOrNull(allowance),
      "spent-7d-usd": cents(spent7d),
      "reserved-usd": cents(reserved),
      "left-usd": centsOrNull(left),
      "borrowed-usd": cents(borrowed),
      "lent-usd": cents(lent),
      "back-from-reserve-usd": cents(backFromReserve),
      grandfathered: sparedSet.has(b.id) && spent7d < real7d - 0.001,
      "runs-out-at": null,
      held: heldByBudget.get(b.id) ?? 0,
      "sub-slices": subSlices,
      epic,
      "created-at": time(b.createdAt),
    };
  });
}

export function unreadViews(unread: Standing["unread"]): UnreadProviders {
  return unread.map(({ provider, since }) => ({
    provider: { id: provider, name: providerName(provider) },
    since: time(since),
  }));
}

export interface BudgetListInput {
  readonly store: Store;
  readonly standing: Standing;
  readonly corrections: Corrections;
  readonly heldByBudget: ReadonlyMap<BudgetId, number>;
  readonly pendingChangeSets: readonly PendingChangeSet[];
  readonly thread: {
    readonly workspace: WorkspaceId;
    readonly thread: ThreadId;
    readonly attribution: Attribution;
    readonly reasons: readonly Blocker[];
    readonly reopens: Reopening | null;
  } | null;
  readonly now: Seconds;
}

/** Builds the 0.3 `GET /v1/budgets` (`show_budget`) response. Returns ONLY pending agent change sets. */
export function budgetList({ store, standing, corrections, heldByBudget, pendingChangeSets, thread, now }: BudgetListInput): BudgetList {
  const models = store.books
    .spent(now - 7 * DAY, now + 1)
    .filter((s): s is typeof s & { model: string } => s.model !== null)
    .map(({ provider, model }) => ({ provider, model }));
  return {
    at: time(now),
    "limits-set": standing.isLimited,
    "division-revision": store.divisionRevision(),
    thread:
      thread === null
        ? null
        : {
            thread: { workspace: thread.workspace, thread: thread.thread },
            attribution: thread.attribution,
            state: thread.reasons.length === 0 ? "free" : "blocked",
            reasons: thread.reasons.map(saidOf),
            reopens: thread.reopens === null ? null : { at: thread.reopens.at, about: thread.reopens.about, ...(thread.reopens.expected === undefined ? {} : { expected: thread.reopens.expected }) },
          },
    capacity: capacityView(standing),
    budgets: budgetViews(store, standing, heldByBudget, now),
    providers: pacingOf({
      standing,
      measured: standing.measured.pools,
      models,
      heldResets: store.heldResets(),
      corrections,
      now,
    }),
    "unread-providers": unreadViews(standing.unread),
    "work-types": workTypeViews(store.books),
    reservations: reservationViews(standing, store.books, now, true),
    "change-sets": pendingChangeSets.filter((cs) => cs.status === "pending" && cs.origin === "agent"),
  };
}

export { lastShare, reserveOf };
