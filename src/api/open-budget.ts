import { Refused } from "../budgets/budgets.ts";
import { living } from "../budgets/catalog.ts";
import type { After, BudgetId, HeldThread, OpenBudget, Override } from "../interface/http-api.generated.ts";
import { attributions } from "../labels/attribution.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import type { Store } from "../store/store.ts";
import { inParts, list } from "./parts.ts";
import { time } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;

export interface OpenBudgetInput {
  readonly store: Store;
  readonly now: Seconds;
  readonly held: readonly HeldThread[];
  readonly overrides: readonly Override[];
}

export function openBudget({ store, now, held, overrides }: OpenBudgetInput, budgetId: BudgetId, after: After | undefined): OpenBudget {
  const found = living(budgetId, (id) => store.books.budget(id));
  if (found === null || found.status !== "active" || found.parent !== null) {
    throw new Refused("not-found", `There is no active budget ${budgetId}.`);
  }
  const by = attributions(store);
  const workspacesById = new Map(store.workspaces().map((w) => [w.id, w.name]));
  const projectsByKey = new Map(store.projects().map((p) => [`${p.workspace}\n${p.id}`, p]));
  const threadsByKey = new Map(store.threads().map((t) => [`${t.workspace}\n${t.id}`, t]));
  const sessionToThread = new Map<string, { workspace: string; thread: string }>();
  for (const s of store.threadSessions()) sessionToThread.set(`${s.workspace}\n${s.session}`, { workspace: s.workspace, thread: s.thread });

  const grouped = new Map<string, { project: string | null; repo: string | null; environment: { id: string; name: string } | null; usd: number }>();
  for (const row of store.books.worked(now - 7 * DAY)) {
    const tRef = row.workspace !== null && row.session !== null ? sessionToThread.get(`${row.workspace}\n${row.session}`) : undefined;
    const resolved = by.of(tRef?.workspace ?? row.workspace, tRef?.thread ?? null);
    if (resolved.budget.id !== found.id) continue;
    const t = tRef === undefined ? undefined : threadsByKey.get(`${tRef.workspace}\n${tRef.thread}`);
    const proj = t === undefined ? undefined : projectsByKey.get(`${t.workspace}\n${t.project}`);
    const wsId = t?.workspace ?? row.workspace;
    const env = wsId === null ? null : { id: wsId, name: workspacesById.get(wsId) ?? wsId };
    const repo = tRef === undefined ? null : by.repo(tRef.workspace, tRef.thread);
    const key = JSON.stringify([proj?.name ?? t?.project ?? null, repo, env?.id ?? null]);
    const entry = grouped.get(key) ?? { project: proj?.name ?? t?.project ?? null, repo, environment: env, usd: 0 };
    entry.usd += row.usd;
    grouped.set(key, entry);
  }

  const usedBy = [...grouped.values()]
    .filter((one) => one.usd > 0)
    .sort((a, b) => b.usd - a.usd)
    .map(({ project, repo, environment, usd }) => ({ project, repo, environment, "spent-7d-usd": cents(usd) }));

  const beside = { at: time(now), budget: { id: found.id, name: found.name } };
  return {
    ...beside,
    ...inParts(
      {
        "used-by": list(usedBy, (one) => JSON.stringify([one.project, one.repo, one.environment?.id ?? null])),
        "held-threads": list(held, ({ thread: { workspace, thread } }) => `${workspace}\n${thread}`),
        overrides: list(overrides, ({ id }) => id),
      },
      after,
      beside,
    ),
  };
}
