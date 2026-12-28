import type { Budgets } from "../budgets/budgets.ts";
import { budgetFor, capOn, reserveOn, sliceOn, UNASSIGNED, type Division } from "../budgets/division.ts";
import { pay, reserveLeft } from "../budgets/payments.ts";
import type { BudgetId, PoolId, Share, WorkType } from "../interface/http-api.generated.ts";
import type { History, Labels, Purpose } from "../labels/labels.ts";
import { forecastOf, type Forecast } from "../pools/forecast.ts";
import { kindOf, type LimitKind } from "../pools/limits.ts";
import type { Charge } from "../pools/measure.ts";
import type { Measured, Pool, Pools, WhoseOf } from "../pools/pools.ts";
import type { Limit, Seconds } from "../pools/types.ts";

/** What a budget has of a weekly pool beside its epics, and what it used of that. */
export interface SliceNow {
  readonly share: Share;
  /** Everything charged to it. */
  readonly used: number;
  /** The part that its share and loans paid. Its gate is about this alone. */
  readonly ordinary: number;
}

export interface PoolNow {
  readonly id: PoolId;
  readonly limit: Limit;
  readonly kind: LimitKind;
  /** `null` while nothing is known of it. */
  readonly used: number | null;
  /** `null` for a pool whose period has not begun, or that has none. It blocks nothing. */
  readonly resetsAt: Seconds | null;
  readonly reserve: Share;
  /** What is really left of the reserve, or `null` while the pool's use is not known. */
  readonly reserveLeft: number | null;
  /** Every budget, with Unassigned. Empty for a pool that is not weekly. */
  readonly slices: ReadonlyMap<BudgetId, SliceNow>;
  /** What each work type that was used or has a cap used, with its cap. */
  readonly types: ReadonlyMap<WorkType, { readonly cap: Share | null; readonly used: number }>;
  readonly forecast: Forecast | null;
  /** Whether it was read for the first time in this period, after a person had divided the week. */
  readonly isNew: boolean;
}

/** What says whose a charge is and when it was made. */
type Work = Pick<Charge, "workspace" | "session" | "interval">;

/** Everything that a decision depends on, at one time. It is worked out after each pass and each change, and whoever decides or answers reads it. */
export interface Standing {
  readonly at: Seconds;
  /** What it was worked out from. */
  readonly measured: Measured;
  /** Whether a person has set a share, a type cap or the reserve. Until then nothing is blocked. */
  readonly isLimited: boolean;
  readonly division: Division;
  readonly pools: ReadonlyMap<PoolId, PoolNow>;
  /** Whose a charge is, and what it was for, by what budgets cover now. */
  readonly workOf: (charge: Work) => ReturnType<WhoseOf> & { readonly purpose: Purpose };
}

export interface Known {
  readonly measured: Measured;
  /** Since when people have set limits, or `null`. */
  readonly limitedSince: Seconds | null;
  readonly division: Division;
  readonly history: History;
  readonly whoseOf: WhoseOf;
}

/** Shares are compared with sums of many small parts. */
const NEARLY = 1e-9;
export const isUsedUp = ({ share, ordinary }: Pick<SliceNow, "share" | "ordinary">): boolean => ordinary >= share - NEARLY;

/** Divides what every pool measured between the budgets, by what the work was for. */
export function standingOf({ measured, limitedSince, division, history, whoseOf }: Known): Standing {
  const isLimited = limitedSince !== null;
  const workOf: Standing["workOf"] = (charge) => {
    const who = whoseOf(charge);
    return { ...who, purpose: history.at(who, charge.interval, null) };
  };
  const pools = measured.pools.map(({ id, limit, state, latest, previous, firstReadAt }): PoolNow => {
    const kind = kindOf(limit);
    const used = state === null ? (latest?.used ?? null) : state.used;
    const resetsAt = state?.present?.resetsAt ?? null;
    const isNew = limitedSince !== null && firstReadAt !== null && firstReadAt > limitedSince;
    if (kind !== "weekly") return { id, limit, kind, used, resetsAt, reserve: 0, reserveLeft: null, slices: new Map(), types: new Map(), forecast: null, isNew };

    const purposes = new Map<Work, Purpose>();
    const purposeOf = (charge: Work): Purpose => purposes.getOrInsertComputed(charge, () => workOf(charge).purpose);
    const budgetOf = (charge: Work): BudgetId => budgetFor(division, purposeOf(charge).owner);
    const charged = new Map<BudgetId, number>();
    const types = new Map<WorkType, number>([...division.caps.keys()].map((type) => [type, 0]));
    for (const charge of state?.present?.charges ?? []) {
      const budget = budgetOf(charge);
      charged.set(budget, (charged.get(budget) ?? 0) + charge.percent);
      const type = purposeOf(charge)["work-type"];
      if (type !== null) types.set(type, (types.get(type) ?? 0) + charge.percent);
    }

    const reserve = reserveOn(division, id);
    // Nothing draws on the reserve yet, and nothing but a share and what goes past it pays for a charge.
    const left = used === null ? null : reserveLeft({ reserve, drawn: 0, used });
    const slices = new Map([...division.budgets.keys(), UNASSIGNED].map((budget) => {
      const share = sliceOn(division, budget, id);
      const paid = pay(charged.get(budget) ?? 0, { share, ordinary: 0 });
      return [budget, { share, used: charged.get(budget) ?? 0, ordinary: paid.share + paid.loan }] as const;
    }));
    const isDown = isDownToReserve({ used, reserveLeft: left });
    const forecast = state === null ? null : forecastOf(state, previous, budgetOf, (budget) => (!isLimited ? Infinity : isDown ? 0 : slices.get(budget)!.share));
    return { id, limit, kind, used, resetsAt, reserve, reserveLeft: left, slices, types: new Map([...types].map(([type, sum]) => [type, { cap: capOn(division, type, id), used: sum }])), forecast, isNew };
  });
  return { at: measured.at, measured, isLimited, division, pools: new Map(pools.map((pool) => [pool.id, pool])), workOf };
}

/** Whether nothing is left of a weekly pool but its reserve, or what of that is not drawn yet. */
export const isDownToReserve = ({ used, reserveLeft: left }: Pick<PoolNow, "used" | "reserveLeft">): boolean => used !== null && left !== null && used >= 100 - left - NEARLY;

/** When a week of a pool ended last, and when the next one that goes on will. */
export function weeksOf({ measured }: Pick<Standing, "measured">): { readonly ended: Seconds | null; readonly ends: Seconds | null } {
  const weekly = measured.pools.filter(({ limit }) => kindOf(limit) === "weekly");
  const [ended, ends] = [weekly.map(({ endedAt }) => endedAt ?? -Infinity), weekly.map(({ state }) => state?.present?.resetsAt ?? Infinity)];
  return { ended: finite(Math.max(...ended)), ends: finite(Math.min(...ends)) };
}
const finite = (time: number): Seconds | null => (Number.isFinite(time) ? time : null);

interface Parts {
  readonly pools: Pick<Pools, "latest">;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly whoseOf: () => WhoseOf;
  readonly clock: () => Seconds;
}

/**
 * What is so once some resets have come, also before the next pass has worked it out. From its advertised reset on a
 * pool's week is over. The new one has not begun until something shows it, and blocks nothing. Whoever decides from a
 * copy of where everything stands needs this too.
 */
export function pastResets<Stands extends Pick<Standing, "pools"> & Partial<Pick<Standing, "measured">>>(standing: Stands, now: Seconds): Stands {
  if (![...standing.pools.values()].some(({ resetsAt }) => resetsAt !== null && resetsAt <= now)) return standing;
  const measured = standing.measured && { ...standing.measured, pools: standing.measured.pools.map((pool): Pool => {
    const { state } = pool;
    if (state === null || state.present === null || state.present.resetsAt > now) return pool;
    return { ...pool, previous: state.present, endedAt: state.present.resetsAt, state: { status: "not-begun", used: 0, estimated: true, readAt: state.readAt, notDivided: 0, present: null } };
  }) };
  const pools = new Map([...standing.pools].map(([id, pool]) => {
    if (pool.resetsAt === null || pool.resetsAt > now) return [id, pool] as const;
    const slices = new Map([...pool.slices].map(([budget, { share }]) => [budget, { share, used: 0, ordinary: 0 }] as const));
    const types = new Map([...pool.types].map(([type, { cap }]) => [type, { cap, used: 0 }] as const));
    return [id, { ...pool, used: 0, resetsAt: null, reserveLeft: pool.reserveLeft === null ? null : reserveLeft({ reserve: pool.reserve, drawn: 0, used: 0 }), slices, types, forecast: null }] as const;
  }));
  return { ...standing, pools, ...(measured && { measured }) };
}

/** Keeps where everything stands, so that nobody who answers or decides has to work it out. */
export class Standings {
  readonly #parts: Parts;
  #now: Standing;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#now = this.work();
  }

  /** Where everything stands at this moment. */
  get now(): Standing {
    return (this.#now = pastResets(this.#now, this.#parts.clock()));
  }

  /** Works it out again, after a pass or a change. */
  refresh(): void {
    this.#now = this.work();
  }

  /** Works it out from what is set at this moment, and keeps nothing. */
  work(): Standing {
    const { pools, budgets, labels, whoseOf, clock } = this.#parts;
    return pastResets(standingOf({ measured: pools.latest, limitedSince: budgets.limitedSince(), division: budgets.now().division, history: labels.history(), whoseOf: whoseOf() }), clock());
  }
}
