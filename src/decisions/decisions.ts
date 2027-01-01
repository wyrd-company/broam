import type { ActiveOverride } from "../allowances/overrides.ts";
import { isReleasedTo, type OpenRelease } from "../allowances/releases.ts";
import { budgetFor, epicsOf, UNASSIGNED } from "../budgets/division.ts";
import { mayBorrow } from "../budgets/lending.ts";
import { isDownToReserve, isUsedUp, NEARLY } from "../budgets/payments.ts";
import { expectedOf } from "../budgets/waiting.ts";
import type { Blocker, BudgetId, Gate, KnownProvider, PoolId, Reopening, StartId, Time, WorkType } from "../interface/http-api.generated.ts";
import { elapsed } from "../pools/forecast.ts";
import { drawsOn, isShortOf, nameOf, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { Limit, Seconds } from "../pools/types.ts";
import type { Claim } from "../turns/types.ts";
import { budgetOfClaim, isOfPeriod, remainsOf, setAsideOf } from "./claims.ts";
import type { PoolNow, Standing } from "./standing.ts";

/** An admitted start, running automated/uninspected turn, or pending sent continuation holding a narrowed budget's one place on its weekly pools. */
export interface NarrowedHolder {
  /** Start ID when held by an admitted start, or `null` for an active run or pending Broam send. */
  readonly startId: StartId | null;
  readonly workspace: string;
  /** Empty string for a delegated start whose child thread has not been seen yet. */
  readonly thread: string;
  /** `null` while unbegun (unbegun start or pending Broam send). */
  readonly run: string | null;
  /** Dispatched message ID for a pending Broam send that has not yet begun; its place hands over only to the run carrying this message. */
  readonly messageId?: string | null;
  readonly at: Seconds;
  /** What it is of, resolved against `standing.division` again in case that is gone. */
  readonly budget: BudgetId;
  /** Weekly pools this holder draws on. */
  readonly pools: readonly PoolId[];
}

/** A start or a turn, by what decides whether it may go on. */
export interface Asked {
  /** What the work is for, or `null` when nothing says it. */
  readonly owner: string | null;
  readonly "work-type": WorkType | null;
  readonly provider: KnownProvider;
  readonly model: string | null;
  /** Whether budgets hold its workspace. In one that is only measured, or that has not joined, nothing is blocked. */
  readonly isHeld: boolean;
  /** Whether it asks to admit a new start. Live reservations of others then count against the budget's slice, and no existing claim is excluded as its own. */
  readonly isStart?: boolean;
  /** Whether automation began this work (a start, a scheduled task, an agent-authored run, or a held automated thread continued by Broam). Persons are never blocked by a narrowed gate. */
  readonly isAutomation?: boolean;
  /** Matched admitted start ID for a run begun by a start, so its own start's narrowed place does not block it. */
  readonly startId?: StartId | null;
  /** Whether it is the run of an admitted start whose reservation lives. The room for it is set aside, so its budget does not block it. */
  readonly isReserved?: boolean;
  /** Weekly pools on which this run holds a live start reservation. Only those pools bypass the budget blocker and skip duplicate loan claims. */
  readonly reservedPools?: ReadonlySet<PoolId>;
  /** The release on each weekly pool that the launch it is a start of may use, beside those that are its owner's or its threads' already. */
  readonly readyPools?: ReadonlyMap<PoolId, string>;
  /** The thread that it is a turn of (or for a start, the thread whose overrides may cover it). */
  readonly thread?: Pick<Claim, "workspace" | "thread">;
  /** The specific run being decided, if known. A start reservation is excluded from `openNow` only for its own run, never the whole thread. */
  readonly run?: string | null;
  /** The message ID of the turn or continuation being decided, so a pending send matches only its own message. */
  readonly messageId?: string | null;
  /** The thread and those T3 Code recorded as having started it, the thread itself first. */
  readonly ancestors?: readonly string[];
}

export interface Decision {
  /** Everything that blocks it. Nothing does when it is empty. */
  readonly reasons: readonly Blocker[];
  /** When nothing will. `null` when nothing does, and when nobody can say it, because the run that holds a narrowed budget's one place can end at any moment, whatever else blocks it. */
  readonly reopens: Reopening | null;
  /** By when nothing will at the latest, where nobody can say when. The gateway and T3 Code take no wait without a time. */
  readonly atLatest?: Time;
  /** The budget that it falls in. `null` where nothing is decided. */
  readonly budget: BudgetId | null;
  /** What it is expected to use of each pool on which it goes on a loan, or on a ready release. Whoever lets it begin sets that aside in the same step. */
  readonly loans: Readonly<Record<PoolId, number>>;
  /** The ready release that is to pay for it, on the pools where one is. */
  readonly releases?: Readonly<Record<PoolId, string>>;
  /** The open overrides covering this thread (or its ancestors) on the weekly pools its model draws on. */
  readonly overrides: readonly ActiveOverride[];
  /** True when at least one begun weekly pool the model draws on currently has a narrowed gate for this budget. */
  readonly isNarrowed?: boolean;
}

/**
 * What a decision reads of where everything stands. Many decisions can read one of these after another, and what is set
 * aside is always that of the moment: what the one before it set aside is gone for the next.
 */
export type Stands = Omit<Standing, "workOf" | "measured" | "estimates"> & {
  /** Live holders of narrowed budgets' single places, read synchronously from `TurnStore`. */
  readonly narrowedHolders?: readonly NarrowedHolder[];
};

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

/** What a sentence says that somebody reads at a thread, where "Unassigned" means nothing. */
const workFor = (division: Standing["division"], budget: BudgetId): string => (budget === UNASSIGNED ? "Work without a budget" : budgetName(division, budget));
/** Says that a gate opened or closed, for the work of a budget. */
export const gateMoved = (division: Standing["division"], budget: BudgetId, what: "opened" | "closed", where: string): string => (budget === UNASSIGNED ? `${where} ${what} for work without a budget` : `${budgetName(division, budget)} ${what} on ${where}`);

const usedAll = (who: string, share: number, limit: Limit, more = ""): string => (share === 0 ? `${who} has no share of ${its(limit, "week")}${more}` : `${who} has used its ${tenth(share)} of ${its(limit, "week")}${more}`);

/** What a budget can borrow of a pool at this moment. Only the one whose turn it is can, and what runs have claimed is gone. */
export function openNow(
  { id, beganAt, lending, charged, slices }: PoolNow,
  standing: Pick<Stands, "claims">,
  budget: BudgetId,
  own?: Asked["thread"],
  ownRun?: string | null,
): number {
  if (lending === null || lending.borrower !== budget || !mayBorrow(slices.get(budget)!)) return 0;
  const isOwn = (claim: Claim): boolean => {
    if (claim.endedAt !== null || own === undefined || claim.workspace !== own.workspace || claim.thread !== own.thread) return false;
    if (claim.isReservation === true) return ownRun != null && claim.run === ownRun;
    return true;
  };
  const others = standing.claims.filter((claim) => isOfPeriod(claim, beganAt) && !isOwn(claim));
  return Math.max(0, lending.can - others.reduce((sum, claim) => sum + remainsOf(claim, id, charged), 0));
}

/** The open overrides covering a thread (or its ancestors) on at least one of these weekly pools. */
export function overridesFor(standing: Pick<Stands, "overrides">, weekly: readonly PoolNow[], thread?: Asked["thread"], ancestors?: readonly string[]): ActiveOverride[] {
  if (thread === undefined || weekly.length === 0 || standing.overrides.length === 0) return [];
  const chain = ancestors ?? [thread.thread];
  const weeklyIds = new Set(weekly.map(({ id }) => id));
  return standing.overrides
    .filter((one) => one.workspace === thread.workspace && chain.includes(one.thread) && [...one.pools].some(([id, { left }]) => weeklyIds.has(id) && left > NEARLY))
    .sort((one, other) => chain.indexOf(one.thread) - chain.indexOf(other.thread) || one.number - other.number);
}

/**
 * The ready release that pays for some work on each pool where one is open for it: its owner's, its workflow's, or its
 * launch's. It lets the work past its budget and a narrowed gate, and never past the reserve, an old limit, a short pool
 * or the provider's own limit. What starts and runs have set aside of it is gone for every other.
 */
export function releasesFor(standing: Pick<Stands, "releases" | "claims" | "pools">, { owner, thread, ancestors, readyPools, startId, run }: Partial<Pick<Asked, "owner" | "thread" | "ancestors" | "readyPools" | "startId" | "run">>): ReadonlyMap<PoolId, string> {
  const found = new Map(readyPools);
  const { releases } = standing;
  // Mostly none is open, and then nobody has to work out the claims.
  if (releases.length === 0) return found;
  const worker = { owner: owner ?? null, ...(thread === undefined ? {} : { workspace: thread.workspace, lineage: ancestors ?? [thread.thread] }) };
  const isOwn = (claim: Claim): boolean => (startId != null && claim.id === startId) || (claim.workspace === thread?.workspace && claim.thread === thread.thread && (claim.isReservation === true ? run != null && claim.run === run : claim.endedAt === null));
  for (const [pool, id] of roomIn(standing, releases.filter(({ to }) => isReleasedTo(to, worker)), isOwn)) if (!found.has(pool)) found.set(pool, id);
  return found;
}

/** The first of some releases on each pool with something left beside what starts and runs have set aside of it. */
export function roomIn(standing: Pick<Stands, "claims" | "pools">, releases: readonly OpenRelease[], isOwn: (claim: Claim) => boolean = () => false): Map<PoolId, string> {
  const found = new Map<PoolId, string>();
  for (const { id, pool, left } of releases) {
    const reserved = standing.claims.filter((claim) => claim.releases?.[pool] === id && !isOwn(claim)).reduce((sum, claim) => sum + setAsideOf(claim, pool, standing.pools.get(pool)!.charged), 0);
    if (!found.has(pool) && left - reserved > NEARLY) found.set(pool, id);
  }
  return found;
}

/** Which weekly pool IDs have an active override with room left. */
const overriddenPoolsOf = (overrides: readonly ActiveOverride[]): Set<PoolId> =>
  new Set(overrides.flatMap(({ pools }) => [...pools].filter(([, { left }]) => left > NEARLY).map(([id]) => id)));

/** What live reservations have set aside of a pool for a budget. */
const reservedOn = ({ id, beganAt, charged }: PoolNow, { claims, division }: Pick<Stands, "claims" | "division">, budget: BudgetId): number =>
  claims
    .filter((claim) => claim.isReservation === true && isOfPeriod(claim, beganAt) && budgetOfClaim(division, claim) === budget)
    .reduce((sum, claim) => sum + remainsOf(claim, id, charged), 0);

/** What a pool has above its reserve, or no end of it while nothing is known of its use. */
const aboveReserve = ({ used, reserveLeft: left }: PoolNow): number => (used === null || left === null ? Infinity : Math.max(0, 100 - left - used));

/**
 * What a new start could set aside of a weekly pool for a budget, by the same figures that decide one: what reservations
 * leave of its share, or what it can borrow after every claim once that is used, and what it may have back once the pool
 * is down to its reserve. It says nothing about an old limit or a narrowed gate's place.
 */
export function leftForStart(pool: PoolNow, standing: Stands, budget: BudgetId): { readonly left: number; readonly borrows: boolean } {
  const { share, ordinary, back, borrows } = pool.slices.get(budget)!;
  const own = { share, ordinary: ordinary + reservedOn(pool, standing, budget) };
  if (pool.reserve > 0 && isDownToReserve(pool)) return { left: Math.max(0, Math.min(back, share - own.ordinary)), borrows: false };
  const isUsed = isUsedUp(own);
  return { left: Math.min(isUsed ? openNow(pool, standing, budget) : share - own.ordinary, aboveReserve(pool)), borrows: isUsed && borrows };
}

type On = PoolNow & { readonly resetsAt: Seconds };
/** Everything that blocks work on one pool, in the order in which a person is told. */
function blockersOn(
  pool: On,
  standing: Stands,
  budget: BudgetId,
  {
    isStart = false,
    isAutomation = false,
    startId = null,
    isReserved = false,
    reservedPools,
    readyPools,
    thread,
    run,
    messageId = null,
    isOverridden = false,
  }: Pick<Asked, "isStart" | "isAutomation" | "startId" | "isReserved" | "reservedPools" | "readyPools" | "thread" | "run" | "messageId"> & { readonly isOverridden?: boolean } = {},
): Blocker[] {
  const { division } = standing;
  const { id, limit, kind, used, reserve, reserveLeft: left } = pool;
  const found: Blocker[] = [];
  const add = (blocker: Blocker["kind"], text: string): void => void found.push({ kind: blocker, text, pool: id });
  const isFull = used !== null && used >= 100;
  if (kind === "short") {
    if (isFull) add("provider-limit", `${its(limit, `own ${windowNameOf(limit)}`)} is reached`);
    if (!isOverridden && used !== null && used >= NEARLY_FULL) add("short-pool", `${its(limit, windowNameOf(limit))} is ${isFull ? "full" : `nearly full, at ${tenth(used)}`}`);
    return found;
  }
  if (isFull) add("provider-limit", `${its(limit, "own limit")} is reached`);
  const slice = pool.slices.get(budget)!;
  // Without a reserve, only the provider's own limit is left to stop anything. A budget that lent has a part of it, and an override passes it.
  if (!isOverridden && reserve > 0 && isDownToReserve(pool) && slice.back <= NEARLY) add("reserve", left === 0 ? `${its(limit, `reserve of ${tenth(reserve)}`)} is used up` : `${its(limit)} is down to its reserve, ${tenth(reserve)}`);
  const poolReserved = isReserved || (reservedPools?.has(id) ?? false);
  const isReady = readyPools?.has(id) ?? false;
  const reserved = isStart ? reservedOn(pool, standing, budget) : 0;
  const usedUp = isUsedUp({ share: slice.share, ordinary: slice.ordinary + reserved });
  if (!isOverridden && !isReady && !poolReserved && usedUp && openNow(pool, standing, budget, isStart ? undefined : thread, isStart ? undefined : run) <= NEARLY) {
    const { borrowed, from } = slice.shown;
    add("budget", usedAll(workFor(division, budget), slice.share, limit, `${epicsOf(division, budget).length === 0 ? "" : " beside its epics"}${slice.share > 0 && borrowed > 0 && from.length > 0 ? ` and ${tenth(borrowed)} borrowed` : ""}`));
  }
  if (!isOverridden && !isReady && (isAutomation || isStart) && pool.narrowed.has(budget)) {
    const isPlaceholder = (holder: NarrowedHolder): boolean =>
      holder.startId === null && holder.thread === "" && holder.run === null && holder.messageId == null;
    const isOwnHolder = (holder: NarrowedHolder): boolean => {
      if (isStart) return false;
      if (startId !== null && holder.startId === startId) return true;
      if (startId !== null && isPlaceholder(holder)) return true;
      if (thread !== undefined && holder.workspace === thread.workspace && holder.thread === thread.thread) {
        if (holder.messageId != null) return messageId !== null && holder.messageId === messageId;
        return run != null && holder.run === run;
      }
      return false;
    };
    const heldByOther = (standing.narrowedHolders ?? []).some(
      (holder) =>
        holder.pools.includes(id) &&
        (holder.run !== null || isPlaceholder(holder) || isOfPeriod(holder, pool.beganAt)) &&
        budgetFor(division, { owner: holder.budget }) === budget &&
        !isOwnHolder(holder),
    );
    if (heldByOther) add("narrowed", `Another automated run holds ${budget === UNASSIGNED ? "the one place for work without a budget" : `${budgetName(division, budget)}'s one place`} on ${its(limit, "week")}`);
  }
  return found;
}

function typeBlocker({ id, limit, types }: PoolNow, type: WorkType, isOverridden = false): Blocker[] {
  if (isOverridden) return [];
  const { cap, used } = types.get(type) ?? { cap: null, used: 0 };
  return cap !== null && isUsedUp({ share: cap, ordinary: used }) ? [{ kind: "type-cap", text: usedAll(typeName(type), cap, limit), pool: id }] : [];
}

/** A pool can block when its period has begun, and when it is a week or a short one. */
const canBlock = (pool: PoolNow): pool is On => pool.kind !== "other" && pool.resetsAt !== null;

/** When all of some reasons are over: at the latest of their times, and at no known one when a reason has none. Whatever says a time for several reasons takes it from here. */
export const whenAllAreOver = (times: readonly (Reopening | null)[]): Reopening | null =>
  times.reduce((last, one) => (last === null || one === null ? null : Date.parse(one.at) > Date.parse(last.at) || (one.at === last.at && one.expected) ? one : last));

/**
 * Each blocker clears when its pool resets, and that of the budget that borrows next by when enough is lent. A narrowed
 * gate's place is free as soon as a run ends, and nobody knows when that is.
 */
function decided(reasons: readonly Blocker[], { pools }: Stands, budget: BudgetId | null): Pick<Decision, "reasons" | "reopens" | "atLatest"> {
  if (reasons.length === 0) return { reasons, reopens: null };
  const written = (at: Seconds, about: boolean): Reopening => ({ at: new Date(at * 1000).toISOString().replace(".000Z", "Z"), about });
  const resets = reasons.map(({ pool: id }) => written(pools.get(id)!.resetsAt!, false));
  const clears = reasons.map(({ kind, pool: id }, index) => {
    if (kind === "narrowed") return null;
    const { lending, expectedReset, planUntil, resetsAt } = pools.get(id)!;
    if (kind === "budget" && lending?.next && lending.next.budget === budget) return written(lending.next.at, true);
    if (expectedReset?.state === "expected" && planUntil !== resetsAt) return { ...written(expectedReset.at, true), expected: true };
    return resets[index]!;
  });
  reasons = reasons.map((reason, index) => clears[index]?.expected ? { ...reason, text: `${reason.text}, and a reset is expected before its own` } : reason);
  const reopens = whenAllAreOver(clears);
  return reopens === null ? { reasons, reopens, atLatest: whenAllAreOver(resets)!.at } : { reasons, reopens };
}

/** The pools that a model draws on. */
export const drawnOn = ({ pools }: Stands, provider: KnownProvider, model: string | null, corrections: Corrections): PoolNow[] => {
  const all = [...pools.values()];
  const limits = all.map(({ limit }) => limit);
  return all.filter(({ limit }) => limit.provider === provider && drawsOn(limit, model, limits, corrections));
};

export const NOTHING: Decision = { reasons: [], reopens: null, budget: null, loans: {}, overrides: [] };

/**
 * Says what blocks a start or a turn, on every pool that its model draws on, and when nothing will. Nothing else in
 * Broam decides that: gates are what it says of one budget on one pool, and the page, the hook and the composer show it.
 */
export function decide(standing: Stands, asked: Asked, corrections: Corrections): Decision {
  const { "work-type": type, provider, model, isHeld } = asked;
  if (!standing.isLimited || !isHeld) return NOTHING;
  const budget = budgetFor(standing.division, asked);
  const pools = drawnOn(standing, provider, model, corrections).filter(canBlock);
  const weekly = pools.filter(({ kind }) => kind === "weekly");
  const overrides = overridesFor(standing, weekly, asked.thread, asked.ancestors);
  const overridden = overriddenPoolsOf(overrides);
  const isOverridden = (pool: PoolNow): boolean => (pool.kind === "weekly" ? overridden.has(pool.id) : weekly.some((w) => overridden.has(w.id) && isShortOf(pool.limit, w.limit)));
  const readyPools = releasesFor(standing, asked);
  const reasons = pools.flatMap((pool) => {
    const covered = isOverridden(pool);
    return [...blockersOn(pool, standing, budget, { ...asked, readyPools, isOverridden: covered }), ...(type === null ? [] : typeBlocker(pool, type, covered))];
  });
  const isNarrowed = weekly.some((pool) => pool.narrowed.has(budget));
  if (reasons.length > 0) return { ...decided(reasons, standing, budget), budget, loans: {}, overrides, ...(isNarrowed ? { isNarrowed: true } : {}) };
  const isCovered = (id: PoolId): boolean => overridden.has(id) || asked.isReserved === true || (asked.reservedPools?.has(id) ?? false) || readyPools.has(id);
  // The run of a start has reserved its part of the release already.
  const reserved = asked.startId == null ? undefined : standing.claims.find(({ id }) => id === asked.startId)?.releases;
  const onRelease = weekly.filter(({ id }) => readyPools.has(id) && !overridden.has(id) && reserved?.[id] === undefined);
  const onLoan = usedUpOn(pools, budget).filter(({ id }) => !isCovered(id));
  return { ...NOTHING, budget, loans: Object.fromEntries([...onLoan, ...onRelease].map(({ id, expected }) => [id, expectedOf(expected, type, model)])), ...(onRelease.length === 0 ? {} : { releases: Object.fromEntries(onRelease.map(({ id }) => [id, readyPools.get(id)!])) }), overrides, ...(isNarrowed ? { isNarrowed: true } : {}) };
}

/** What an admitted start sets aside on each begun weekly pool its chosen model draws on, and the ready release that is to pay for it where one is (nothing on overridden pools, or when nothing holds the workspace). */
export function reserveFor(
  standing: Stands,
  asked: Pick<Asked, "owner" | "work-type" | "provider" | "model" | "isHeld" | "readyPools" | "thread" | "ancestors">,
  corrections: Corrections,
): { readonly reserved: Readonly<Record<PoolId, number>>; readonly releases: Readonly<Record<PoolId, string>> } {
  if (!standing.isLimited || !asked.isHeld) return { reserved: {}, releases: {} };
  const weekly = drawnOn(standing, asked.provider, asked.model, corrections).filter((pool) => pool.kind === "weekly" && pool.resetsAt !== null);
  const overridden = overriddenPoolsOf(overridesFor(standing, weekly, asked.thread, asked.ancestors));
  const own = weekly.filter(({ id }) => !overridden.has(id));
  const ready = releasesFor(standing, asked);
  return {
    reserved: Object.fromEntries(own.map(({ id, expected }) => [id, expectedOf(expected, asked["work-type"], asked.model)])),
    releases: Object.fromEntries(own.flatMap(({ id }) => (ready.has(id) ? [[id, ready.get(id)!]] : []))),
  };
}

const usedUpOn = <Of extends PoolNow>(pools: readonly Of[], budget: BudgetId): Of[] => pools.filter(({ kind, slices }) => kind === "weekly" && isUsedUp(slices.get(budget)!));

/** The pools on which some work waits for its budget to borrow. `null` when it is blocked on any pool by something that no loan can change, so that a turn to borrow would be of no use to it. */
export function loansFor(standing: Stands, { owner, "work-type": type, provider, model, thread, ancestors }: Omit<Asked, "isHeld">, corrections: Corrections): PoolId[] | null {
  const budget = budgetFor(standing.division, { owner, "work-type": type });
  const pools = drawnOn(standing, provider, model, corrections).filter(canBlock);
  const weekly = pools.filter(({ kind }) => kind === "weekly");
  const overridden = overriddenPoolsOf(overridesFor(standing, weekly, thread, ancestors));
  const isOverridden = (pool: PoolNow): boolean => (pool.kind === "weekly" ? overridden.has(pool.id) : weekly.some((w) => overridden.has(w.id) && isShortOf(pool.limit, w.limit)));
  const readyPools = releasesFor(standing, { owner, ...(thread === undefined ? {} : { thread }), ...(ancestors === undefined ? {} : { ancestors }) });
  const isBlocked = pools.some((pool) => {
    const covered = isOverridden(pool);
    return blockersOn(pool, standing, budget, { isOverridden: covered, readyPools }).some(({ kind }) => kind !== "budget") || (type !== null && typeBlocker(pool, type, covered).length > 0);
  });
  const usedUp = usedUpOn(pools, budget).filter(({ id }) => !overridden.has(id) && !readyPools.has(id));
  return isBlocked || !usedUp.every(({ slices }) => mayBorrow(slices.get(budget)!)) ? null : usedUp.map(({ id }) => id);
}

/**
 * How far a budget is behind its line for a model, in percent of a pool: what it could have used by now at an even pace,
 * without what it used and what live reservations and claims of its own set aside. A model can draw on several weekly
 * pools, and then the one counts where that is least. It is negative for a budget that is ahead.
 */
export function behindLine(standing: Stands, budget: BudgetId, provider: KnownProvider | null, model: string | null, corrections: Corrections): number {
  if (provider === null) return 0;
  const distances = drawnOn(standing, provider, model, corrections).filter(({ kind }) => kind === "weekly").map(({ id, slices, beganAt, planUntil: resetsAt, charged }) => {
    const { share, ordinary } = slices.get(budget)!;
    const claimed = standing.claims.filter((claim) => isOfPeriod(claim, beganAt) && budgetOfClaim(standing.division, claim) === budget).reduce((sum, claim) => sum + remainsOf(claim, id, charged), 0);
    return share * (beganAt === null || resetsAt === null ? 0 : elapsed({ start: beganAt, resetsAt }, standing.at)) - ordinary - claimed;
  });
  return distances.length === 0 ? 0 : Math.min(...distances);
}

/** Of some models, the first one on the provider where a budget is furthest behind its line. Whoever asks has left out those that something blocks. */
export function furthestBehind<One extends { readonly provider: KnownProvider | null; readonly model: string | null }>(standing: Stands, budget: BudgetId, models: readonly One[], corrections: Corrections): One | null {
  const first = models.filter((one, index) => one.provider === null || models.findIndex(({ provider }) => provider === one.provider) === index).map((one) => ({ one, behind: behindLine(standing, budget, one.provider, one.model, corrections) }));
  return first.length === 0 ? null : first.reduce((best, next) => (next.behind > best.behind + NEARLY ? next : best)).one;
}

/** What a budget has left on one candidate model without taking from the reserve, or `null` when something blocks it or no weekly pool fits. */
export function roomOn(
  standing: Stands,
  asked: Omit<Asked, "isHeld">,
  corrections: Corrections,
  minLeft: number = NEARLY,
): { readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null {
  if (!standing.isLimited) return null;
  // Moving to another provider takes nothing from the reserve, so ignore any override on the candidate provider.
  const withoutOverrides: Stands = standing.overrides.length === 0 ? standing : { ...standing, overrides: [] };
  const decision = decide(withoutOverrides, { ...asked, isHeld: true }, corrections);
  if (decision.reasons.length > 0) return null;
  const weekly = drawnOn(standing, asked.provider, asked.model, corrections).filter(({ kind }) => kind === "weekly");
  if (weekly.length === 0) return null;
  const budget = budgetFor(standing.division, asked);
  const ready = releasesFor(standing, asked);
  let least: { readonly pool: PoolNow; readonly left: number } | null = null;
  for (const pool of weekly) {
    // A returning lender passes `decide` when down to reserve, but moving takes nothing from the reserve.
    if (pool.reserve > 0 && isDownToReserve(pool)) return null;
    const slice = pool.slices.get(budget)!;
    const release = standing.releases.find(({ id }) => id === ready.get(pool.id));
    const budgetLeft = release !== undefined ? release.left : isUsedUp(slice) ? openNow(pool, standing, budget, asked.thread, asked.run) : Math.max(0, slice.share - slice.ordinary);
    const left = Math.min(budgetLeft, aboveReserve(pool));
    if (left < minLeft - NEARLY) return null;
    if (least === null || left < least.left) least = { pool, left };
  }
  return least === null ? null : { ...least, decision };
}

/** Picks the best candidate on another provider where the budget has room without taking from the reserve: furthest behind its line. */
export function otherProvider<One extends { readonly provider: KnownProvider; readonly model: string | null }>(
  standing: Stands,
  asked: Omit<Asked, "isHeld" | "provider" | "model">,
  currentProvider: KnownProvider | null,
  candidates: readonly One[],
  corrections: Corrections,
  minLeft: number = 1,
): (One & { readonly pool: PoolNow; readonly left: number; readonly decision: Decision }) | null {
  if (!standing.isLimited) return null;
  const budget = budgetFor(standing.division, asked);
  const open = candidates.flatMap((one) => {
    if (one.provider === currentProvider) return [];
    const room = roomOn(standing, { ...asked, provider: one.provider, model: one.model }, corrections, minLeft);
    return room === null ? [] : [{ ...one, ...room }];
  });
  return furthestBehind(standing, budget, open, corrections);
}

/** The gate of a budget on a weekly pool: closed while the pool or the budget blocks the budget's work, or narrowed when its forecast pushes the pool past its reserve. */
export function gateOf(standing: Stands, budget: BudgetId, id: PoolId): Gate {
  const pool = standing.pools.get(id)!;
  const { reasons, reopens } = decided(standing.isLimited && canBlock(pool) ? blockersOn(pool, standing, budget) : [], standing, budget);
  if (reasons.length > 0) return { budget, pool: id, state: "closed", reasons, reopens };
  if (standing.isLimited && canBlock(pool) && pool.narrowed.has(budget)) {
    return {
      budget,
      pool: id,
      state: "narrowed",
      reasons: [{ kind: "narrowed", text: `${workFor(standing.division, budget)} is narrowed to one automated run at a time on ${its(pool.limit, "week")}`, pool: id }],
      reopens: null,
    };
  }
  return { budget, pool: id, state: "open", reasons: [], reopens: null };
}

/** Whether an old limit blocks the work of its type on a weekly pool, and until when. */
export function capGateOf(standing: Stands, type: WorkType, id: PoolId): { readonly state: "open" | "closed"; readonly reopens: Reopening | null } {
  const pool = standing.pools.get(id)!;
  const { reasons, reopens } = decided(standing.isLimited && canBlock(pool) ? typeBlocker(pool, type) : [], standing, null);
  return { state: reasons.length === 0 ? "open" : "closed", reopens };
}
