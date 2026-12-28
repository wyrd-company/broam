import type { Budgets } from "../budgets/budgets.ts";
import { budgetFor, capOn, reserveOn, sliceOn, UNASSIGNED, type Division } from "../budgets/division.ts";
import { pay, reserveLeft } from "../budgets/payments.ts";
import type { BudgetId, PoolId, Share, WorkType } from "../interface/http-api.generated.ts";
import type { History, Labels, Purpose } from "../labels/labels.ts";
import { forecastOf, type Forecast } from "../pools/forecast.ts";
import { kindOf, type LimitKind } from "../pools/limits.ts";
import type { Charge } from "../pools/measure.ts";
import type { Measured, Pools, WhoseOf } from "../pools/pools.ts";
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
  /** Whether a person has set a share, a type cap or the reserve. Until then nothing is blocked. */
  readonly isLimited: boolean;
  readonly division: Division;
  readonly pools: ReadonlyMap<PoolId, PoolNow>;
  /** Whose a charge of a pool's present period is, and what it was for. */
  readonly workOf: (pool: PoolId, charge: Work) => ReturnType<WhoseOf> & { readonly purpose: Purpose };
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
  const workOf: Standing["workOf"] = (pool, charge) => {
    const who = whoseOf(charge);
    return { ...who, purpose: history.at(pool, who, charge.interval, null) };
  };
  const pools = measured.pools.map(({ id, limit, state, latest, previous, firstReadAt }): PoolNow => {
    const kind = kindOf(limit);
    const used = state === null ? (latest?.used ?? null) : state.used;
    const resetsAt = state?.present?.resetsAt ?? null;
    const isNew = limitedSince !== null && firstReadAt !== null && firstReadAt > limitedSince;
    if (kind !== "weekly") return { id, limit, kind, used, resetsAt, reserve: 0, reserveLeft: null, slices: new Map(), types: new Map(), forecast: null, isNew };

    const purposes = new Map<Work, Purpose>();
    const purposeOf = (charge: Work): Purpose => purposes.getOrInsertComputed(charge, () => workOf(id, charge).purpose);
    const budgetOf = (charge: Work, { end }: { readonly end: Seconds | null } = { end: null }): BudgetId => budgetFor(division, end === null ? purposeOf(charge).owner : history.at(id, whoseOf(charge), charge.interval, end).owner);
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
  return { at: measured.at, isLimited, division, pools: new Map(pools.map((pool) => [pool.id, pool])), workOf };
}

/** Whether nothing is left of a weekly pool but its reserve, or what of that is not drawn yet. */
export const isDownToReserve = ({ used, reserveLeft: left }: Pick<PoolNow, "used" | "reserveLeft">): boolean => used !== null && left !== null && used >= 100 - left - NEARLY;

interface Parts {
  readonly pools: Pick<Pools, "latest">;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly whoseOf: () => WhoseOf;
}

/** Keeps where everything stands, so that nobody who answers or decides has to work it out. */
export class Standings {
  readonly #parts: Parts;
  #now: Standing;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#now = this.work();
  }

  get now(): Standing {
    return this.#now;
  }

  /** Works it out again, after a pass or a change. */
  refresh(): void {
    this.#now = this.work();
  }

  /** Works it out from what is set at this moment, and keeps nothing. */
  work(): Standing {
    const { pools, budgets, labels, whoseOf } = this.#parts;
    return standingOf({ measured: pools.latest, limitedSince: budgets.limitedSince(), division: budgets.now().division, history: labels.history(), whoseOf: whoseOf() });
  }
}
