import { budgetFor, inOrder, productOf } from "../budgets/division.ts";
import type { Estimate } from "../budgets/estimates.ts";
import { tenth } from "../budgets/tenths.ts";
import { budgetName, budgetOfPath, gateOf, leftForStart, type Stands } from "../decisions/decisions.ts";
import type { BudgetId, BudgetList, BudgetRef, BudgetRoom, Epic, Label, ThreadId } from "../interface/v0-2/http-api.generated.ts";
import { purposeBy } from "../labels/labels.ts";
import { poolRefOf } from "./overrides.ts";
import type { Seconds } from "../pools/types.ts";
import type { StoredFinish } from "../store/store.ts";
import { endView } from "./finishing.ts";
import { time, timeOrNull, unreadView } from "./words.ts";

/** What every budget has left of every weekly pool now, and with a thread what that is for. */
export function budgetList(standing: Stands, now: Seconds, thread: { readonly thread: ThreadId; readonly label: Label } | null): BudgetList {
  const { division } = standing;
  const weekly = [...standing.pools.values()].filter(({ kind }) => kind === "weekly");
  return {
    at: time(now),
    "limits-set": standing.isLimited,
    thread: thread === null ? null : { ...thread, budget: refOf(standing, budgetFor(division, purposeBy(thread.label))) },
    "unread-providers": unreadView(standing.unread),
    budgets: inOrder(division).map((id) => ({
      ...refOf(standing, id),
      product: productOf(division, id),
      pools: weekly.map((pool): BudgetRoom => {
        const { share, shown } = pool.slices.get(id)!;
        const { state, reasons, reopens } = gateOf(standing, id, pool.id);
        const { left, borrows } = leftForStart(pool, standing, budgetOfPath(standing.combined, id));
        return {
          pool: poolRefOf(pool.limit),
          "resets-at": timeOrNull(pool.resetsAt),
          share,
          used: shown.used,
          left: state === "closed" ? 0 : pool.used === null || left === Infinity ? null : tenth(left),
          borrows,
          state,
          reasons,
          reopens,
        };
      }),
    })),
  };
}

/** What is known of an epic beside its budget. */
export interface OfEpic {
  readonly estimate: Estimate | null;
  /** Its end, or `null` while it goes on. */
  readonly finish: Pick<StoredFinish, "name" | "at" | "report"> | null;
  readonly isKeptOpen: boolean;
  /** Whether a thread was ever for it, or it was finished before. */
  readonly isKnown: () => boolean;
}

/** An epic as it is now, or `null` for one that Broam knows nothing of. */
export function epicView(standing: Stands, epic: string, { estimate, finish, isKeptOpen, isKnown }: OfEpic): Epic | null {
  const hasBudget = standing.division.budgets.has(epic);
  if (!hasBudget && estimate === null && finish === null && !isKeptOpen && !isKnown()) return null;
  return {
    epic,
    name: hasBudget ? budgetName(standing.division, epic) : (finish?.name ?? estimate?.name ?? epic.slice(epic.indexOf("/") + 1)),
    finished: finish === null ? null : endView(finish),
    "kept-open": isKeptOpen,
    "counts-in": refOf(standing, budgetFor(standing.division, { owner: epic })),
    estimate: estimate === null ? null : { tasks: estimate.tasks, "finished-tasks": estimate.finishedTasks },
  };
}

const refOf = ({ division }: Stands, id: BudgetId): BudgetRef => ({ id, name: budgetName(division, id) });
