import { boundsOf, epicsOf, productOf, RESERVE, shareOf, shareOn, sharesOf, sliceOn, UNASSIGNED, type Division } from "../budgets/division.ts";
import { capGateOf, gateOf } from "../decisions/decisions.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { Budget, BudgetId, BudgetOnPool, Percent, Pool as PoolView, PoolId, ShareTarget, Slice, Division as View, Window } from "../interface/http-api.generated.ts";
import { sourceOf, type Covers } from "../labels/labels.ts";
import { elapsed, poolReaches, reaches, type Course } from "../pools/forecast.ts";
import { drawsOn, isShortOf, kindOf, nameOf, providerName, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { MeasuredPeriod, PoolState } from "../pools/measure.ts";
import type { Measured, Pool } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import { roundedParts, tenth, tenthOrNull, timeOrNull } from "./words.ts";

/** Everything that the page's division is made of. */
export interface Drawn {
  readonly now: Seconds;
  readonly measured: Measured;
  readonly corrections: Corrections;
  readonly standing: Standing;
  readonly covers: Covers;
}

/** Each product with its epics after it, then the epics whose product has no budget, and Unassigned last. */
export function inOrder(division: Division): BudgetId[] {
  const outermost = [...division.budgets.keys()].filter((id) => productOf(division, id) === null);
  return [...outermost.filter((id) => !id.includes("/")).flatMap((id) => [id, ...epicsOf(division, id)]), ...outermost.filter((id) => id.includes("/")), UNASSIGNED];
}

const NONE: Course = { used: 0, pace: 0, heading: 0, forecast: 0 };
const sum = (percents: readonly Percent[]): Percent => tenth(percents.reduce((total, percent) => total + percent, 0));

/** How every week is divided, with what follows from it: as it is, or as a change would make it. */
export function divisionView({ now, measured, corrections, standing, covers }: Drawn): View {
  const { division } = standing;
  const { pools, models } = measured;
  const limits = pools.map(({ limit }) => limit);
  const weekly = pools.filter(({ limit }) => kindOf(limit) === "weekly");
  const short = pools.filter(({ limit }) => kindOf(limit) === "short");
  const others = pools.filter((pool) => kindOf(pool.limit) === "other" || (short.includes(pool) && !weekly.some(({ limit }) => isShortOf(pool.limit, limit))));
  const ids = inOrder(division);

  const views = weekly.map((pool) => {
    const stands = standing.pools.get(pool.id)!;
    const present = pool.state?.present ?? null;
    const { outside, before, notDivided } = partsOf(pool.state, present, stands.used);
    // All parts are rounded together, so that what a page shows adds up as well.
    const rounded = roundedParts(stands.used ?? 0, [...ids.map((id) => stands.slices.get(id)!.used), outside ?? 0, before, notDivided]);
    const [shownOutside, shownBefore, shownNotDivided] = rounded.slice(ids.length);
    const slices = new Map(ids.map((id, index) => [id, sliceView(standing, stands, id, rounded[index]!, present === null ? null : elapsed(present, now))]));
    const { forecast, reserve } = stands;
    const view: PoolView = {
      id: pool.id,
      provider: pool.limit.provider,
      name: nameOf(pool.limit),
      window: pool.limit.window,
      used: tenthOrNull(stands.used),
      estimated: pool.state?.estimated ?? false,
      "read-at": timeOrNull(pool.state?.readAt ?? null),
      "began-at": timeOrNull(present?.start ?? null),
      "resets-at": timeOrNull(present?.resetsAt ?? null),
      "even-pace": present === null ? null : tenth((100 - reserve) * elapsed(present, now)),
      forecast: tenthOrNull(forecast?.pool.forecast ?? null),
      "above-reserve": forecast === null ? null : tenth(100 - reserve - forecast.pool.forecast),
      "reaches-reserve-at": timeOrNull(forecast === null ? null : poolReaches(forecast, 100 - reserve)),
      outside: outside === null ? null : shownOutside!,
      "before-measuring": shownBefore!,
      "not-divided": shownNotDivided!,
      short: short.filter(({ limit }) => isShortOf(limit, pool.limit)).map(windowView),
      promotion: null,
      "is-new": stands.isNew,
      "has-models": models.some(({ provider, model }) => provider === pool.limit.provider && drawsOn(pool.limit, model, limits, corrections)),
    };
    return { id: pool.id, view, slices };
  });

  const bounds = (target: ShareTarget, pool: PoolId | null): { readonly least: Percent; readonly most: Percent } => boundsOf(division, target, pool);
  const differs = (target: ShareTarget, pool: PoolId): boolean => sharesOf(division, target)?.only.has(pool) ?? false;
  return {
    pools: views.map(({ view }) => view),
    "other-windows": others.map((pool) => ({ ...windowView(pool), name: `${providerName(pool.limit.provider)} ${windowNameOf(pool.limit)}` })),
    budgets: ids.map((id): Budget => {
      const target = { kind: "budget", budget: id } as const;
      const isLeft = id === UNASSIGNED;
      const epics = isLeft ? [] : epicsOf(division, id);
      return {
        id,
        name: isLeft ? "Unassigned" : division.budgets.get(id)!.name,
        product: productOf(division, id),
        share: shareOn(division, id, null),
        ...(isLeft ? { least: null, most: null } : bounds(target, null)),
        "share-beside-epics": sliceOn(division, id, null),
        lends: true,
        covers: [...covers].filter(([, budget]) => budget === id).map(([key]) => sourceOf(key)),
        estimate: null,
        pools: views.map(({ id: pool, slices }): BudgetOnPool => {
          const all = [id, ...epics].map((one) => slices.get(one)!);
          return {
            pool,
            share: shareOn(division, id, pool),
            differs: differs(target, pool),
            ...(isLeft ? { least: null, most: null } : bounds(target, pool)),
            used: sum(all.map(({ used }) => used)),
            forecast: all[0]!.forecast === null ? null : sum(all.map(({ forecast }) => forecast!)),
            own: all[0]!,
          };
        }),
      };
    }),
    reserve: {
      share: division.reserve.share,
      ...bounds(RESERVE, null),
      pools: views.map(({ id: pool }) => {
        const { reserve, reserveLeft } = standing.pools.get(pool)!;
        return { pool, share: reserve, differs: differs(RESERVE, pool), ...bounds(RESERVE, pool), left: tenthOrNull(reserveLeft) };
      }),
    },
    caps: [...division.caps.keys()].map((type) => {
      const target = { kind: "type-cap", "work-type": type } as const;
      return {
        "work-type": type,
        share: shareOf(division, target, null)!,
        ...bounds(target, null),
        pools: views.map(({ id: pool }) => ({ pool, share: shareOf(division, target, pool)!, differs: differs(target, pool), ...bounds(target, pool), used: tenth(standing.pools.get(pool)!.types.get(type)?.used ?? 0), ...capGateOf(standing, type, pool) })),
      };
    }),
  };
}

/** What a budget has of a pool beside its epics, and how it stands there. */
function sliceView(standing: Standing, { id: pool, slices, forecast }: PoolNow, budget: BudgetId, used: Percent, passed: number | null): Slice {
  const { share } = slices.get(budget)!;
  const course = forecast === null ? null : (forecast.budgets.get(budget) ?? NONE);
  const { state, reasons, reopens } = gateOf(standing, budget, pool);
  return {
    share,
    used,
    line: passed === null ? null : tenth(share * passed),
    forecast: tenthOrNull(course?.forecast ?? null),
    leaves: course === null ? null : tenth(Math.max(0, share - course.forecast)),
    state,
    reasons,
    reopens,
    // A rounded reading can put a budget that is on its line a little past it.
    "runs-out-at": timeOrNull(course === null || course.heading <= share + 1 ? null : reaches(course, share, forecast!)),
    loan: null,
    lent: 0,
    "back-from-reserve": 0,
  };
}

function windowView({ id, limit, state, latest }: Pool): Window {
  return { id, name: windowNameOf(limit), used: tenthOrNull(state === null ? (latest?.used ?? null) : state.used), "resets-at": timeOrNull(state === null ? (latest?.resetsAt ?? null) : (state.present?.resetsAt ?? null)) };
}

/** What a pool's use is made of beside the charges. The use of a week that has not begun is nobody's. */
function partsOf(state: PoolState | null, present: MeasuredPeriod | null, used: number | null): { readonly outside: number | null; readonly before: number; readonly notDivided: number } {
  if (used === null) return { outside: null, before: 0, notDivided: 0 };
  if (state === null || present === null) return { outside: 0, before: 0, notDivided: used };
  return { outside: present.outside, before: present.before, notDivided: state.notDivided };
}
