import type { BudgetId, OverrideId } from "../interface/v0-2/http-api.generated.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import { poolId, type Limit, type Seconds } from "../pools/types.ts";
import type { PaidBack, SettledCharge, Store } from "../store/store.ts";
import type { Budgets } from "./budgets.ts";
import { budgetFor, type Division } from "./division.ts";
import type { Percents } from "./lending.ts";
import { stoodAt, type StoodAll } from "./settling.ts";

/** What was written down of the loans and allowances on a weekly pool in one period. */
export interface Noted {
  /** What each budget lent as the loans grew. What it has lent now is the present loans, divided by these parts. */
  readonly parts: Percents;
  /** What each budget's allowance as a lender that came back has paid. */
  readonly back: Percents;
  /** What overrides and returning lenders together have drawn from the reserve. */
  readonly drawn: number;
  /** What each override has paid on this pool. */
  readonly overrideUsed: ReadonlyMap<OverrideId, number>;
  /** All allowance payments (overrides, ready releases, returning lenders) of this period. */
  readonly paid: readonly PaidBack[];
}
export const NOTHING_NOTED: Noted = { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] };

interface Known {
  readonly budgets: Pick<Budgets, "now" | "limitedSince">;
  /** What each budget lent of combined capacity in some time, by the path that 0.2 knows it by. */
  readonly lent: (from: Seconds, to: Seconds) => Percents;
}

/**
 * Marks what all allowances paid of some raw charges, each of one interval. Takes every payment of those charges at
 * once and refuses charges that already carry a `paid` part, so partial payment lists can never overwrite each other.
 */
export function withPaid<One extends Charge>(charges: readonly One[], paid: readonly PaidBack[]): readonly One[] {
  if (charges.some((charge) => charge.paid !== undefined)) throw new Error("withPaid takes raw charges and all of their payments at once.");
  if (paid.length === 0) return charges;
  const keyOf = ({ interval, client, session, model }: Pick<Charge, "interval" | "client" | "session" | "model">): string => JSON.stringify([interval, client, session, model]);
  const [parts, extra] = [new Map<string, number>(), new Map<string, number>()];
  for (const one of paid) {
    parts.set(keyOf(one), (parts.get(keyOf(one)) ?? 0) + one.percent);
    if (one.kind === "override") extra.set(keyOf(one), (extra.get(keyOf(one)) ?? 0) + one.percent);
  }
  const intervals = new Set(paid.map(({ interval }) => interval));
  return charges.map((charge) => {
    const part = intervals.has(charge.interval) ? parts.get(keyOf(charge)) : undefined;
    if (part === undefined) return charge;
    const own = extra.get(keyOf(charge));
    return { ...charge, paid: Math.min(part, charge.percent), ...(own === undefined ? {} : { extra: Math.min(own, charge.percent) }) };
  });
}

/** What is known of the loans and allowances on each weekly limit, as the pages of 0.2 and its settled weeks show them. Nothing is decided by it. */
export class Counting {
  readonly #store: Pick<Store, "paidBack">;
  readonly #known: Known;

  constructor(store: Pick<Store, "paidBack">, known: Known) {
    this.#store = store;
    this.#known = known;
  }

  /** What was written down for one period. */
  noted(limit: Limit, { from, to, end }: Pick<MeasuredPeriod, "from" | "to" | "end">): Noted {
    const paid = this.#store.paidBack(limit).filter(({ interval }) => interval >= from && interval < (end ?? Infinity));
    return {
      parts: this.#known.lent(from, end ?? to),
      back: sumsOf(paid.filter(({ kind }) => kind === "returning").map(({ budget, percent }) => [budget, percent])),
      drawn: paid.filter(({ kind }) => kind === "override" || kind === "need" || kind === "returning").reduce((sum, { percent }) => sum + percent, 0),
      overrideUsed: sumsOf(paid.filter(({ kind, allowance }) => kind === "override" && allowance !== null).map(({ allowance, percent }) => [allowance!, percent])),
      paid,
    };
  }

  /** How each budget and the reserve stood at the end of a week that is settled now, from its charges with what each was for and what paid for it. */
  stood(limit: Limit, period: MeasuredPeriod & { readonly charges: readonly SettledCharge[] }): StoodAll {
    const { budgets } = this.#known;
    const { division } = budgets.now();
    const { parts, drawn } = this.noted(limit, period);
    // A budget can have gone since it lent. What it lent is that of the one that has its share.
    return stoodAt(period, { parts: byBudget(division, parts), drawn }, division, poolId(limit), (charge) => budgetFor(division, charge, charge.interval), budgets.limitedSince() !== null);
  }
}

const sumsOf = (parts: Iterable<readonly [BudgetId, number]>): Percents => {
  const sums = new Map<BudgetId, number>();
  for (const [id, part] of parts) sums.set(id, (sums.get(id) ?? 0) + part);
  return sums;
};
/** Has what was written down of a budget that is gone count for the one that has its share and its charges now. */
export const byBudget = (division: Division, parts: Percents): Percents => sumsOf([...parts].map(([id, part]) => [budgetFor(division, { owner: id }), part]));
