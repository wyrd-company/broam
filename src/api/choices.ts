import type { After, Choices, PlannedEpic, Source, UsedByPool, WorkType } from "../interface/http-api.generated.ts";
import { typeName } from "../decisions/decisions.ts";
import type { Standing } from "../decisions/standing.ts";
import { sourceKey, type Covers } from "../labels/labels.ts";
import type { Seconds } from "../pools/types.ts";
import type { Project, StoredWorkflow } from "../store/store.ts";
import { inParts, list } from "./parts.ts";
import { within, type InUse } from "./use.ts";
import { time } from "./words.ts";

export interface Known {
  readonly now: Seconds;
  readonly covers: Covers;
  readonly workspaces: readonly { readonly id: string; readonly name: string }[];
  readonly projects: readonly Project[];
  readonly threadGroups: readonly { readonly id: string; readonly name: string }[];
  readonly use: InUse;
  readonly workTypes: readonly WorkType[];
  /** What a work type used in the last finished week of each pool. */
  readonly lastWeekOf: (type: WorkType) => UsedByPool;
  /** The epics without a budget that are not finished. */
  readonly epics: readonly PlannedEpic[];
  readonly workflows: readonly StoredWorkflow[];
}

/** What a budget can cover and what can be marked as ready. */
export function choices({ now, covers, workspaces, projects, threadGroups, use, workTypes, lastWeekOf, epics, workflows }: Known, after: After | undefined, room?: number): Choices {
  const coveredBy = (source: Source): string | null => covers.get(sourceKey(source)) ?? null;
  const projectsOf = Map.groupBy(projects, ({ workspace }) => workspace);
  const beside = { at: time(now) };
  return {
    ...beside,
    ...inParts({
      "work-types": list(workTypes.map((type) => ({ "work-type": type, "covered-by": coveredBy({ kind: "work-type", "work-type": type }), used: use.workTypes.of(type), "last-week": lastWeekOf(type) })), (one) => one["work-type"]),
      epics: list(epics, ({ owner }) => owner),
      "thread-groups": list(threadGroups.map(({ id, name }) => ({ id, name, "covered-by": coveredBy({ kind: "thread-group", "thread-group": id }) })), ({ id }) => id),
      workflows: list(workflowViews(workflows, workspaces), ({ workspace, workflow }) => within(workspace.id, workflow)),
      environments: list(workspaces.map(({ id: workspace, name }) => ({
        id: workspace,
        name,
        "covered-by": coveredBy({ kind: "workspace", workspace }),
        projects: (projectsOf.get(workspace) ?? []).map(({ id, name: of }) => ({ id, name: of, "covered-by": coveredBy({ kind: "project", workspace, project: id }), used: use.projects.of(within(workspace, id)) })),
      })), ({ id }) => id),
    }, after, beside, room),
  };
}

/** The workflows that have named themselves in a start, of the workspaces that are still there. */
export const workflowViews = (workflows: readonly StoredWorkflow[], workspaces: Known["workspaces"]): Choices["workflows"] =>
  workflows.flatMap(({ workspace, workflow, owner }) => {
    const found = workspaces.find(({ id }) => id === workspace);
    return found === undefined ? [] : [{ workspace: { id: found.id, name: found.name }, workflow, owner }];
  });

/** The usual work types that Broam always lists alongside any others. */
const USUAL_WORK_TYPES: readonly WorkType[] = ["building", "review", "orchestration", "dependency-updates"];

/** The usual work types together with every work type that Broam has seen, that a budget covers or that has an old limit, in the order in which a page names them. */
export const typesOf = ({ workTypes, standing }: { readonly workTypes: readonly string[]; readonly standing: Pick<Standing, "division"> }): WorkType[] =>
  [...new Set([...USUAL_WORK_TYPES, ...workTypes, ...standing.division.types.keys(), ...standing.division.caps.keys()])].sort((one, other) => typeName(one).localeCompare(typeName(other), "en"));
