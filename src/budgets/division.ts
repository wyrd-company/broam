import type { BudgetId, Effect, Owner, PoolId, Share, ShareLimit, ShareTarget, WorkType } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";

/** One share of every weekly pool, and another on some of them. */
export interface Shares {
  readonly share: Share;
  readonly only: ReadonlyMap<PoolId, Share>;
}

/** How every week is divided. What no budget and not the reserve has is Unassigned's. */
export interface Division {
  readonly reserve: Shares;
  readonly budgets: ReadonlyMap<BudgetId, Shares & { readonly name: string }>;
  /** The budget that covers each work type, where one does. */
  readonly types: ReadonlyMap<WorkType, BudgetId>;
  /**
   * The limits by type of work that were set before 0.2.0, each until a person ends it: a second limit on use that
   * budgets already count, so nothing is taken from anything for one. One that was set for some pools alone has 100 for
   * the others.
   */
  readonly caps: ReadonlyMap<WorkType, Shares>;
  /** The budgets that a person set to keep their share. Every other lends what it is not on course to use. */
  readonly keeps: ReadonlySet<BudgetId>;
  /** The budgets that a person set to close at their share while others would lend. */
  readonly neverBorrows: ReadonlySet<BudgetId>;
  /** The epics that are finished. None has a budget. */
  readonly finished: ReadonlySet<Owner>;
  /** The owners whose share went back to Unassigned, each from which interval on. What they were charged before that stays with it. */
  readonly gone: ReadonlyMap<Owner, Seconds>;
}

/** What a share can be set for. */
export type Target = Exclude<ShareTarget, { readonly kind: "type-cap" }>;

export type Note = Omit<Effect["notes"][number], "target"> & { readonly target: Target };
export interface Divided {
  readonly division: Division;
  /** Where a share for every pool comes out otherwise. */
  readonly notes: readonly Note[];
}
/** A share that is not possible, with the most or the least that it can be. */
export interface OutOfBounds {
  readonly code: "share-too-large" | "share-too-small";
  readonly limit: ShareLimit;
}

export const UNASSIGNED = "unassigned";
export const RESERVE = { kind: "reserve" } as const;
/** Before a person has set anything, only the reserve is kept back. */
export const UNDIVIDED: Division = { reserve: { share: 10, only: new Map() }, budgets: new Map(), types: new Map(), caps: new Map(), keeps: new Set(), neverBorrows: new Set(), finished: new Set(), gone: new Map() };

// Shares are tenths of a percent. They are added up as whole tenths, so that nothing is lost and equal shares are equal.
const tenths = (share: Share): number => Math.round(share * 10);
export const roundShare = (share: number): Share => tenths(share) / 10;
const sum = (shares: Iterable<Share>): Share => [...shares].reduce((total, share) => total + tenths(share), 0) / 10;
const less = (from: Share, shares: Iterable<Share>): Share => (tenths(from) - tenths(sum(shares))) / 10;

/** The product whose budget an epic's is taken out of. The epic of a product without one is taken out of Unassigned, like a product. */
export function productOf({ budgets }: Division, id: BudgetId): BudgetId | null {
  const [product, epic] = id.split("/");
  return epic !== undefined && budgets.has(product!) ? product! : null;
}
export const epicsOf = ({ budgets }: Division, product: BudgetId): BudgetId[] => [...budgets.keys()].filter((id) => id.startsWith(`${product}/`));
/** Each product with its epics after it, then the epics whose product has no budget, and Unassigned last. */
export function inOrder(division: Division): BudgetId[] {
  const all = outermost(division);
  return [...all.filter((id) => !id.includes("/")).flatMap((id) => [id, ...epicsOf(division, id)]), ...all.filter((id) => id.includes("/")), UNASSIGNED];
}
const outermost = (division: Division): BudgetId[] => [...division.budgets.keys()].filter((id) => productOf(division, id) === null);

/** What says which budget some work falls in. Without a type it is the one that the owner's share went to. */
export interface WorkFor {
  readonly owner: string | null;
  readonly "work-type"?: WorkType | null;
}
/**
 * The budget that some work falls in: the owner's, or else its product's, or else the one that covers its type, or else
 * Unassigned. `interval` is when it was done, or nothing for work that is done now.
 */
export function budgetFor({ budgets, types, gone }: Pick<Division, "budgets" | "types" | "gone">, { owner, "work-type": type = null }: WorkFor, interval: Seconds = Infinity): BudgetId {
  // What covers the type of work that nobody named an owner for is its owner already.
  if (owner === null || owner === UNASSIGNED) return UNASSIGNED;
  if (budgets.has(owner)) return owner;
  const product = owner.split("/")[0]!;
  if (budgets.has(product)) return product;
  if (type === null || [owner, product].some((one) => interval < (gone.get(one) ?? -Infinity))) return UNASSIGNED;
  return types.get(type) ?? UNASSIGNED;
}

const onlyOn = ({ share, only }: Shares, pool: PoolId | null): Share => (pool === null ? undefined : only.get(pool)) ?? share;
export const reserveOn = ({ reserve }: Division, pool: PoolId | null): Share => onlyOn(reserve, pool);
export const capOn = ({ caps }: Division, type: WorkType, pool: PoolId | null): Share | null => (caps.has(type) ? onlyOn(caps.get(type)!, pool) : null);

/** A budget's share of a pool, or with `null` of every pool, that of its epics included. An epic has the same part of its product everywhere, once the epics with an exception there are set aside. */
export function shareOn(division: Division, id: BudgetId, pool: PoolId | null): Share {
  if (id === UNASSIGNED) return less(100, [reserveOn(division, pool), ...outermost(division).map((one) => shareOn(division, one, pool))]);
  const { budgets } = division;
  const budget = budgets.get(id)!;
  const productId = productOf(division, id);
  if (pool === null || productId === null || budget.only.has(pool)) return onlyOn(budget, pool);
  const product = budgets.get(productId)!;
  if (!product.only.has(pool)) return budget.share;
  const apart = epicsOf(division, productId).map((epic) => budgets.get(epic)!).filter(({ only }) => only.has(pool));
  const left = less(product.only.get(pool)!, apart.map(({ only }) => only.get(pool)!));
  const common = less(product.share, apart.map(({ share }) => share));
  return common > 0 ? Math.floor((tenths(budget.share) * tenths(left)) / (tenths(common) * 10)) : 0;
}

/** What a budget has beside its epics. Its own use, gate, line and forecast are about this. */
export const sliceOn = (division: Division, id: BudgetId, pool: PoolId | null): Share => less(shareOn(division, id, pool), id === UNASSIGNED ? [] : epicsOf(division, id).map((epic) => shareOn(division, epic, pool)));

/** The budget that a share is taken from. */
export const takenFrom = (division: Division, target: Target): BudgetId => (target.kind === "budget" ? (productOf(division, target.budget) ?? UNASSIGNED) : UNASSIGNED);

export const sharesOf = ({ reserve, budgets }: Division, target: Target): Shares | null => (target.kind === "reserve" ? reserve : budgets.get(target.budget)) ?? null;
/** What a target has of a pool, or `null` when it has no share at all. */
export function shareOf(division: Division, target: Target, pool: PoolId | null): Share | null {
  if (target.kind === "budget") return target.budget === UNASSIGNED || division.budgets.has(target.budget) ? shareOn(division, target.budget, pool) : null;
  return reserveOn(division, pool);
}

/** All that is there for a target on a pool: what it has, and what the budget that it is taken from has left. */
function roomFor(division: Division, target: Target, pool: PoolId | null): Share {
  const product = target.kind === "budget" ? productOf(division, target.budget) : null;
  const isOther = (id: BudgetId): boolean => target.kind !== "budget" || id !== target.budget;
  if (product !== null) return less(shareOn(division, product, pool), epicsOf(division, product).filter(isOther).map((epic) => shareOn(division, epic, pool)));
  return less(100, [target.kind === "reserve" ? 0 : reserveOn(division, pool), ...outermost(division).filter(isOther).map((id) => shareOn(division, id, pool))]);
}

/** A new budget before it has a share. The epics that its owner has are inside it from then on. */
const including = (division: Division, id: BudgetId, name = ""): Division => (division.budgets.has(id) ? division : { ...division, budgets: new Map(division.budgets).set(id, { name, share: 0, only: new Map() }) });

/** The least and the most that a share can be, also that of a budget to come. A product has at least what its epics have. On one pool that is what they have of their own there, because the others have a part of what the product has. */
export function boundsOf(before: Division, target: Target, pool: PoolId | null): { readonly least: Share; readonly most: Share } {
  const division = target.kind === "budget" ? including(before, target.budget) : before;
  const inside = target.kind === "budget" ? epicsOf(division, target.budget).map((epic) => division.budgets.get(epic)!) : [];
  return { least: sum(inside.map(({ share, only }) => (pool === null ? share : (only.get(pool) ?? 0)))), most: roomFor(division, target, pool) };
}

/** The pools on which something differs. Every other is divided by the common shares, also one that comes later. */
const poolsWithExceptions = ({ reserve, budgets }: Division): PoolId[] => [...new Set([reserve, ...budgets.values()].flatMap(({ only }) => [...only.keys()]))].sort();

function withShares(division: Division, target: Target, shares: Shares): Division {
  if (target.kind === "reserve") return { ...division, reserve: shares };
  return { ...division, budgets: new Map(division.budgets).set(target.budget, { ...division.budgets.get(target.budget)!, ...shares }) };
}
function withOnly(division: Division, target: Target, pool: PoolId, share: Share | null): Division {
  const { share: common, only: before } = sharesOf(division, target)!;
  const only = new Map(before);
  if (share === null) only.delete(pool);
  else only.set(pool, share);
  return withShares(division, target, { share: common, only });
}

/** Has a target with no exception on a pool fit there: never more than there is for it, and for a product never less than its epics have, as far as that is there. */
function fitted(division: Division, target: Target, pool: PoolId): Divided {
  const { share } = sharesOf(division, target)!;
  const isFollowing = target.kind === "budget" && division.budgets.get(productOf(division, target.budget) ?? "")?.only.has(pool);
  if (isFollowing) {
    const there = shareOn(division, target.budget, pool);
    return { division, notes: there === share ? [] : [{ target, pool, kind: "follows", share: there }] };
  }
  const inside = target.kind === "budget" ? sum(epicsOf(division, target.budget).map((epic) => shareOn(division, epic, pool))) : 0;
  const there = Math.min(Math.max(share, inside), roomFor(division, target, pool));
  return there === share ? { division, notes: [] } : { division: withOnly(division, target, pool, there), notes: [{ target, pool, kind: there < share ? "less" : "more", share: there }] };
}

/** Whether every part of every pool is there: nothing is given twice, and no product has less than its epics. */
export const isWhole = (division: Division): boolean =>
  [null, ...poolsWithExceptions(division)].every((pool) => [UNASSIGNED, ...division.budgets.keys()].every((id) => sliceOn(division, id, pool) >= 0));

/**
 * Sets the share of a target for every pool, or with a pool for that one, where `null` gives the common share back.
 * A share for every pool is refused by the common division alone. Where an exception leaves less, the target gets what is left.
 */
export function withShare(division: Division, target: Target, pool: PoolId | null, given: Share | null): Divided | OutOfBounds {
  const share = given === null ? null : roundShare(given);
  if (share !== null) {
    const { least, most } = boundsOf(division, target, pool);
    if (share > most) return { code: "share-too-large", limit: { target, pool, share: most } };
    if (share < least) return { code: "share-too-small", limit: { target, pool, share: least } };
  }
  if (pool !== null) {
    const common = fitted(withOnly(division, target, pool, null), target, pool);
    if (share === null) return common;
    // The same share as everywhere is no exception.
    return common.notes.length === 0 && shareOf(common.division, target, pool) === share ? common : { division: withOnly(division, target, pool, share), notes: [] };
  }
  if (share === null) throw new TypeError("A share for every pool has to be a number.");
  const { only } = sharesOf(division, target)!;
  let next = withShares(division, target, { share, only });
  const notes: Note[] = [...only].filter(([, there]) => there !== share).map(([one, there]) => ({ target, pool: one, kind: "keeps", share: there }));
  for (const one of poolsWithExceptions(division)) {
    if (only.has(one)) continue;
    const there = fitted(next, target, one);
    next = there.division;
    notes.push(...there.notes);
  }
  return { division: next, notes };
}

/** Gives an owner a budget. An epic's is taken out of its product's, and a product's first takes over what its epics have. */
export const withBudget = (division: Division, id: BudgetId, name: string, share: Share): Divided | OutOfBounds => withShare(including(division, id, name), { kind: "budget", budget: id }, null, share);

/** Takes a budget away. Its share goes back to where it was taken from. A product's epics keep on each pool what they have there. */
export function withoutBudget(division: Division, id: BudgetId): Division {
  let next = division;
  for (const pool of division.budgets.get(id)!.only.keys()) {
    for (const epic of epicsOf(division, id)) {
      const there = shareOn(division, epic, pool);
      if (there !== division.budgets.get(epic)!.share) next = withOnly(next, { kind: "budget", budget: epic }, pool, there);
    }
  }
  const [budgets, keeps, neverBorrows] = [new Map(next.budgets), new Set(next.keeps), new Set(next.neverBorrows)];
  budgets.delete(id);
  keeps.delete(id);
  neverBorrows.delete(id);
  return { ...next, budgets, keeps, neverBorrows };
}
