import { boundsOf, epicsOf, inOrder, productOf, RESERVE, shareOn, sharesOf, sliceOn, UNASSIGNED, type Division, type Target } from "../budgets/division.ts";
import { isDownToReserve, isUsedUp, leavesUnused, usableOf } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import { remainsOf } from "../decisions/claims.ts";
import { capGateOf, gateOf, openNow } from "../decisions/decisions.ts";
import type { PoolNow, Standing } from "../decisions/standing.ts";
import type { Budget, BudgetId, BudgetOnPool, Loan, Percent, Pool as PoolView, OldLimit, PoolId, Slice, Division as View, Window } from "../interface/http-api.generated.ts";
import { typeName, type Covers } from "../labels/labels.ts";
import { elapsed, poolReaches, reaches, type Course } from "../pools/forecast.ts";
import { drawsOn, insideOf, isShortOf, kindOf, nameOf, providerName, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import { estimateViews } from "./estimates.ts";
import { tenthOrNull, time, timeOrNull } from "./words.ts";

/** Everything that the page's division is made of. */
export interface Drawn {
  readonly now: Seconds;
  readonly corrections: Corrections;
  readonly standing: Standing;
  readonly covers: Covers;
  readonly revision: number;
  /** How many threads of each budget are held. */
  readonly held?: ReadonlyMap<BudgetId, number> | undefined;
}

const NONE: Course = { used: 0, ordinary: 0, pace: 0, heading: 0, forecast: 0 };
const sum = (percents: readonly Percent[]): Percent => tenth(percents.reduce((total, percent) => total + percent, 0));

/** When a weekly pool is forecast to be down to what is left of its reserve, or `null` when it is already, or not before its reset. */
function reachesReserveAt(pool: PoolNow, now: Seconds): Seconds | null {
  if (pool.forecast === null || pool.reserveLeft === null || isDownToReserve(pool)) return null;
  const at = poolReaches(pool.forecast, usableOf(pool.reserveLeft));
  return at === null ? null : Math.max(now, Math.floor(at));
}

/** How every week is divided, with what follows from it: as it is, or as a change would make it. */
export function divisionView(drawn: Drawn, estimates = estimateViews(drawn)): View {
  const { now, corrections, standing, revision, held = new Map<BudgetId, number>() } = drawn;
  const { division, measured } = standing;
  const { pools, models } = measured;
  const limits = pools.map(({ limit }) => limit);
  const weekly = pools.filter(({ limit }) => kindOf(limit) === "weekly");
  const short = pools.filter(({ limit }) => kindOf(limit) === "short");
  const others = pools.filter((pool) => kindOf(pool.limit) === "other" || (short.includes(pool) && !weekly.some(({ limit }) => isShortOf(pool.limit, limit))));
  const ids = inOrder(division);

  const views = weekly.map((pool) => {
    const stands = standing.pools.get(pool.id)!;
    const present = pool.state?.present ?? null;
    const passed = present === null ? null : elapsed({ start: present.start, resetsAt: stands.planUntil! }, now);
    const slices = new Map(ids.map((id) => [id, sliceView(standing, stands, id, passed)]));
    const { forecast, reserve } = stands;
    const providerModels = models.filter(({ provider }) => provider === pool.limit.provider);
    const view: PoolView = {
      id: pool.id,
      provider: pool.limit.provider,
      name: nameOf(pool.limit),
      window: pool.limit.window,
      inside: insideOf(pool.limit, limits, corrections),
      used: tenthOrNull(stands.used),
      estimated: pool.state?.estimated ?? false,
      "read-at": timeOrNull(pool.state?.readAt ?? null),
      "began-at": timeOrNull(present?.start ?? null),
      "resets-at": timeOrNull(present?.resetsAt ?? null),
      "expected-reset": stands.expectedReset === null ? null : { ...stands.expectedReset, at: time(stands.expectedReset.at) },
      "plan-until": timeOrNull(stands.planUntil),
      "even-pace": passed === null ? null : tenth((100 - reserve) * passed),
      forecast: tenthOrNull(forecast?.pool.forecast ?? null),
      "above-reserve": tenthOrNull(leavesUnused(stands)),
      "reaches-reserve-at": timeOrNull(reachesReserveAt(stands, now)),
      outside: stands.shown.outside,
      "before-measuring": stands.shown.before,
      "not-divided": stands.shown.notDivided,
      short: short.filter(({ limit }) => isShortOf(limit, pool.limit)).map(windowView),
      promotion: stands.promotion === null ? null : { factor: stands.promotion.factor, until: time(stands.promotion.until) },
      "is-new": stands.isNew,
      "has-models": drawsOn(pool.limit, null, limits, corrections) || providerModels.length === 0 || providerModels.some(({ model }) => drawsOn(pool.limit, model, limits, corrections)),
    };
    return { id: pool.id, view, slices };
  });

  const bounds = (target: Target, pool: PoolId | null): { readonly least: Percent; readonly most: Percent } => boundsOf(division, target, pool);
  const differs = (target: Target, pool: PoolId): boolean => sharesOf(division, target)?.only.has(pool) ?? false;
  return {
    revision,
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
        lends: !division.keeps.has(id),
        "never-borrows": division.neverBorrows.has(id),
        held: held.get(id) ?? 0,
        estimate: estimates.get(id) ?? null,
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
    caps: [...division.caps].map(([type, { share, only }]) => {
      const bounds = { least: 0, most: 100 };
      return {
        "work-type": type,
        share,
        ...bounds,
        pools: views.map(({ id: pool }) => ({ pool, share: only.get(pool) ?? share, differs: only.has(pool), ...bounds, used: tenth(standing.pools.get(pool)!.types.get(type)?.used ?? 0), ...capGateOf(standing, type, pool) })),
      };
    }),
  };
}

/** The limits by type of work that are left from before 0.2.0, or some of them. One that holds on some pools alone has 100 for the others, and no share for every pool. */
export const oldLimitsOf = (caps: Division["caps"]): OldLimit[] =>
  [...caps].map(([type, { share, only }]) => ({ "work-type": type, name: typeName(type), share: share === 100 && only.size > 0 ? null : share, exceptions: [...only].map(([pool, there]) => ({ pool, share: there })) }));

/** What a budget has of a pool beside its epics, and how it stands there. */
function sliceView(standing: Standing, pool: PoolNow, budget: BudgetId, passed: number | null): Slice {
  const { slices, forecast } = pool;
  const { share, ordinary, back, shown } = slices.get(budget)!;
  const course = forecast === null ? null : (forecast.budgets.get(budget) ?? NONE);
  const { state, reasons, reopens } = gateOf(standing, budget, pool.id);
  return {
    share,
    used: shown.used,
    line: passed === null ? null : tenth(share * passed),
    forecast: tenthOrNull(course?.forecast ?? null),
    leaves: course === null ? null : tenth(Math.max(0, share - course.forecast)),
    state,
    reasons,
    reopens,
    // A rounded reading can put a budget that is on its line a little past it.
    "runs-out-at": timeOrNull(course === null || course.heading - course.used + course.ordinary <= share + 1 ? null : reaches({ used: ordinary, pace: course.pace }, share, forecast!)),
    loan: loanView(standing, pool, budget),
    lent: shown.lent,
    "back-from-reserve": Math.min(shown.lent, tenth(back)),
  };
}

/** What a budget borrows once it has used its share. */
function loanView({ isLimited, claims }: Standing, pool: PoolNow, budget: BudgetId): Loan | null {
  const slice = pool.slices.get(budget)!;
  if (!isLimited || pool.lending === null || !isUsedUp(slice)) return null;
  const open = openNow(pool, { claims }, budget);
  const claimed = claims.reduce((sum, claim) => sum + remainsOf(claim, pool.id, pool.charged), 0);
  return { borrowed: slice.shown.borrowed, from: [...slice.shown.from], "open-now": tenth(open), "by-the-reset": tenth(Math.max(open, slice.byReset - claimed)) };
}

function windowView({ id, limit, state, latest }: Pool): Window {
  return { id, name: windowNameOf(limit), used: tenthOrNull(state === null ? (latest?.used ?? null) : state.used), "resets-at": timeOrNull(state === null ? (latest?.resetsAt ?? null) : (state.present?.resetsAt ?? null)) };
}
