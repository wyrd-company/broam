import { budgetFor, inOrder, productOf } from "../budgets/division.ts";
import type { Estimate } from "../budgets/estimates.ts";
import { tenth } from "../budgets/tenths.ts";
import { budgetName, gateOf, leftForStart, type Stands } from "../decisions/decisions.ts";
import type { BudgetId, BudgetList, BudgetRef, BudgetRoom, Epic, Label, ThreadId } from "../interface/http-api.generated.ts";
import { nameOf } from "../pools/limits.ts";
import type { Seconds } from "../pools/types.ts";
import { time, timeOrNull } from "./words.ts";

/** What every budget has left of every weekly pool now, and with a thread what that is for. */
export function budgetList(standing: Stands, now: Seconds, thread: { readonly thread: ThreadId; readonly label: Label } | null): BudgetList {
  const { division } = standing;
  const weekly = [...standing.pools.values()].filter(({ kind }) => kind === "weekly");
  return {
    at: time(now),
    "limits-set": standing.isLimited,
    thread: thread === null ? null : { ...thread, budget: refOf(standing, budgetFor(division, thread.label.owner.value)) },
    budgets: inOrder(division).map((id) => ({
      ...refOf(standing, id),
      product: productOf(division, id),
      pools: weekly.map((pool): BudgetRoom => {
        const { share, shown } = pool.slices.get(id)!;
        const { state, reasons, reopens } = gateOf(standing, id, pool.id);
        const { left, borrows } = leftForStart(pool, standing, id);
        return {
          pool: { id: pool.id, provider: pool.limit.provider, name: nameOf(pool.limit) },
          "resets-at": timeOrNull(pool.resetsAt),
          share,
          used: shown.used,
          left: state === "closed" ? 0 : pool.used === null ? null : tenth(left),
          borrows,
          state,
          reasons,
          reopens,
        };
      }),
    })),
  };
}

/** An epic as it is now, or `null` for one that Broam knows nothing of: it has no budget and no estimate. `isKnown` says whether a thread was ever for it. */
export function epicView(standing: Stands, epic: string, estimate: Estimate | null, isKnown: () => boolean): Epic | null {
  const hasBudget = standing.division.budgets.has(epic);
  if (!hasBudget && estimate === null && !isKnown()) return null;
  return {
    epic,
    name: hasBudget ? budgetName(standing.division, epic) : (estimate?.name ?? epic.slice(epic.indexOf("/") + 1)),
    finished: null,
    "kept-open": false,
    "counts-in": refOf(standing, budgetFor(standing.division, epic)),
    estimate: estimate === null ? null : { tasks: estimate.tasks, "finished-tasks": estimate.finishedTasks },
  };
}

const refOf = ({ division }: Stands, id: BudgetId): BudgetRef => ({ id, name: budgetName(division, id) });
