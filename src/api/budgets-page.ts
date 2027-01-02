import type { BudgetsPage, KnownProvider, ProviderColumn, ReadyItem } from "../interface/v0-2/http-api.generated.ts";
import type { EventsStopped } from "../allowances/ready.ts";
import type { dueResets } from "../pools/held-resets.ts";
import { drawsOn, insideOf, kindOf, providerName, type Corrections } from "../pools/limits.ts";
import type { Measured } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { HeldReset } from "../store/store.ts";
import { divisionView, type Drawn } from "./division.ts";
import type { estimateViews } from "./estimates.ts";
import { time, timeOrNull } from "./words.ts";

/** The resets that providers hold, the first to expire first, each with when to claim it. */
export type HeldResets = ReturnType<typeof dueResets<HeldReset>>;

export interface Known extends Drawn {
  readonly caller: string;
  readonly xolotlSilentSince: Seconds | null;
  readonly eventsStopped: EventsStopped | null;
  /** How many workspaces have joined. */
  readonly environments: number;
  readonly heldResets: HeldResets;
  readonly estimates: ReturnType<typeof estimateViews>;
  readonly ready: readonly ReadyItem[];
  readonly readyRevision: number;
}

/** What the Budgets page shows while no row is open and no form is. */
export const budgetsPage = (known: Known): BudgetsPage => ({
  at: time(known.now),
  caller: known.caller,
  "limits-set": known.standing.isLimited,
  "xolotl-silent-since": timeOrNull(known.xolotlSilentSince),
  "events-stopped": stoppedView(known.eventsStopped),
  environments: known.environments,
  division: divisionView(known, known.estimates),
  providers: providerColumns(known.standing.measured, known.heldResets, known.corrections),
  ready: known.ready,
  "ready-revision": known.readyRevision,
});

export const stoppedView = (stopped: EventsStopped | null): BudgetsPage["events-stopped"] => (stopped === null ? null : { since: timeOrNull(stopped.since) });

export const resetView = ({ provider, expiresAt, count, name, pools, due }: HeldResets[number]): ProviderColumn["resets"][number] => ({
  provider: { id: provider, name: providerName(provider) },
  name,
  refills: pools,
  count,
  "expires-at": timeOrNull(expiresAt),
  "claim-by": timeOrNull(due?.claimBy ?? null),
  because: due?.because ?? null,
  pool: due?.because === "runs-out" ? due.pool : null,
});

/** One column for each provider that is measured, also one of which nothing was read yet. */
function providerColumns(measured: Measured, resets: HeldResets, corrections: Corrections): ProviderColumn[] {
  const { pools, unread, accountsLeftOut } = measured;
  const limits = pools.map(({ limit }) => limit);
  const weekly = limits.filter((limit) => kindOf(limit) === "weekly").map((limit) => ({ limit, pool: pools.find((pool) => pool.limit === limit)!.id, inside: insideOf(limit, limits, corrections)?.pool ?? null }));
  const models = modelsInUse(measured, corrections);
  // `measured` has the providers in the order of a page, and those that were never read by themselves.
  const providers = (["claude", "codex", "antigravity"] as const satisfies readonly KnownProvider[]).filter((provider) => unread.some((one) => one.provider === provider) || limits.some((limit) => limit.provider === provider));
  return providers.map((provider): ProviderColumn => {
    const own = weekly.filter(({ limit }) => limit.provider === provider);
    return {
      id: provider,
      name: providerName(provider),
      pools: own.filter(({ inside }) => inside === null).flatMap(({ pool }) => [pool, ...own.filter(({ inside }) => inside === pool).map((one) => one.pool)]),
      "unread-since": timeOrNull(unread.find((one) => one.provider === provider)?.since ?? null),
      "accounts-left-out": accountsLeftOut.find((one) => one.provider === provider)?.accounts ?? 0,
      resets: resets.filter((reset) => reset.provider === provider).map(resetView),
      models: models.filter((one) => one.provider === provider && (!one["draws-on-a-pool"] || !one["has-a-price"])).map(({ provider: _, ...one }) => one),
    };
  });
}

/** The models of the last seven days, each with whether a limit covers it, or `null` while nobody knows, and whether it has a price. */
export function modelsInUse({ models, pools, unread }: Measured, corrections: Corrections): { readonly provider: string; readonly model: string; readonly requests: number; readonly "draws-on-a-pool": boolean | null; readonly "has-a-price": boolean }[] {
  const limits = pools.map(({ limit }) => limit);
  return models.map(({ provider, model, requests, hasPrice }) => ({ provider, model, requests, "draws-on-a-pool": unread.some((one) => one.provider === provider) ? null : limits.some((limit) => limit.provider === provider && drawsOn(limit, model, limits, corrections)), "has-a-price": hasPrice }));
}
