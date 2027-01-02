import type { EventsStopped } from "../allowances/ready.ts";
import type { Standing } from "../decisions/standing.ts";
import type { BudgetId, BudgetsPage, HeldReset, KnownProvider, ProviderColumn, ReadyItem, ShortLimit } from "../interface/http-api.generated.ts";
import type { dueResets } from "../pools/held-resets.ts";
import { drawsOn, kindOf, providerName, windowNameOf, type Corrections } from "../pools/limits.ts";
import { pacingOf } from "../pools/pacing.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import type { Store } from "../store/store.ts";
import { tenth } from "../budgets/tenths.ts";
import { budgetViews, capacityView, reservationViews } from "./budgets.ts";
import { time, timeOrNull } from "./words.ts";

export type HeldResets = ReturnType<typeof dueResets>;

export function resetView(one: HeldResets[number]): HeldReset {
  return {
    provider: { id: one.provider, name: providerName(one.provider) },
    name: one.name,
    refills: one.pools,
    count: one.count,
    "expires-at": timeOrNull(one.expiresAt),
    "claim-by": timeOrNull(one.due?.claimBy ?? null),
    because: one.due?.because ?? null,
    pool: one.due?.because === "runs-out" ? one.due.pool : null,
  };
}

export interface Known {
  readonly store: Store;
  readonly now: Seconds;
  readonly caller: string;
  readonly standing: Standing;
  readonly corrections: Corrections;
  readonly heldByBudget: ReadonlyMap<BudgetId, number>;
  readonly xolotlSilentSince: Seconds | null;
  readonly eventsStopped: EventsStopped | null;
  readonly environments: number;
  readonly heldResets: HeldResets;
  readonly ready: readonly ReadyItem[];
  readonly pendingChangeSets: number;
}

const PROVIDERS: readonly KnownProvider[] = ["claude", "codex", "antigravity"];

export function budgetsPage({
  store,
  now,
  caller,
  standing,
  corrections,
  heldByBudget,
  xolotlSilentSince,
  eventsStopped,
  environments,
  heldResets,
  ready,
  pendingChangeSets,
}: Known): BudgetsPage {
  const spent = store.books.spent(now - 7 * DAY, now + 1);
  const models = spent.filter((s): s is typeof s & { model: string } => s.model !== null).map(({ provider, model }) => ({ provider, model }));
  const pacing = pacingOf({
    standing,
    measured: standing.measured.pools,
    models,
    heldResets: store.heldResets(),
    corrections,
    now,
  });

  const shownShortIds = new Set(pacing.flatMap((p) => p["short-limits"].map((s) => s.id)));
  const otherWindows: ShortLimit[] = [...standing.pools.values()]
    .filter((p) => p.kind !== "weekly" && !shownShortIds.has(p.id))
    .map((p) => ({
      id: p.id,
      name: windowNameOf(p.limit),
      "used-pct": p.used === null ? null : tenth(p.used),
      "resets-at": timeOrNull(p.resetsAt),
      "reserved-pct": 0,
    }));

  const unreadByProvider = new Map(standing.unread.map((u) => [u.provider, u.since]));
  const leftOutByProvider = new Map(standing.measured.accountsLeftOut.map((a) => [a.provider, a.accounts]));
  const limits = [...standing.pools.values()].map((p) => p.limit);

  const providers: ProviderColumn[] = PROVIDERS.flatMap((provider) => {
    const hasPools = [...standing.pools.values()].some((p) => p.limit.provider === provider);
    const unreadSince = unreadByProvider.get(provider) ?? null;
    const resets = heldResets.filter((r) => r.provider === provider).map(resetView);
    const providerSpent = spent.filter((s) => s.provider === provider && s.model !== null);
    if (!hasPools && unreadSince === null && resets.length === 0 && providerSpent.length === 0) return [];
    const byModel = Map.groupBy(providerSpent, (s) => s.model!);
    const modelEntries = [...byModel.entries()].flatMap(([model, rows]) => {
      const hasPrice = rows.some((r) => r.price > 0 || r.unpriced === 0);
      const draws = unreadSince !== null && !hasPools ? null : limits.some((l) => l.provider === provider && kindOf(l) !== "other" && drawsOn(l, model, limits, corrections));
      if (hasPrice && draws !== false) return [];
      return [{ model, requests: rows.length, "draws-on-a-pool": draws, "has-a-price": hasPrice }];
    });
    return [
      {
        id: provider,
        name: providerName(provider),
        "unread-since": timeOrNull(unreadSince),
        "accounts-left-out": leftOutByProvider.get(provider) ?? 0,
        resets,
        models: modelEntries,
      },
    ];
  });

  return {
    at: time(now),
    caller,
    "limits-set": standing.isLimited,
    "xolotl-silent-since": timeOrNull(xolotlSilentSince),
    "events-stopped": eventsStopped === null ? null : { since: timeOrNull(eventsStopped.since) },
    environments,
    "division-revision": store.divisionRevision(),
    capacity: capacityView(standing),
    budgets: budgetViews(store, standing, heldByBudget, now),
    pacing,
    "other-windows": otherWindows,
    providers,
    reservations: reservationViews(standing, store.books, now, false),
    ready,
    "pending-change-sets": pendingChangeSets,
  };
}
