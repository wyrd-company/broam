import { isDone, retryAt, type ReadyItem, type WaitsFor } from "../allowances/ready.ts";
import { living } from "../budgets/catalog.ts";
import { progressOf } from "../budgets/progress.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { ReadyItem as View, ReadyItemId, ReadyWork, Release as ReleaseView } from "../interface/http-api.generated.ts";
import { providerName } from "../pools/limits.ts";
import { poolId, type Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { Store, Workspace } from "../store/store.ts";
import type { StoredRelease } from "../store/turn-store.ts";
import { time, timeOrNull } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;

function releaseView({ id, limit, amount, at }: StoredRelease, { released }: Pick<Standing, "released">): ReleaseView {
  return {
    pool: limit === null ? null : poolId(limit),
    "amount-usd": cents(amount),
    "used-usd": cents(Math.min(amount, released.get(id) ?? 0)),
    at: time(at),
  };
}

function waitsForView(found: WaitsFor | undefined, workspaces: readonly Pick<Workspace, "id" | "name">[]): View["waits-for"] {
  if (found === undefined) return null;
  if (found.kind === "events") return { kind: "events", since: timeOrNull(found.since) };
  const there = workspaces.find(({ id }) => id === found.workspace);
  return there === undefined ? null : { kind: "workspace", id: there.id, name: there.name };
}

/** The ready work in its order, with what each does. */
export function readyViews(
  store: Pick<Store, "books" | "lifetimeSpend">,
  items: readonly ReadyItem[],
  releases: readonly StoredRelease[],
  standing: Pick<Standing, "released" | "combined">,
  now: Seconds,
  waitsFor: ReadonlyMap<ReadyItemId, WaitsFor> = new Map(),
  workspaces: readonly Pick<Workspace, "id" | "name">[] = [],
): View[] {
  const lifetime = store.lifetimeSpend();
  let hasNext = false;
  return items
    .filter(({ id, owner }) => owner !== null && !isDone(releases, id))
    .map(({ id, work, owner, providers }): View => {
      const own = releases.filter(({ item }) => item === id);
      const [open, retry] = [own.findLast(({ endedAt }) => endedAt === null), retryAt(own, id, now)];
      const rawWork = work as unknown as ReadyWork | { readonly kind: "owner"; readonly owner: string };
      const resolvedId =
        rawWork.kind === "budget"
          ? living(rawWork.budget, (b) => store.books.budget(b))?.id ?? UNASSIGNED_BUDGET
          : rawWork.kind === "owner"
            ? living(store.books.alias(rawWork.owner)?.budget ?? rawWork.owner, (b) => store.books.budget(b))?.id ?? UNASSIGNED_BUDGET
            : living(store.books.alias(owner!)?.budget ?? owner!, (b) => store.books.budget(b))?.id ?? UNASSIGNED_BUDGET;
      const budgetRow = store.books.budget(resolvedId);
      const budgetRef = { id: resolvedId, name: budgetRow?.name ?? "Unassigned" };
      const apiWork: ReadyWork = rawWork.kind === "workflow" ? rawWork : { kind: "budget", budget: resolvedId };

      let needsUsd: number | null = null;
      if (budgetRow?.kind === "epic") {
        const stood = standing.combined.budgets.get(budgetRow.id);
        const spent7d = stood?.real ?? 0;
        const spent = (lifetime.get(budgetRow.id) ?? 0) + spent7d;
        const prog = progressOf(
          {
            isActive: budgetRow.status === "active",
            createdAt: budgetRow.createdAt,
            firstUse: null,
            estimate: budgetRow.estimateUsd,
            spent,
            spent7d,
            tasksTotal: budgetRow.tasksTotal,
            tasksDone: budgetRow.tasksDone,
            share: budgetRow.share,
            capacity: standing.combined.capacity,
          },
          now,
        );
        needsUsd = prog.remaining === null ? null : cents(prog.remaining);
      }

      const base = {
        id,
        work: apiWork,
        name: rawWork.kind === "workflow" ? rawWork.workflow : budgetRef.name,
        budget: budgetRef,
        "needs-usd": needsUsd,
        providers: providers === null ? null : providers.map((provider) => ({ id: provider, name: providerName(provider) })),
        "waits-for": waitsForView(waitsFor.get(id), workspaces),
      };
      if (open !== undefined) return { ...base, state: open.hasRun ? "running" : "released", release: releaseView(open, standing), "next-try-at": null };
      if (retry !== null) return { ...base, state: "not-picked-up", release: releaseView(own.findLast(({ hasRun }) => !hasRun)!, standing), "next-try-at": timeOrNull(retry)! };
      const isNext = !hasNext;
      hasNext = true;
      return { ...base, state: isNext ? "next" : "waiting", release: null, "next-try-at": null };
    });
}

/** What a thread may use as ready work, of the releases that are for it, on the first of the pools that it draws on where one is open. */
export function releaseOf(releases: readonly StoredRelease[], standing: Pick<Standing, "released" | "releases">, pools: readonly Pick<PoolNow, "id">[]): ReleaseView | null {
  const found = releases.find(({ id }) => standing.releases.some((open) => open.id === id && (open.pool === null || pools.some((pool) => pool.id === open.pool))));
  return found === undefined ? null : releaseView(found, standing);
}
