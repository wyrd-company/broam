import type { BudgetId, EstimateRequest, FieldChanges, PathEstimateRequest, ThreadId, WorkspaceId } from "../interface/http-api.generated.ts";
import type { Attributions } from "../labels/attribution.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import type { StoredActor, StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { CannotApply, living, resolve } from "./catalog.ts";
import { record } from "./recording.ts";

// What agents say that an epic takes. It makes no epic, and where there is none it changes nothing.

/** What is not named stays as it is. */
export interface Bet {
  readonly usd?: number;
  readonly tasksTotal?: number;
  readonly tasksDone?: number;
}

/** An estimate of 0.2 said what each provider that could do the epic would take for all of it. The bet is what the one with the most would. */
export function betOf(request: PathEstimateRequest | EstimateRequest): Bet {
  if ("estimate-usd" in request) return { usd: request["estimate-usd"], ...tasksOf(request["tasks-total"], request["tasks-done"]) };
  const sums = [...Map.groupBy(request.work, ({ provider }) => provider).values()].map((lines) => lines.reduce((sum, { usd }) => sum + usd, 0));
  const usd = Math.max(0, ...sums);
  return { ...(usd > 0 ? { usd } : {}), ...tasksOf(request.tasks, request["finished-tasks"]) };
}
const tasksOf = (total: number | undefined, done: number | undefined): Bet => ({ ...(total === undefined ? {} : { tasksTotal: total }), ...(done === undefined ? {} : { tasksDone: done }) });

interface Sent {
  readonly store: Pick<Store, "books">;
  readonly attributions: Attributions;
  readonly workspace: WorkspaceId;
  readonly bet: Bet;
  readonly now: Seconds;
}

/** Takes the estimate of a thread that counts for the epic. */
export function sendEstimate({ store, attributions, workspace, bet, now }: Sent, budget: BudgetId, thread: ThreadId): void {
  const epic = living(budget, (id) => store.books.budget(id));
  if (epic === null) throw new CannotApply([`There is no budget ${budget}`], "unknown-budget");
  if (epic.kind !== "epic") throw new CannotApply([`${epic.name} is no epic`], "not-an-epic");
  if (epic.status !== "active") throw new CannotApply([`${epic.name} is closed`], "epic-closed");
  const counts = attributions.of(workspace, thread).budget;
  if (counts.id !== epic.id) throw new CannotApply([`This thread counts ${counts.kind === "system" ? "as work without a budget" : `for ${counts.name}`}, and not for ${epic.name}. If it works for that epic, label it with the epic first`], "epic-not-this-thread");
  keep(store, epic, bet, { kind: "agent", workspace, thread, authority: null }, now);
}

/** Takes one that names the epic by its path of 0.2 and no thread. The path has to be that of an epic itself: that of one that had no budget leads to its product's, whose bet this is not. */
export function sendEstimateByPath({ store, attributions, workspace, bet, now }: Sent, owner: string): void {
  const found = resolve(store.books, owner);
  if (found === null || !found.isDirect || found.budget.kind !== "epic" || found.budget.status !== "active") throw new CannotApply([`No active epic has the path ${owner}, so there is nothing to keep an estimate for. Its work counts all the same`], "no-epic-budget");
  if (!store.books.threadsSince(workspace, now - 7 * DAY).some((thread) => attributions.of(workspace, thread).budget.id === found.budget.id)) throw new CannotApply([`No thread of this environment counted for ${found.budget.name} in the last seven days`], "epic-not-this-workspace");
  keep(store, found.budget, bet, { kind: "agent", workspace, thread: null, authority: null }, now);
}

function keep({ books }: Pick<Store, "books">, { id, name, ...before }: StoredBudget, { usd, tasksTotal, tasksDone }: Bet, actor: StoredActor, now: Seconds): void {
  const fields = [["estimate-usd", "estimateUsd", usd], ["tasks-total", "tasksTotal", tasksTotal], ["tasks-done", "tasksDone", tasksDone]] as const;
  const changed = fields.flatMap(([field, key, after]) => (after === undefined || after === before[key] ? [] : [{ field, key, before: before[key], after }]));
  if (changed.length === 0) return;
  books.transaction(() => {
    books.setBudget(id, Object.fromEntries(changed.map(({ key, after }) => [key, after])));
    const changes: FieldChanges = changed.map(({ field, before: was, after }) => ({ target: { kind: "budget", id, name }, field, before: was, after }));
    record(books, { at: now, actor, summary: `An agent changed the estimate of ${name}`, changes });
  });
}
