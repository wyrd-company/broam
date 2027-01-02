import type { Borrower } from "./borrowers.ts";
import type { BudgetId, PoolId, Share, WorkType } from "../interface/http-api.generated.ts";
import { expectedKey, type Expected } from "../budgets/waiting.ts";
import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { Claim } from "../turns/types.ts";
import { claimKey } from "./claims.ts";

// Where each budget stands on combined capacity over the last seven days, in US dollars at list price. The background works out
// what was measured, and whoever decides adds what is set aside at that moment.

/** Sums of many small parts do not add up exactly. */
const NOTHING = 1e-9;
/** How close to its share a budget has to be, and how close all of them to the reserve, for a narrowed gate. */
const NARROWS_AT = 0.9;
const NARROWS_WITHIN = 10;
/** What a run is expected to use while nothing says it, in percent of combined capacity. */
const UNKNOWN_RUN = 0.5;
/** What part of a margin that nobody uses a budget lends, so that a quiet weekend does not take all of it. */
const LENDS = 0.5;

/** An active budget. What it used is without what allowances paid. */
export interface BudgetNow {
  readonly id: BudgetId;
  readonly name: string;
  readonly kind: "system" | "ongoing" | "epic";
  readonly share: Share;
  readonly lends: boolean;
  readonly borrows: boolean;
  /** What counts against its share: what was used before a cut that spares it counts less. */
  readonly spent: number;
  /** The same without that. Everything about all budgets together goes by this. */
  readonly real: number;
  /** What its held threads and waiting starts are expected to use. */
  readonly waiting: number;
  /** What an epic still takes of its bet, which it does not lend. */
  readonly heldBack: number;
  /** What others borrowed of it, and what it had back from the reserve. */
  readonly lent: number;
  readonly returned: number;
  /** When enough has aged out for its share to have room, if nothing more is used. `null` while it has room, and when that is never. */
  readonly opensAt: Seconds | null;
}
/** A sub-slice, which is a second limit on what its budget counts already. `share` is in percent of that. */
export interface PartNow extends Pick<BudgetNow, "id" | "name" | "share" | "spent" | "opensAt"> {
  readonly parent: BudgetId;
}

export interface Combined {
  /** What all provider weeks that are known take together, in US dollars for seven days. `null` while none is, and then no budget closes. */
  readonly capacity: number | null;
  readonly unlearned: readonly PoolId[];
  /** What one percent of each week takes, in US dollars. */
  readonly rates: ReadonlyMap<PoolId, number>;
  /** In percent of combined capacity, and of each provider week. */
  readonly reserve: Share;
  /** Whether something without a price is in it at an average one. */
  readonly isEstimated: boolean;
  /** In the order of a page, Unassigned last. */
  readonly budgets: ReadonlyMap<BudgetId, BudgetNow>;
  readonly parts: ReadonlyMap<BudgetId, PartNow>;
  /** What all budgets used, those that were closed since included. */
  readonly used: number;
  readonly borrower: Borrower | null;
  /** What each run that set something aside was measured to use since. */
  readonly charged: ReadonlyMap<string, number>;
  /** What a run is expected to use, by its type of work and model. */
  readonly expected: Expected;
  /** What can be used of each independent week now without counting against a budget. */
  readonly windfalls: ReadonlyMap<PoolId, { readonly expiring: number; readonly refill: number }>;
  /** Where the paths of Broam 0.2 lead. */
  readonly paths: ReadonlyMap<string, BudgetId>;
}
export const NOT_COMBINED: Combined = { capacity: null, unlearned: [], rates: new Map(), reserve: 10, isEstimated: false, budgets: new Map(), parts: new Map(), used: 0, borrower: null, charged: new Map(), expected: new Map(), windfalls: new Map(), paths: new Map() };

/** What a run is expected to use, in US dollars, or `null` while nobody knows what capacity there is. */
export const expectedUsd = ({ expected, capacity }: Pick<Combined, "expected" | "capacity">, type: WorkType | null, model: string | null): number | null =>
  expected.get(expectedKey(type, model)) ?? (capacity === null ? null : (UNKNOWN_RUN / 100) * capacity);

/** What a claim still sets aside: what its run was expected to use without what it was measured to use. */
export const remainsOf = (claim: Claim, { charged }: Pick<Combined, "charged">): number => Math.max(0, (claim.usd ?? 0) - (charged.get(claimKey(claim)) ?? 0));

/** What is set aside now, by budget. What is to come out of a ready release is no budget's. */
function liveBy(combined: Combined, claims: readonly Claim[], isOwn: (claim: Claim) => boolean): { readonly by: ReadonlyMap<BudgetId, number>; readonly all: number } {
  const by = new Map<BudgetId, number>();
  let all = 0;
  for (const claim of claims) {
    if (claim.release != null || isOwn(claim)) continue;
    const usd = remainsOf(claim, combined);
    const budget = combined.budgets.has(claim.budget) ? claim.budget : UNASSIGNED_BUDGET;
    by.set(budget, (by.get(budget) ?? 0) + usd);
    all += usd;
  }
  return { by, all };
}

export const allowanceOf = ({ capacity }: Pick<Combined, "capacity">, { share }: Pick<BudgetNow, "share">): number | null => (capacity === null ? null : (share / 100) * capacity);

/** Every budget at one moment, with what is set aside. */
export class Stand {
  readonly #combined: Combined;
  readonly #live: ReturnType<typeof liveBy>;
  readonly #slices = new Map<BudgetId, number>();

  /** `isOwn` says what is not counted, because whoever asks set it aside itself. */
  constructor(combined: Combined, claims: readonly Claim[], isOwn: (claim: Claim) => boolean = () => false) {
    this.#combined = combined;
    this.#live = liveBy(combined, claims, isOwn);
    for (const claim of claims) if (claim.slice != null && claim.release == null && !isOwn(claim)) this.#slices.set(claim.slice, (this.#slices.get(claim.slice) ?? 0) + remainsOf(claim, combined));
  }

  #budget = (id: BudgetId): BudgetNow | undefined => this.#combined.budgets.get(id) ?? this.#combined.budgets.get(UNASSIGNED_BUDGET);
  liveOf = (id: BudgetId): number => this.#live.by.get(id) ?? 0;
  /** What counts against a share now. */
  spentOf = (id: BudgetId): number => (this.#budget(id)?.spent ?? 0) + this.liveOf(id);
  allowanceOf = (id: BudgetId): number | null => {
    const budget = this.#budget(id);
    return budget === undefined ? null : allowanceOf(this.#combined, budget);
  };
  /** What a budget has borrowed. */
  loanOf = (id: BudgetId): number => {
    const [budget, allowance] = [this.#budget(id), this.allowanceOf(id)];
    return budget === undefined || allowance === null ? 0 : Math.max(0, budget.real + this.liveOf(id) - allowance);
  };
  get loans(): number {
    return [...this.#combined.budgets.keys()].reduce((sum, id) => sum + this.loanOf(id), 0);
  }

  /** What each budget leaves for others now. */
  spareOf = (id: BudgetId): number => {
    const [budget, allowance] = [this.#budget(id), this.allowanceOf(id)];
    return budget === undefined || allowance === null || !budget.lends ? 0 : Math.max(0, allowance - this.spentOf(id) - budget.waiting - budget.heldBack) * LENDS;
  };
  /** What can be borrowed now, by whichever budget has its turn. */
  get lendable(): number {
    const { capacity, reserve, used, budgets } = this.#combined;
    if (capacity === null) return 0;
    const spare = [...budgets.keys()].reduce((sum, id) => sum + this.spareOf(id), 0);
    return Math.max(0, Math.min(spare - this.loans, capacity * (1 - reserve / 100) - used - this.#live.all));
  }

  /** Whether a budget has used its share. None has while nobody knows what there is. */
  isUsedUp(id: BudgetId): boolean {
    const allowance = this.allowanceOf(id);
    return allowance !== null && this.spentOf(id) >= allowance - NOTHING;
  }
  mayBorrow(id: BudgetId): boolean {
    const budget = this.#budget(id);
    return budget !== undefined && budget.borrows && budget.share > 0;
  }
  /** Whether work of a budget can begin on what it has or can borrow. What was admitted had its budget's turn to borrow then, which is over once all is set aside. */
  isOpen(id: BudgetId, isAdmitted = false): boolean {
    return !this.isUsedUp(id) || (this.mayBorrow(id) && (isAdmitted || this.#combined.borrower?.budget === id) && this.lendable > NOTHING);
  }
  /** Whether a budget goes on with one automated run at a time: it is close to its share while all of them together are close to the reserve. */
  isNarrowed(id: BudgetId): boolean {
    const { capacity, reserve, used } = this.#combined;
    const allowance = this.allowanceOf(id);
    return capacity !== null && allowance !== null && used + this.#live.all >= (1 - (reserve + NARROWS_WITHIN) / 100) * capacity - NOTHING && this.spentOf(id) >= NARROWS_AT * allowance - NOTHING && this.isOpen(id);
  }
  /** What a budget has left before it closes: of its share, or else what it can borrow now. `null` while nobody knows. */
  leftOf(id: BudgetId): number | null {
    const allowance = this.allowanceOf(id);
    if (allowance === null) return null;
    return this.isUsedUp(id) ? (this.isOpen(id) ? this.lendable : 0) : allowance - this.spentOf(id);
  }

  /** Whether a sub-slice has used its part of its budget. */
  isPartUsedUp(id: BudgetId): boolean {
    const part = this.#combined.parts.get(id);
    const allowance = part === undefined ? null : this.allowanceOf(part.parent);
    return part !== undefined && allowance !== null && part.spent + (this.#slices.get(id) ?? 0) >= (part.share / 100) * allowance - NOTHING;
  }

  /**
   * What a budget may take from a provider's reserve, because others used what it had: what they borrowed of it, or for one
   * that never lends what all of them have borrowed. It is never more than what is left of its share, and what it took counts
   * in both, so that it gets less by as much as it uses.
   */
  returningOf(id: BudgetId): number {
    const [budget, allowance] = [this.#budget(id), this.allowanceOf(id)];
    if (budget === undefined || allowance === null) return 0;
    const due = budget.lends ? budget.lent : this.loans;
    return Math.max(0, Math.min(due - budget.returned, allowance - this.spentOf(id) - budget.returned));
  }
}
