import type { Attributions } from "../labels/attribution.ts";
import type { BudgetId, KnownProvider } from "../interface/http-api.generated.ts";
import { INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { Books, CountedInterval, Payment, Spared, Spent, StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { lastShare, living, passedOn } from "./catalog.ts";

// What each budget used of combined capacity in the last seven days.

/** What one conversation used in one interval, with what it counts for. */
export interface Use extends Pick<Spent, "interval" | "provider" | "client" | "session" | "model"> {
  readonly workspace: string | null;
  readonly thread: string | null;
  readonly budget: BudgetId;
  readonly slice: BudgetId | null;
  readonly usd: number;
  /** What allowances paid of it, which never counts against a share, also not once they are over. */
  readonly paid: number;
  /** What of that came back from the reserve. */
  readonly returned: number;
  readonly isEstimated: boolean;
}
export const ordinaryUsd = ({ usd, paid }: Pick<Use, "usd" | "paid">): number => Math.max(0, usd - paid);
type Conversation = Pick<Spent, "interval" | "provider" | "client" | "session" | "model">;
export const keyOfUse = ({ interval, provider, client, session, model }: Conversation): string => JSON.stringify([interval, provider, client, session, model]);

/** Keeps what was used in the last days, so that a pass reads only what came since the one before it. */
export class Spending {
  readonly #store: Pick<Store, "books" | "state" | "accountOf">;
  #kept: { readonly state: string; readonly from: Seconds; readonly until: Seconds; readonly rows: readonly Spent[] } | undefined;

  constructor(store: Pick<Store, "books" | "state" | "accountOf">) {
    this.#store = store;
  }

  /** Everything from one time until another. A request without a price costs what the others of its provider do on average. */
  rows(from: Seconds, until: Seconds): { readonly rows: readonly Spent[]; readonly usdOf: (row: Spent) => number } {
    const { books } = this.#store;
    // Whose something was can be filled in later, and another account can be measured by now.
    const state = JSON.stringify([...(["claude", "codex", "antigravity"] as const).map((provider) => this.#store.accountOf(provider)), this.#store.state("filled-in"), this.#store.state("intervals-from")]);
    const before = this.#kept;
    const goesOn = before !== undefined && before.state === state && before.from <= from && before.until <= until;
    const rows = goesOn ? [...before.rows.filter(({ interval }) => interval >= from), ...books.spent(Math.max(before.until, from), until)] : books.spent(from, until);
    this.#kept = { state, from, until, rows };
    const sums = new Map<KnownProvider, { price: number; tokens: number }>();
    for (const { provider, price, tokens, unpriced } of rows) {
      const sum = sums.getOrInsertComputed(provider, () => ({ price: 0, tokens: 0 }));
      sum.price += price;
      sum.tokens += tokens - unpriced;
    }
    return { rows, usdOf: ({ provider, price, unpriced }) => price + (unpriced === 0 ? 0 : unpriced * (sums.get(provider)!.tokens > 0 ? sums.get(provider)!.price / sums.get(provider)!.tokens : 0)) };
  }
}

/** Says what each use counts for and what allowances paid of it. */
export function usesOf({ rows, usdOf }: ReturnType<Spending["rows"]>, payments: readonly Payment[], by: Attributions, threadOf: (use: Pick<Spent, "workspace" | "session">) => { readonly workspace: string | null; readonly thread: string | null }): Use[] {
  const paid = new Map<string, { paid: number; returned: number }>();
  for (const one of payments) {
    const sum = paid.getOrInsertComputed(keyOfUse(one), () => ({ paid: 0, returned: 0 }));
    sum.paid += one.usd;
    if (one.kind === "returning") sum.returned += one.usd;
  }
  return rows.map((row) => {
    const { workspace, thread } = threadOf(row);
    const { budget, slice } = by.of(workspace, thread, row.interval);
    const { interval, provider, client, session, model } = row;
    const usd = usdOf(row);
    const own = paid.size === 0 ? undefined : paid.get(keyOfUse(row));
    return { interval, provider, client, session, model, workspace, thread, budget: budget.id, slice: slice?.id ?? null, usd, paid: Math.min(own?.paid ?? 0, usd), returned: own?.returned ?? 0, isEstimated: row.unpriced > 0 };
  });
}

/** How much of what was used in an interval counts against a budget's share, from 0 to 1, by the cuts that spare it and the shares that it had. */
export type ScaleOf = (budget: BudgetId, interval: Seconds) => number;
export function scales(cuts: readonly Spared[], shares: ReturnType<Books["shares"]>, now: ReadonlyMap<BudgetId, number>): ScaleOf {
  const [cutsOf, sharesOf] = [Map.groupBy(cuts, ({ budget }) => budget), Map.groupBy(shares, ({ budget }) => budget)];
  return (budget, interval) => {
    const end = interval + INTERVAL;
    const own = cutsOf.get(budget)?.filter(({ at }) => at > end) ?? [];
    if (own.length === 0) return 1;
    const history = sharesOf.get(budget) ?? [];
    const then = (history.findLast(({ at }) => at <= end) ?? history[0])?.share ?? 0;
    const counts = Math.max(Math.min(...own.map(({ share }) => share)), now.get(budget) ?? 0);
    return then > 0 ? Math.min(1, counts / then) : 1;
  };
}

/** What one budget used in the last seven days. */
export interface Rolled {
  readonly spent: number;
  readonly real: number;
  readonly returned: number;
  /** What counts of each interval, in order, for when it ages out. */
  readonly byInterval: ReadonlyMap<Seconds, number>;
}
const NONE: Rolled = { spent: 0, real: 0, returned: 0, byInterval: new Map() };

export interface RolledAll {
  /** By the budget or the sub-slice. What closed budgets used counts in Unassigned as far as their share went there. */
  readonly of: (id: BudgetId) => Rolled;
  readonly used: number;
  readonly isEstimated: boolean;
}

/** Adds up what was used from seven days before a time on. */
export function rolledAt(uses: readonly Use[], { books, budgets, capacity, at, scaleOf }: { readonly books: Books; readonly budgets: readonly StoredBudget[]; readonly capacity: number | null; readonly at: Seconds; readonly scaleOf: ScaleOf }): RolledAll {
  const sums = new Map<BudgetId, { spent: number; real: number; returned: number; byInterval: Map<Seconds, number> }>();
  let [used, isEstimated] = [0, false];
  for (const use of uses) {
    if (use.interval < at - WEEK || use.interval >= at) continue;
    const ordinary = ordinaryUsd(use);
    used += ordinary;
    isEstimated ||= use.isEstimated;
    const counts = ordinary * scaleOf(use.budget, use.interval);
    for (const id of use.slice === null ? [use.budget] : [use.budget, use.slice]) {
      const sum = sums.getOrInsertComputed(id, () => ({ spent: 0, real: 0, returned: 0, byInterval: new Map() }));
      sum.spent += counts;
      sum.real += ordinary;
      sum.returned += use.returned;
      sum.byInterval.set(use.interval, (sum.byInterval.get(use.interval) ?? 0) + counts);
    }
  }
  const unassigned = sums.getOrInsertComputed(UNASSIGNED_BUDGET, () => ({ spent: 0, real: 0, returned: 0, byInterval: new Map() }));
  for (const budget of budgets) {
    const own = budget.status === "closed" && budget.parent === null ? sums.get(budget.id) : undefined;
    if (own === undefined || own.real === 0) continue;
    const part = passedOn({ spent7d: own.real, share: lastShare(books, budget), capacity }) / own.real;
    unassigned.spent += own.real * part;
    unassigned.real += own.real * part;
    for (const [interval, usd] of own.byInterval) unassigned.byInterval.set(interval, (unassigned.byInterval.get(interval) ?? 0) + usd * part);
  }
  return { of: (id) => sums.get(id) ?? NONE, used, isEstimated };
}

/** When enough of what was used is more than seven days old for the rest to be below an amount, or `null` when it is already, or never. */
export function agesBelow({ byInterval }: Pick<Rolled, "byInterval">, allowance: number, live: number): Seconds | null {
  let left = live + [...byInterval.values()].reduce((sum, usd) => sum + usd, 0);
  if (left < allowance || live >= allowance) return null;
  for (const [interval, usd] of [...byInterval].sort(([one], [other]) => one - other)) {
    left -= usd;
    if (left < allowance - 1e-9) return interval + WEEK + 1;
  }
  return null;
}

/** What others borrowed of each budget from one time until another, with what a merged one lent counted for the one that it became a part of. */
export function lentIn(counted: readonly CountedInterval[], from: Seconds, to: Seconds, budgets: readonly StoredBudget[]): Map<BudgetId, number> {
  const byId = new Map(budgets.map((one) => [one.id, one]));
  const sums = new Map<BudgetId, number>();
  for (const { start, lent } of counted) {
    if (start < from || start >= to) continue;
    for (const [id, usd] of Object.entries(lent)) {
      const of = living(id, (one) => byId.get(one))?.id ?? id;
      sums.set(of, (sums.get(of) ?? 0) + usd);
    }
  }
  return sums;
}
