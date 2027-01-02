import { Refused } from "../budgets/budgets.ts";
import { budgetFor, UNASSIGNED } from "../budgets/division.ts";
import { budgetName } from "../decisions/decisions.ts";
import type { Standing } from "../decisions/standing.ts";
import type { After, BudgetId, FinishedEpic, HeldThread, OpenBudget, Override, Source, UsedByPool } from "../interface/v0-2/http-api.generated.ts";
import { effectiveCover, sourceKey, sourceOf, typeName, type Covers } from "../labels/labels.ts";
import type { Seconds } from "../pools/types.ts";
import type { Project } from "../store/store.ts";
import { inParts, list } from "./parts.ts";
import { within, type InUse } from "./use.ts";
import { time } from "./words.ts";

export interface Known {
  readonly now: Seconds;
  readonly standing: Pick<Standing, "division">;
  readonly covers: Covers;
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  readonly projects: readonly Project[];
  readonly threadGroups: readonly { readonly id: string; readonly name: string }[];
  readonly use: InUse;
  /** The ends of epics that a person can still undo, the newest first. */
  readonly finished: readonly FinishedEpic[];
  /** The held threads of the budget, in the order in which they go on. */
  readonly held: readonly HeldThread[];
  /** The overrides of the present periods, the newest first. */
  readonly overrides: readonly Override[];
}

/** What stands in the open row of a budget and not in `budgetsPage`. */
export function openBudget(known: Known, budget: BudgetId, after: After | undefined): OpenBudget {
  const { now, standing: { division }, finished, held, overrides } = known;
  if (budget !== UNASSIGNED && !division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  const beside = { at: time(now), budget: { id: budget, name: budgetName(division, budget) } };
  return {
    ...beside,
    ...inParts({
      covers: list(coveredBy(known, budget), ({ source }) => sourceKey(source)),
      finished: list(finished.filter((one) => one["counts-in"].id === budget), ({ change }) => change),
      "held-threads": list(held, ({ thread }) => within(thread.workspace, thread.thread)),
      "extra-usage": list(overrides.filter((one) => one.budget.id === budget), ({ id }) => id),
    }, after, beside),
  };
}

/** What a budget covers, by name. For Unassigned these are the projects that no budget covers, those with the most use first. */
function coveredBy({ standing: { division }, covers, workspaces, projects, threadGroups, use }: Known, budget: BudgetId): OpenBudget["covers"] {
  const nameOf = (things: readonly { readonly id: string; readonly name: string }[], id: string): string => things.find((one) => one.id === id)?.name ?? id;
  const view = (source: Source): OpenBudget["covers"][number] => {
    const [name, environment, used] = ((): [string, string | null, UsedByPool] => {
      switch (source.kind) {
        case "workspace": return [nameOf(workspaces, source.workspace), null, use.workspaces.of(source.workspace)];
        case "project": return [nameOf(projects.filter(({ workspace }) => workspace === source.workspace), source.project), nameOf(workspaces, source.workspace), use.projects.of(within(source.workspace, source.project))];
        case "work-type": return [typeName(source["work-type"]), null, use.workTypes.of(source["work-type"])];
        case "thread-group": return [nameOf(threadGroups, source["thread-group"]), null, use.threadGroups.of(source["thread-group"])];
      }
    })();
    return { source, name, environment, used };
  };
  if (budget !== UNASSIGNED) return [...covers].filter(([, owner]) => owner === budget).map(([key]) => view(sourceOf(key)));
  return projects
    .map(({ workspace, id }) => ({ source: { kind: "project", workspace, project: id } as const, sum: use.projects.sumOf(within(workspace, id)) }))
    .filter(({ source }) => budgetFor(division, { owner: effectiveCover(source, covers) }) === UNASSIGNED)
    .sort((one, other) => other.sum - one.sum)
    .map(({ source }) => view(source));
}
