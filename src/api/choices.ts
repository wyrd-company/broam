import { lastShare, living, projectKey } from "../budgets/catalog.ts";
import { tenth } from "../budgets/tenths.ts";
import type { Standing } from "../decisions/standing.ts";
import type { After, BudgetRef, Choices, ClosedBudget, OldLimit } from "../interface/http-api.generated.ts";
import { attributions } from "../labels/attribution.ts";
import { typeName } from "../labels/labels.ts";
import { DAY, WEEK, type Seconds } from "../pools/types.ts";
import type { Store } from "../store/store.ts";
import { workTypeViews } from "./budgets.ts";
import { inParts, list } from "./parts.ts";
import { time } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;

export function oldLimitsOf(caps: Standing["division"]["caps"]): OldLimit[] {
  return [...caps.entries()].map(([workType, cap]) => ({
    "work-type": workType,
    name: typeName(workType),
    share: cap.share === null ? null : tenth(cap.share),
    exceptions: [...cap.only.entries()].map(([pool, share]) => ({ pool, share: tenth(share) })),
  }));
}

export interface ChoicesInput {
  readonly store: Store;
  readonly standing: Standing;
  readonly now: Seconds;
}

export function choices({ store, standing, now }: ChoicesInput, after: After | undefined): Choices {
  const { books } = store;
  const all = books.budgets();
  const byId = new Map(all.map((b) => [b.id, b]));
  const active = all.filter((b) => b.status === "active");
  const activeTop = active.filter((b) => b.parent === null);
  const lifetime = store.lifetimeSpend();
  const by = attributions(store);

  const budgets: BudgetRef[] = active.map((b) => ({ id: b.id, name: b.name }));
  const closedBudgets: ClosedBudget[] = all
    .filter((b) => b.parent === null && b.status !== "active" && b.kind !== "system")
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .map((b) => {
      const merged = b.mergedInto === null ? null : living(b.mergedInto, (id) => byId.get(id));
      return {
        id: b.id,
        kind: b.kind as "ongoing" | "epic",
        name: b.name,
        "last-share": tenth(lastShare(books, b)),
        "created-at": time(b.createdAt),
        "closed-at": time(b.closedAt ?? b.createdAt),
        "merged-into": merged === null ? null : { id: merged.id, name: merged.name },
        "spent-usd": cents(lifetime.get(b.id) ?? 0),
        "estimate-usd": b.estimateUsd === null ? null : cents(b.estimateUsd),
      };
    });

  const groupOwner = new Map<string, BudgetRef>();
  const opOwner = new Map<string, BudgetRef>();
  const wsOwner = new Map<string, BudgetRef>();
  const projOwner = new Map<string, BudgetRef>();
  const repoOwner = new Map<string, BudgetRef>();
  for (const b of activeTop) {
    const ref: BudgetRef = { id: b.id, name: b.name };
    if (b.threadGroup !== null) groupOwner.set(b.threadGroup, ref);
    for (const g of b.rules["thread-groups"]) groupOwner.set(g, ref);
    if (b.rules.operator !== null) opOwner.set(b.rules.operator, ref);
    for (const w of b.rules.workspaces) wsOwner.set(w, ref);
    for (const p of b.rules.projects) projOwner.set(projectKey(p), ref);
    for (const r of b.rules.repos) repoOwner.set(r.toLowerCase(), ref);
  }

  const threadGroups = store.threadGroups().map((g) => ({
    id: g.id,
    name: g.name,
    budget: groupOwner.get(g.id) ?? null,
  }));

  const operatorSet = new Set<string>(opOwner.keys());
  for (const t of store.threads()) {
    const op = by.explained(t.workspace, t.id).operator.value;
    if (op) operatorSet.add(op);
  }
  const operators = [...operatorSet].sort().map((operator) => ({ operator, budget: opOwner.get(operator) ?? null }));

  const wsById = new Map(store.workspaces().map((w) => [w.id, w]));
  const workflows = store.workflows(now - 5 * WEEK).flatMap((wf) => {
    const ws = wsById.get(wf.workspace);
    if (ws === undefined) return [];
    const target = by.ofStart(wf.workspace, { owner: wf.owner, thread: null, parent: null, project: null, workType: null }).budget;
    return [{ workspace: { id: ws.id, name: ws.name }, workflow: wf.workflow, budget: { id: target.id, name: target.name } }];
  });

  // Compute 7d spend per project
  const sessionToThread = new Map<string, { workspace: string; thread: string }>();
  for (const s of store.threadSessions()) sessionToThread.set(`${s.workspace}\n${s.session}`, { workspace: s.workspace, thread: s.thread });
  const threadsByKey = new Map(store.threads().map((t) => [`${t.workspace}\n${t.id}`, t]));
  const projectSpend = new Map<string, number>();
  for (const w of books.worked(now - 7 * DAY)) {
    if (w.workspace === null || w.session === null) continue;
    const tRef = sessionToThread.get(`${w.workspace}\n${w.session}`);
    if (tRef === undefined) continue;
    const t = threadsByKey.get(`${tRef.workspace}\n${tRef.thread}`);
    if (t === undefined) continue;
    const pk = `${t.workspace}\n${t.project}`;
    projectSpend.set(pk, (projectSpend.get(pk) ?? 0) + w.usd);
  }

  const projectsByWs = Map.groupBy(store.projects(), (p) => p.workspace);
  const environments = store.workspaces().map((ws) => ({
    id: ws.id,
    name: ws.name,
    budget: wsOwner.get(ws.id) ?? null,
    projects: (projectsByWs.get(ws.id) ?? []).map((p) => {
      const repo = (p.repo ?? p.name).toLowerCase();
      return {
        id: p.id,
        name: p.name,
        repo,
        budget: projOwner.get(projectKey({ workspace: ws.id, project: p.id })) ?? null,
        "repo-budget": repoOwner.get(repo) ?? null,
        "spent-7d-usd": cents(projectSpend.get(`${ws.id}\n${p.id}`) ?? 0),
      };
    }),
  }));

  const beside = { at: time(now) };
  return {
    ...beside,
    ...inParts(
      {
        budgets: list(budgets, ({ id }) => id),
        "closed-budgets": list(closedBudgets, ({ id }) => id),
        "work-types": list(workTypeViews(books), ({ name }) => name),
        "old-limits": list(oldLimitsOf(standing.division.caps), (one) => one["work-type"]),
        "thread-groups": list(threadGroups, ({ id }) => id),
        operators: list(operators, ({ operator }) => operator),
        workflows: list(workflows, ({ workspace: { id }, workflow }) => `${id}\n${workflow}`),
        environments: list(environments, ({ id }) => id),
      },
      after,
      beside,
    ),
  };
}
