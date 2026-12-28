import { budgetFor, epicsOf, UNASSIGNED } from "../budgets/division.ts";
import { isDownToReserve, isUsedUp } from "../budgets/payments.ts";
import type { Blocker, BudgetId, Gate, KnownProvider, PoolId, Reopening, WorkType } from "../interface/http-api.generated.ts";
import { drawsOn, nameOf, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { Limit, Seconds } from "../pools/types.ts";
import type { PoolNow, Standing } from "./standing.ts";

/** A start or a turn, by what decides whether it may go on. */
export interface Asked {
  /** What the work is for, or `null` when nothing says it. */
  readonly owner: string | null;
  readonly "work-type": WorkType | null;
  readonly provider: KnownProvider;
  readonly model: string | null;
  /** Whether budgets hold its workspace. In one that is only measured, or that has not joined, nothing is blocked. */
  readonly isHeld: boolean;
  /** Whether it is the run of an admitted start whose reservation lives. The room for it is set aside, so its budget does not block it. */
  readonly isReserved?: boolean;
}

export interface Decision {
  /** Everything that blocks it. Nothing does when it is empty. */
  readonly reasons: readonly Blocker[];
  /** When nothing will, or `null` when nothing does. */
  readonly reopens: Reopening | null;
}

/** What a decision reads of where everything stands. */
export type Stands = Omit<Standing, "workOf" | "measured">;

/** How full a short pool is before no more turns begin, so that those in progress can end. */
const NEARLY_FULL = 95;

const tenth = (percent: number): string => `${Math.round(percent * 10) / 10}%`;
/** A pool as a sentence names it, or something of it, such as "Claude", "Claude's week" or "Antigravity's week for other models". */
function its(limit: Limit, what = ""): string {
  const [name, rest] = nameOf(limit).split(", ");
  return `${name}${what === "" ? "" : `'s ${what}`}${rest === undefined ? "" : ` for ${rest}`}`;
}
/** What a page calls a work type, such as "Dependency updates". */
export const typeName = (type: WorkType): string => `${type.charAt(0).toUpperCase()}${type.slice(1)}`.replaceAll("-", " ");
export const budgetName = ({ budgets }: Standing["division"], budget: BudgetId): string => (budget === UNASSIGNED ? "Unassigned" : (budgets.get(budget)?.name ?? budget));

const usedAll = (who: string, share: number, limit: Limit, beside = ""): string => (share === 0 ? `${who} has no share of ${its(limit, "week")}${beside}` : `${who} has used its ${tenth(share)} of ${its(limit, "week")}${beside}`);

type On = PoolNow & { readonly resetsAt: Seconds };
/** Everything that blocks work on one pool, in the order in which a person is told. */
function blockersOn(pool: On, { division }: Stands, budget: BudgetId, isReserved = false): Blocker[] {
  const { id, limit, kind, used, reserve, reserveLeft: left } = pool;
  const found: Blocker[] = [];
  const add = (blocker: Blocker["kind"], text: string): void => void found.push({ kind: blocker, text, pool: id });
  const isFull = used !== null && used >= 100;
  if (kind === "short") {
    if (isFull) add("provider-limit", `${its(limit, `own ${windowNameOf(limit)}`)} is reached`);
    if (used !== null && used >= NEARLY_FULL) add("short-pool", `${its(limit, windowNameOf(limit))} is ${isFull ? "full" : `nearly full, at ${tenth(used)}`}`);
    return found;
  }
  if (isFull) add("provider-limit", `${its(limit, "own limit")} is reached`);
  // Without a reserve, only the provider's own limit is left to stop anything.
  if (reserve > 0 && isDownToReserve(pool)) add("reserve", left === 0 ? `${its(limit, `reserve of ${tenth(reserve)}`)} is used up` : `${its(limit)} is down to its reserve, ${tenth(reserve)}`);
  const slice = pool.slices.get(budget)!;
  if (!isReserved && isUsedUp(slice)) add("budget", usedAll(budgetName(division, budget), slice.share, limit, epicsOf(division, budget).length === 0 ? "" : " beside its epics"));
  return found;
}

function typeBlocker({ id, limit, types }: PoolNow, type: WorkType): Blocker[] {
  const { cap, used } = types.get(type) ?? { cap: null, used: 0 };
  return cap !== null && isUsedUp({ share: cap, ordinary: used }) ? [{ kind: "type-cap", text: usedAll(typeName(type), cap, limit), pool: id }] : [];
}

/** A pool can block when its period has begun, and when it is a week or a short one. */
const canBlock = (pool: PoolNow): pool is On => pool.kind !== "other" && pool.resetsAt !== null;

/** Each blocker clears when its pool resets, so the last of them says when nothing blocks any more. */
function decided(reasons: readonly Blocker[], { pools }: Stands): Decision {
  if (reasons.length === 0) return { reasons, reopens: null };
  return { reasons, reopens: { at: new Date(Math.max(...reasons.map(({ pool }) => pools.get(pool)!.resetsAt!)) * 1000).toISOString().replace(".000Z", "Z"), about: false } };
}

/** The pools that a model draws on. */
export const drawnOn = ({ pools }: Stands, provider: KnownProvider, model: string | null, corrections: Corrections): PoolNow[] => {
  const all = [...pools.values()];
  const limits = all.map(({ limit }) => limit);
  return all.filter(({ limit }) => limit.provider === provider && drawsOn(limit, model, limits, corrections));
};

/**
 * Says what blocks a start or a turn, on every pool that its model draws on, and when nothing will. Nothing else in
 * Broam decides that: gates are what it says of one budget on one pool, and the page, the hook and the composer show it.
 */
export function decide(standing: Stands, { owner, "work-type": type, provider, model, isHeld, isReserved = false }: Asked, corrections: Corrections): Decision {
  if (!standing.isLimited || !isHeld) return { reasons: [], reopens: null };
  const budget = budgetFor(standing.division, owner);
  const reasons = drawnOn(standing, provider, model, corrections).filter(canBlock).flatMap((pool) => [...blockersOn(pool, standing, budget, isReserved), ...(type === null ? [] : typeBlocker(pool, type))]);
  return decided(reasons, standing);
}

/** The gate of a budget on a weekly pool: closed while the pool or the budget blocks the budget's work. */
export function gateOf(standing: Stands, budget: BudgetId, id: PoolId): Gate {
  const pool = standing.pools.get(id)!;
  const { reasons, reopens } = decided(standing.isLimited && canBlock(pool) ? blockersOn(pool, standing, budget) : [], standing);
  return { budget, pool: id, state: reasons.length === 0 ? "open" : "closed", reasons, reopens };
}

/** Whether a type cap blocks its work on a weekly pool, and until when. */
export function capGateOf(standing: Stands, type: WorkType, id: PoolId): { readonly state: "open" | "closed"; readonly reopens: Reopening | null } {
  const pool = standing.pools.get(id)!;
  const { reasons, reopens } = decided(standing.isLimited && canBlock(pool) ? typeBlocker(pool, type) : [], standing);
  return { state: reasons.length === 0 ? "open" : "closed", reopens };
}
