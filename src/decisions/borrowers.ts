import { STEP } from "../budgets/lending.ts";
import { NEARLY } from "../budgets/payments.ts";
import type { BudgetId, PoolId } from "../interface/v0-2/http-api.generated.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { Claim } from "../turns/types.ts";

/** For how long a budget keeps its turn to borrow after the last run that used it, and for how long it has to begin one. The seconds between two turns of a thread give it to nobody else. */
const PAUSE = 5 * MINUTE;

/** The budget whose turn it is to borrow on a pool. */
export interface Borrower {
  readonly budget: BudgetId;
  readonly since: Seconds;
  /** When a run of its last went on a loan there. `null` while none has since it got the turn. */
  readonly usedAt: Seconds | null;
  /** When each joined workspace last ran on a loan under this turn, so removing a workspace drops its five minutes at once. */
  readonly usedBy?: Readonly<Record<string, Seconds>>;
  /** Those that had the turn before this one and did not use it, in that order. They come after the others, until this one has used it. */
  readonly passed: readonly BudgetId[];
}
/** Something that would go on if its budget could borrow on all of these pools, and that nothing else stops. */
export interface Work {
  readonly budget: BudgetId;
  readonly pools: readonly PoolId[];
}
/** What a run on a loan has set aside, with whether that run is known to go on. A claim keeps its room from when it is made, and only a run that goes on keeps the turn. */
type Used = Pick<Claim, "budget" | "parts" | "endedAt"> & { readonly workspace?: string; readonly isRunning: boolean };
interface Lendable {
  readonly id: PoolId;
  /** What can be borrowed, without what runs have claimed. */
  readonly left: number;
  /** The budgets that have used their share, each with what it has borrowed for the size of that. One without a share borrows nothing. */
  readonly waiting: readonly { readonly budget: BudgetId; readonly load: number }[];
}
interface Next {
  readonly turn: Borrower | null;
  /** Whether that one uses it, so that nobody can say when another gets it. */
  readonly isKept: boolean;
  /** The budget that is next. */
  readonly first: BudgetId | null;
}

/**
 * Settles whose turn it is to borrow on each pool. One budget has it at a time, and a budget never keeps others waiting
 * for something that it cannot or does not use:
 *
 * - It keeps its turn until nothing is left, while a run of its is on a loan, and for five minutes after that or after it got the turn for something that waits.
 * - The next is one that has something which would go on at once. Of those, the one that has borrowed least for the size of its share, but one that had the turn and did not use it comes after the others.
 * - It gets the turn on every pool that this needs, or on none, so that no two budgets hold what the other one needs.
 * - When nobody has anything that would go on, the turn stays where it is. When nobody has it, the one that has borrowed least does, so that a person's next message goes ahead.
 */
export function borrowersOf({ pools, works, claims, before, now, joined }: { readonly pools: readonly Lendable[]; readonly works: readonly Work[]; readonly claims: readonly Used[]; readonly before: ReadonlyMap<PoolId, Borrower>; readonly now: Seconds; readonly joined?: ReadonlySet<string> }): ReadonlyMap<PoolId, Next> {
  const active = joined === undefined ? claims : claims.filter(({ workspace }) => workspace === undefined || joined.has(workspace));
  const byId = new Map(pools.map((pool) => [pool.id, pool]));
  const turns = new Map<PoolId, Borrower>();
  for (const { id, left, waiting } of pools) {
    const last = before.get(id);
    if (last === undefined || left <= NEARLY || !waiting.some(({ budget }) => budget === last.budget)) continue;
    const runs = active.filter(({ budget, parts }) => budget === last.budget && parts[id] !== undefined);
    const usedBy: Record<string, Seconds> = {};
    if (last.usedBy !== undefined) {
      for (const [workspace, at] of Object.entries(last.usedBy)) if (joined === undefined || joined.has(workspace)) usedBy[workspace] = at;
    }
    const anon: Seconds[] = [];
    for (const { workspace, endedAt, isRunning } of runs) {
      const at = isRunning ? now : endedAt === null || endedAt < last.since ? null : endedAt;
      if (at === null) continue;
      if (workspace !== undefined) usedBy[workspace] = Math.max(usedBy[workspace] ?? -Infinity, at);
      else anon.push(at);
    }
    const hasWorkspaces = last.usedBy !== undefined || Object.keys(usedBy).length > 0;
    const times = [...Object.values(usedBy), ...anon, ...(last.usedBy === undefined && last.usedAt !== null ? [last.usedAt] : [])];
    const usedAt = times.length === 0 ? null : Math.max(...times);
    turns.set(id, hasWorkspaces ? { ...last, usedAt, usedBy } : { ...last, usedAt });
  }
  const has = (id: PoolId, budget: BudgetId): boolean => turns.get(id)?.budget === budget;
  /** Whether something is about to use a turn: a run that nobody has seen yet, or a thread that goes on with it. */
  const isAboutTo = (id: PoolId, by: BudgetId): boolean =>
    active.some(({ budget, parts, endedAt, isRunning }) => budget === by && parts[id] !== undefined && endedAt === null && !isRunning) || works.some(({ budget, pools: needs }) => budget === by && needs.includes(id) && needs.every((one) => has(one, by)));
  const kept = new Set([...turns].filter(([id, { budget, since, usedAt }]) => now < (usedAt ?? -Infinity) + PAUSE || (now < since + PAUSE && isAboutTo(id, budget))).map(([id]) => id));

  /** Those that had the turn on a pool and did not use it, with the one that has it now. */
  const passedOn = (id: PoolId): readonly BudgetId[] => {
    const turn = turns.get(id);
    return turn === undefined || turn.usedAt !== null ? [] : [...turn.passed.filter((budget) => budget !== turn.budget), turn.budget];
  };
  const canHave = (id: PoolId, budget: BudgetId): boolean => has(id, budget) || (!kept.has(id) && (byId.get(id)?.left ?? 0) >= STEP - NEARLY);
  const give = (id: PoolId, budget: BudgetId): void => void (has(id, budget) || turns.set(id, { budget, since: now, usedAt: null, passed: passedOn(id) }));
  /** The first of some budgets for a pool. */
  const firstOf = ({ id, waiting }: Lendable, among: (budget: BudgetId) => boolean): BudgetId | null => {
    const passed = passedOn(id);
    const order = waiting.filter(({ budget }) => among(budget)).toSorted((one, other) => passed.indexOf(one.budget) - passed.indexOf(other.budget) || one.load - other.load);
    return order[0]?.budget ?? null;
  };

  const isKept = new Set(kept);
  for (const pool of pools) {
    if (kept.has(pool.id)) continue;
    const ready = works.filter((work) => work.pools.includes(pool.id) && work.pools.every((id) => canHave(id, work.budget)));
    const next = firstOf(pool, (budget) => ready.some((work) => work.budget === budget));
    if (next !== null) {
      for (const id of ready.find(({ budget }) => budget === next)!.pools) {
        give(id, next);
        kept.add(id);
      }
    } else if (!turns.has(pool.id) && pool.left >= STEP - NEARLY) {
      const least = firstOf(pool, () => true);
      if (least !== null) give(pool.id, least);
    }
  }
  return new Map(pools.map((pool) => {
    const isClosed = (budget: BudgetId): boolean => !has(pool.id, budget);
    const waits = (budget: BudgetId): boolean => isClosed(budget) && works.some((work) => work.budget === budget && work.pools.includes(pool.id));
    return [pool.id, { turn: turns.get(pool.id) ?? null, isKept: isKept.has(pool.id), first: firstOf(pool, waits) ?? firstOf(pool, isClosed) }] as const;
  }));
}
