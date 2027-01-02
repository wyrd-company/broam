import { workOn, type Estimate } from "../budgets/estimates.ts";
import { boundsOf, shareOn, type Division } from "../budgets/division.ts";
import { roundedParts, tenth } from "../budgets/tenths.ts";
import type { Owner, PlannedEpic, PoolId, WorkType, Estimate as View } from "../interface/v0-2/http-api.generated.ts";
import { stillTakes } from "../pools/forecast.ts";
import type { Seconds } from "../pools/types.ts";
import type { Since } from "../store/store.ts";
import type { Drawn } from "./division.ts";

type ByType = ReadonlyMap<WorkType | null, number>;

/** What each owner used of each weekly pool in its present week, by the type of the work. */
function usedOn({ measured, workOf }: Drawn["standing"], pool: PoolId): ReadonlyMap<string | null, ByType> {
  const owners = new Map<string | null, Map<WorkType | null, number>>();
  for (const charge of measured.pools.find(({ id }) => id === pool)?.state?.present?.charges ?? []) {
    const { owner, "work-type": type } = workOf(charge).purpose;
    const own = owners.getOrInsertComputed(owner, () => new Map<WorkType | null, number>());
    own.set(type, (own.get(type) ?? 0) + charge.percent);
  }
  return owners;
}

/** The estimates of epics beside what they used this week and the share that they have of it. */
export function estimateViews({ standing, corrections }: Drawn): ReadonlyMap<string, View> {
  const { division, estimates, measured, pools } = standing;
  if (estimates.length === 0) return new Map();
  const limits = measured.pools.map(({ limit }) => limit);
  const known = measured.pools.flatMap(({ id, limit, state }) => {
    const present = state?.present ?? null;
    // What some work takes needs no pace, so it is known before there is a forecast.
    return present === null || present.workPerPercent === null ? [] : [{ id, limit, rest: { from: present.to, resetsAt: pools.get(id)!.planUntil!, promotion: pools.get(id)!.promotion }, workPerPercent: present.workPerPercent, owners: usedOn(standing, id) }];
  });
  return new Map(estimates.map((estimate) => {
    const { of: epic, tasks, finishedTasks } = estimate;
    const hasBudget = division.budgets.has(epic);
    const on = known.flatMap(({ id: pool, limit, rest, workPerPercent, owners }) => {
      const work = workOn(estimate, limit, limits, corrections);
      if (work === null) return [];
      const types = [...(owners.get(epic) ?? new Map<WorkType | null, number>())].sort(([one], [other]) => (one === null ? 1 : other === null ? -1 : one < other ? -1 : 1));
      const used = tenth(types.reduce((sum, [, percent]) => sum + percent, 0));
      const parts = roundedParts(used, types.map(([, percent]) => percent));
      const left = stillTakes(work.left, workPerPercent, rest);
      const needs = tenth(used + tenth(left));
      return [{ pool, estimated: tenth((work.all - work.left) / workPerPercent + left), needs, "still-needs": tenth(left), short: tenth(Math.max(0, needs - (hasBudget ? shareOn(division, epic, pool) : 0))), used: types.map(([type], index) => ({ "work-type": type, used: parts[index]! })) }];
    });
    const offer = Math.min(Math.max(0, ...on.map(({ needs }) => needs)), boundsOf(division, { kind: "budget", budget: epic }, null).most);
    return [epic, { tasks, "finished-tasks": finishedTasks, "offers-share": offer > (hasBudget ? shareOn(division, epic, null) : 0) && on.some(({ short }) => short > 0) ? offer : null, pools: on }] as const;
  }));
}

const byName = (epics: PlannedEpic[]): PlannedEpic[] => epics.sort((one, other) => one.name.localeCompare(other.name, "en"));
const lastOf = (epic: Owner): string => epic.split("/").at(-1)!;

/** The epics that have an estimate and no budget. */
export const plannedEpics = <Planned extends Estimate>({ budgets }: Pick<Division, "budgets">, estimates: readonly Planned[], views: ReturnType<typeof estimateViews>): PlannedEpic[] =>
  byName(estimates.filter(({ of }) => !budgets.has(of)).map(({ of, name }) => ({ owner: of, name: name ?? lastOf(of), estimate: views.get(of)! })));

/** Since when an epic has had an estimate, from all that it had in their order: one that took the place of another changes nothing. */
export const saidSince = (all: readonly Since[]): Seconds => all.reduce((since, { at }, index) => (index > 0 && all[index - 1]!.goneAt === at ? since : at), 0);

/** The epics that can get a budget: those that are planned, and those without an estimate that something worked for in the present week. None that is finished. */
export function openEpics({ division, estimates }: Pick<Drawn["standing"], "division" | "estimates">, views: ReturnType<typeof estimateViews>, owners: readonly (Owner | null)[]): PlannedEpic[] {
  const planned = plannedEpics(division, estimates, views);
  const worked = owners.filter((owner): owner is Owner => owner !== null && owner.includes("/") && !division.budgets.has(owner) && !division.finished.has(owner) && !planned.some((one) => one.owner === owner));
  return byName([...planned, ...worked.map((owner) => ({ owner, name: lastOf(owner), estimate: null }))]);
}
