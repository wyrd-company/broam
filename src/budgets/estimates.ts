import type { ErrorAnswer, EstimateRequest, KnownProvider, Owner, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { drawsOn, kindOf, type Corrections } from "../pools/limits.ts";
import { poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { Since } from "../store/store.ts";
import type { Division } from "./division.ts";

// What planning says that an epic takes, in US dollars at list price, and what is left of it.

/** What one provider would take for one type of an epic's work. */
interface Line {
  readonly provider: KnownProvider;
  readonly model: string | null;
  readonly type: WorkType;
  readonly usd: number;
  /** The part that was meant for the tasks that are finished. */
  readonly finished: number;
}
export interface Estimate {
  /** The epic. */
  readonly of: Owner;
  readonly name: string | null;
  readonly tasks: number | null;
  readonly finishedTasks: number;
  readonly work: readonly Line[];
}

export const estimateFrom = ({ name, tasks, "finished-tasks": finishedTasks, work }: EstimateRequest): Omit<Estimate, "of"> => ({
  name: name ?? null,
  tasks: tasks ?? null,
  finishedTasks: finishedTasks ?? 0,
  work: work.map(({ provider, model, "work-type": type, usd, "finished-usd": finished }) => ({ provider, model: model ?? null, type, usd, finished: finished ?? 0 })),
});

/** What is wrong with an estimate, or `null`: each line has to belong to a weekly pool, or it could not be compared with a budget. */
export function problemWith({ work }: Pick<Estimate, "work">, limits: readonly Limit[], corrections: Corrections): Pick<ErrorAnswer["error"], "code" | "message"> | null {
  for (const { provider, model } of work) {
    if (poolsOf({ provider, model }, limits, corrections).length > 0) continue;
    if (!limits.some((limit) => limit.provider === provider && kindOf(limit) === "weekly")) return { code: "model-without-pool", message: `Broam knows no weekly limit of ${provider} yet, so it cannot compare this work with a budget. Send the estimate again later, once Broam has read one, or leave the line out.` };
    if (model !== null) return { code: "model-without-pool", message: `${model} of ${provider} has no weekly limit, so its work counts on none. Name another model, or leave the line out.` };
    return { code: "model-needed", message: `Name a model for ${provider}: its limits are for families of models, and each line has to say which it counts on.` };
  }
  return null;
}

/** The weekly pools that a line counts on. */
const poolsOf = ({ provider, model }: Pick<Line, "provider" | "model">, limits: readonly Limit[], corrections: Corrections): string[] =>
  limits.filter((limit) => limit.provider === provider && kindOf(limit) === "weekly" && drawsOn(limit, model, limits, corrections)).map(poolId);

/** What an epic takes of a pool in all and what is left of that, or `null` when its estimate has nothing for the pool. Lines that come to the same are added up first, so that one that took more than was meant makes up for another. */
export function workOn({ work }: Pick<Estimate, "work">, limit: Limit, limits: readonly Limit[], corrections: Corrections): { readonly all: number; readonly left: number } | null {
  const lines = new Map<string, { usd: number; finished: number }>();
  for (const line of work) {
    if (line.provider !== limit.provider) continue;
    const pools = poolsOf(line, limits, corrections);
    if (!pools.includes(poolId(limit))) continue;
    const sum = lines.getOrInsertComputed(JSON.stringify([line.type, pools]), () => ({ usd: 0, finished: 0 }));
    sum.usd += line.usd;
    sum.finished += line.finished;
  }
  if (lines.size === 0) return null;
  return [...lines.values()].reduce((sum, { usd, finished }) => ({ all: sum.all + usd, left: sum.left + Math.max(0, usd - finished) }), { all: 0, left: 0 });
}

/**
 * What of an estimate counts for the present week, in percent of a pool. When the week begins it is all that the budget's
 * share has room for, and until the reset it falls evenly to twice what the budget's own pace would add. An epic can
 * need far more than it will get to, and what is kept for that until the reset would be used by nobody.
 */
export function countsOf({ takes, byPace, shareLeft, weekLeft }: { /** What is left of the estimate. */ readonly takes: number; readonly byPace: number; readonly shareLeft: number; /** From 1 down to 0. */ readonly weekLeft: number }): number {
  const low = Math.min(takes, 2 * byPace);
  return low + Math.max(0, Math.min(takes, shareLeft) - low) * weekLeft;
}

/** The estimates that epics had at a time. */
export const estimatesBy = <One extends Since>(all: readonly One[], by: Seconds = Infinity): readonly One[] => all.filter(({ at, goneAt }) => at < by && (goneAt === null || goneAt >= by));

/** What each budget's epic still takes of a pool, where it has an estimate for that. The work of an epic without a budget falls in another, which goes by its pace. */
export const leftOn = (estimates: readonly Estimate[], limit: Limit, limits: readonly Limit[], corrections: Corrections, { budgets }: Pick<Division, "budgets">): ReadonlyMap<Owner, number> =>
  new Map(estimates.flatMap((estimate) => {
    const work = budgets.has(estimate.of) ? workOn(estimate, limit, limits, corrections) : null;
    return work === null ? [] : [[estimate.of, work.left]];
  }));
