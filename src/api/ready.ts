import { isDone, retryAt, type ReadyItem, type WaitsFor } from "../allowances/ready.ts";
import { budgetFor } from "../budgets/division.ts";
import { tenth } from "../budgets/tenths.ts";
import { budgetName } from "../decisions/decisions.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { ReadyItem as View, ReadyItemId, Release as ReleaseView } from "../interface/v0-2/http-api.generated.ts";
import { providerName } from "../pools/limits.ts";
import { poolId, type Seconds } from "../pools/types.ts";
import type { Workspace } from "../store/store.ts";
import type { StoredRelease } from "../store/turn-store.ts";
import type { estimateViews } from "./estimates.ts";
import { time, timeOrNull } from "./words.ts";

/** What a release gives, in percent of its week, or for one of combined capacity in percent of that, which 0.2 has no other place for than the first week. */
function releaseView({ id, limit, amount, at }: StoredRelease, { released, combined: { rates, capacity } }: Pick<Standing, "released" | "combined">): ReleaseView {
  const pool = limit === null ? ([...rates.keys()][0] ?? "") : poolId(limit);
  const percent = limit === null ? (capacity ?? 0) / 100 : (rates.get(pool) ?? 0);
  const of = (usd: number): number => (percent > 0 ? tenth(usd / percent) : 0);
  return { pool, amount: of(amount), used: of(Math.min(amount, released.get(id) ?? 0)), at: time(at) };
}

function waitsForView(found: WaitsFor | undefined, workspaces: readonly Pick<Workspace, "id" | "name">[]): View["waits-for"] {
  if (found === undefined) return null;
  if (found.kind === "events") return { kind: "events", since: timeOrNull(found.since) };
  const there = workspaces.find(({ id }) => id === found.workspace);
  return there === undefined ? null : { kind: "workspace", id: there.id, name: there.name };
}

/** The ready work in its order, with what each does. A workflow that is done, or whose workspace is gone, is left out. */
export function readyViews(items: readonly ReadyItem[], releases: readonly StoredRelease[], standing: Pick<Standing, "released" | "combined" | "division" | "estimates">, estimates: ReturnType<typeof estimateViews>, now: Seconds, waitsFor: ReadonlyMap<ReadyItemId, WaitsFor> = new Map(), workspaces: readonly Pick<Workspace, "id" | "name">[] = []): View[] {
  let hasNext = false;
  return items.filter(({ id, owner }) => owner !== null && !isDone(releases, id)).map(({ id, work, owner, providers }): View => {
    const own = releases.filter(({ item }) => item === id);
    const [open, retry] = [own.findLast(({ endedAt }) => endedAt === null), retryAt(own, id, now)];
    const budget = budgetFor(standing.division, { owner });
    const estimate = work.kind === "owner" ? estimates.get(work.owner) : undefined;
    const base = {
      id,
      item: work,
      budget: { id: budget, name: budgetName(standing.division, budget) },
      needs: estimate?.pools.map(({ pool, "still-needs": used }) => ({ pool, used })).filter(({ used }) => used > 0) ?? null,
      "waits-for": waitsForView(waitsFor.get(id), workspaces),
      name: work.kind === "workflow" ? work.workflow : standing.division.budgets.has(work.owner) ? budgetName(standing.division, work.owner) : (standing.estimates.find(({ of }) => of === work.owner)?.name ?? work.owner.split("/").at(-1)!),
      providers: providers === null ? null : providers.map((provider) => ({ id: provider, name: providerName(provider) })),
    };
    if (open !== undefined) return { ...base, state: open.hasRun ? "running" : "released", release: releaseView(open, standing), "next-try-at": null };
    if (retry !== null) return { ...base, state: "not-picked-up", release: releaseView(own.findLast(({ hasRun }) => !hasRun)!, standing), "next-try-at": timeOrNull(retry)! };
    const isNext = !hasNext;
    hasNext = true;
    return { ...base, state: isNext ? "next" : "waiting", release: null, "next-try-at": null };
  });
}

/** What a thread may use as ready work, of the releases that are for it, on the first of the pools that it draws on where one is open. */
export function releaseOf(releases: readonly StoredRelease[], standing: Pick<Standing, "released" | "combined" | "releases">, pools: readonly Pick<PoolNow, "id">[]): ReleaseView | null {
  const found = releases.find(({ id }) => standing.releases.some((open) => open.id === id && (open.pool === null || pools.some((pool) => pool.id === open.pool))));
  return found === undefined ? null : releaseView(found, standing);
}
