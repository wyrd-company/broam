import type { Rules } from "../interface/http-api.generated.ts";
import type { Covers } from "../labels/labels.ts";
import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { NO_RULES, type StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { sliceOn, type Division, UNASSIGNED } from "./division.ts";
import type { Estimate } from "./estimates.ts";
import { ulid } from "./ids.ts";
import { tenth } from "./tenths.ts";

// Keeps the budgets of 0.3, by which everything is decided, in line with what the routes of 0.2 set and say, which know budgets by
// paths such as "storefront/checkout". It makes of it what the update from 0.2 does. It goes when those routes do.

type Kept = Pick<Store, "books">;

const productOf = (owner: string): string | null => /^([^/]+)\/[^/]+$/u.exec(owner)?.[1] ?? null;

function rulesOf(covers: Covers, owner: string): { readonly threadGroup: string | null; readonly rules: Rules } {
  const rules = { "work-types": [] as string[], "thread-groups": [] as string[], repos: [], projects: [] as { workspace: string; project: string }[], workspaces: [] as string[], operator: null };
  for (const [key, of] of [...covers].sort(([one], [other]) => (one < other ? -1 : 1))) {
    if (of !== owner) continue;
    const [kind, first, second] = JSON.parse(key) as [string, string, string];
    if (kind === "work-type") rules["work-types"].push(first);
    else if (kind === "thread-group") rules["thread-groups"].push(first);
    else if (kind === "project") rules.projects.push({ workspace: first, project: second });
    else rules.workspaces.push(first);
  }
  return { threadGroup: rules["thread-groups"].shift() ?? null, rules };
}

/** Each provider says what it would take for all of an epic, so the bet is what the one with the most would. */
function betOf({ tasks, finishedTasks, work }: Estimate): Pick<StoredBudget, "estimateUsd" | "tasksTotal" | "tasksDone"> {
  const byProvider = [...Map.groupBy(work, ({ provider }) => provider).values()].map((lines) => lines.reduce((sum, { usd }) => sum + usd, 0));
  return { estimateUsd: byProvider.length === 0 ? null : Math.max(...byProvider), tasksTotal: tasks, tasksDone: finishedTasks };
}

/** Gives every budget of the division one under an ID, with the same name, share and rules, and closes those that are gone. Call it in the transaction of the change. */
export function followDivision({ books }: Kept, division: Division, covers: Covers, estimates: readonly Estimate[], now: Seconds): void {
  const types = new Set(books.workTypes().map(({ name }) => name));
  for (const type of new Set([...division.types.keys(), ...division.caps.keys()])) if (!types.has(type)) books.addWorkType(`wt_${ulid(now)}`, type, "", now);

  const bets = new Map(estimates.map((one) => [one.of, one]));
  const shares = new Map<string, number>();
  for (const [owner, { name }] of division.budgets) {
    const kind = owner.includes("/") ? "epic" : "ongoing";
    const bet = kind === "epic" && bets.has(owner) ? betOf(bets.get(owner)!) : {};
    const all = { name, kind, lends: !division.keeps.has(owner), neverBorrows: division.neverBorrows.has(owner), ...rulesOf(covers, owner), ...bet } as const;
    const alias = books.alias(owner);
    const own = alias?.isDirect ? books.budget(alias.budget) : null;
    const id = own?.id ?? `bdg_${ulid(now)}`;
    if (own === null) {
      books.addBudget({ id, status: "active", description: "", parent: null, priority: 0, share: 0, outcomes: null, githubUrl: null, estimateUsd: null, tasksTotal: null, tasksDone: null, autoCloseGrant: null, closeAuthorityFrom: null, mergedInto: null, createdAt: now, closedAt: null, ...all });
      books.setAlias(owner, id, true);
    } else books.setBudget(id, { ...all, ...(own.status === "active" ? {} : { status: "active", closedAt: null }) });
    shares.set(id, sliceOn(division, owner, null));
  }
  for (const { owner, budget: id } of books.directAliases()) {
    if (owner === UNASSIGNED || shares.has(id)) continue;
    const budget = books.budget(id)!;
    if (budget.status !== "active") continue;
    shares.set(id, 0);
    books.setBudget(id, { status: "closed", closedAt: now });
  }
  // A reserve can be set for single weeks there, and for all of them together only the common one counts.
  const left = tenth(100 - division.reserve.share - [...shares.values()].reduce((sum, share) => sum + share, 0));
  books.setBudget(UNASSIGNED_BUDGET, { lends: !division.keeps.has(UNASSIGNED), neverBorrows: division.neverBorrows.has(UNASSIGNED), rules: { ...NO_RULES, ...rulesOf(covers, UNASSIGNED).rules } });
  for (const [id, share] of [...shares, [UNASSIGNED_BUDGET, left] as const]) if (books.budget(id)!.share !== share) books.setShare(id, share, now);
  followLabels({ books }, now);
}

/** Has the path of an epic without a budget of its own lead to that of its product. */
function followPath({ books }: Kept, owner: string): void {
  const product = productOf(owner);
  if (product === null || books.alias(owner)?.isDirect) return;
  const of = books.alias(product);
  if (of !== null && of.isDirect) books.setAlias(owner, of.budget, false);
}

/** Has what was said of whom a thread is for count: what a person said as an operator's choice, and what an agent or a workflow said as what the thread declares. */
export function followLabels({ books }: Kept, now: Seconds, of?: { readonly workspace: string; readonly thread: string }): void {
  for (const { workspace, thread, owner, isPerson } of books.saidOwners(of)) {
    if (owner !== null) followPath({ books }, owner);
    const alias = owner === null ? null : books.alias(owner);
    const budget = alias === null ? null : alias.isDirect || books.budget(alias.budget)!.status === "active" ? alias.budget : null;
    const facts = books.factsOf({ workspace, thread });
    const [pin, declared] = isPerson ? [budget, null] : [null, budget];
    if (facts.pin !== pin) books.setPin({ workspace, thread }, pin, now);
    if (facts.declared !== declared) books.declare({ workspace, thread }, declared, now);
  }
}
