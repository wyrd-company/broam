import type { ActiveOverride } from "../allowances/overrides.ts";
import { isReleasedTo, mayUse, type OpenRelease } from "../allowances/releases.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import { isUsedUp, NEARLY } from "../budgets/payments.ts";
import type { Blocker, BudgetId, KnownProvider, PoolId, Reopening, ReservationId, StartId, Time, WorkspaceId, WorkType } from "../interface/http-api.generated.ts";
import type { Gate } from "../interface/v0-2/http-api.generated.ts";
import { typeName } from "../labels/labels.ts";
import { drawsOn, fullNameOf, isShortOf, itsOf, kindOf, nameOf, outerOf, startsWithItsOf, windowNameOf, type Corrections } from "../pools/limits.ts";
import { DAY, HOUR, type Limit, type Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { checkStart, checkTurn, holdingsOn, OVERRIDE_CEILING, SHORT_CEILING, type Check, type Crossing, type ShortPool, type Start } from "../time-reservations/ceiling.ts";
import type { Claim } from "../turns/types.ts";
import { expectedUsd, remainsOf, Stand, type Combined } from "./combined.ts";
import type { PoolNow, Standing } from "./standing.ts";

/** An admitted start, running automated/uninspected turn, or pending sent continuation holding a narrowed budget's one place. */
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
  readonly budget: BudgetId;
}

/** A start or a turn, by what decides whether it may go on. */
export interface Asked {
  /** What it counts for. */
  readonly budget: BudgetId;
  /** The sub-slice of that, or `null`. */
  readonly slice?: BudgetId | null;
  readonly "work-type": WorkType | null;
  readonly provider: KnownProvider;
  readonly model: string | null;
  /** Whether budgets hold its workspace. In one that is only measured, or that has not joined, nothing is blocked. */
  readonly isHeld: boolean;
  /** Whether it asks to admit a new start. Nothing that is set aside is its own then. */
  readonly isStart?: boolean;
  /** Whether automation began this work (a start, a scheduled task, an agent-authored run, or a held automated thread continued by Broam). Persons are never blocked by a narrowed gate. */
  readonly isAutomation?: boolean;
  /** The admitted start that this is the run of. What is set aside for it never blocks it. */
  readonly startId?: StartId | null;
  /** The releases that the launch it is a start of may use, beside those that are its budget's or its threads' already. */
  readonly ready?: readonly Pick<OpenRelease, "id" | "pool">[];
  /** The thread that it is a turn of (or for a start, the thread whose overrides may cover it). */
  readonly thread?: { readonly workspace: WorkspaceId; readonly thread: string };
  /** The specific run being decided, if known. A start reservation is its own only for that run, never for the whole thread. */
  readonly run?: string | null;
  /** The message ID of the turn or continuation being decided, so a pending send matches only its own message. */
  readonly messageId?: string | null;
  /** The thread and those T3 Code recorded as having started it, the thread itself first. */
  readonly ancestors?: readonly string[];
}

/** What whoever lets some work begin sets aside for it in the same step. */
export interface Aside {
  readonly slice: BudgetId | null;
  /** In US dollars, or `null` while nobody knows what it takes. */
  readonly usd: number | null;
  /** The ready release that is to pay for it. */
  readonly release: string | null;
}

export interface Decision {
  /** Everything that blocks it. Nothing does when it is empty. */
  readonly reasons: readonly Blocker[];
  /** When nothing will. `null` when nothing does, and when nobody can say it, because the run that holds a narrowed budget's one place can end at any moment, whatever else blocks it. */
  readonly reopens: Reopening | null;
  /** By when nothing will at the latest, where nobody can say when. The gateway and T3 Code take no wait without a time. */
  readonly atLatest?: Time;
  /** The budget that it counts in. `null` where nothing is decided. */
  readonly budget: BudgetId | null;
  /** What is to be set aside when it begins, because it goes on a loan or on a ready release. `null` when nothing is. */
  readonly aside: Aside | null;
  /** The open overrides covering this thread (or its ancestors). */
  readonly overrides: readonly ActiveOverride[];
  /** True when this budget's gate is narrowed. */
  readonly isNarrowed?: boolean;
  /** The time reservation of another budget that an override would have to confirm to cross. */
  readonly crosses?: Crossing;
}

/**
 * What a decision reads of where everything stands. Many decisions can read one of these after another, and what is set
 * aside is always that of the moment: what the one before it set aside is gone for the next.
 */
export type Stands = Omit<Standing, "workOf" | "measured" | "estimates"> & {
  /** The moment of the decision. Without it, that is when everything was worked out. */
  readonly now?: Seconds;
  /** Live holders of narrowed budgets' single places, read synchronously from `TurnStore`. */
  readonly narrowedHolders?: readonly NarrowedHolder[];
};

const tenth = (percent: number): string => `${Math.round(percent * 10) / 10}%`;
/** The provider's own limit, at the beginning of a sentence. */
const ownLimit = (limit: Limit, what: string): string => (nameOf(limit) === fullNameOf(limit) ? startsWithItsOf(limit, `own ${what}`) : `The provider's own ${what} for ${fullNameOf(limit)}`);
/** What the pages of 0.2 call a budget, which they know by its path. */
export const budgetName = ({ budgets }: Standing["division"], budget: string): string => (budget === UNASSIGNED ? "Unassigned" : (budgets.get(budget)?.name ?? budget));
/** The ID of a budget that the pages of 0.2 know by its path. */
export const budgetOfPath = ({ paths }: Pick<Combined, "paths">, path: string): BudgetId => paths.get(path) ?? UNASSIGNED_BUDGET;

/** What a sentence says that somebody reads at a thread, where "Unassigned" means nothing. */
const workFor = ({ budgets }: Combined, budget: BudgetId): string => (budget === UNASSIGNED_BUDGET ? "Work without a budget" : (budgets.get(budget)?.name ?? budget));
/** Says that a gate opened, for the work of a budget. */
export const gateOpened = (combined: Combined, budget: BudgetId): string => `${workFor(combined, budget)} opened`;

/** The open overrides that cover a thread: its own and those of the threads that started it. */
export function overridesFor({ overrides, at: worked, now: at = worked }: Pick<Stands, "overrides" | "at" | "now">, thread?: Asked["thread"], ancestors?: readonly string[]): ActiveOverride[] {
  if (thread === undefined || overrides.length === 0) return [];
  const chain = ancestors ?? [thread.thread];
  return overrides
    .filter((one) => one.workspace === thread.workspace && chain.includes(one.thread) && one.left > NEARLY && one.until > at)
    .sort((one, other) => chain.indexOf(one.thread) - chain.indexOf(other.thread) || one.number - other.number);
}

/** Says which of what is set aside is the work's own. */
function ownClaims({ isStart = false, startId = null, thread, run }: Pick<Asked, "isStart" | "startId" | "thread" | "run">): (claim: Claim) => boolean {
  if (isStart) return () => false;
  return (claim) => {
    if (startId !== null && claim.id === startId) return true;
    if (thread === undefined || claim.workspace !== thread.workspace || claim.thread !== thread.thread) return false;
    return claim.isReservation === true ? run != null && claim.run === run : claim.endedAt === null;
  };
}

/**
 * What is not counted against some work: its own, and for the run of an admitted start also what was set aside after it
 * was. What came later was admitted beside it, and would hold it otherwise before it has begun.
 */
function notCounted(claims: readonly Claim[], asked: Pick<Asked, "isStart" | "startId" | "thread" | "run">): (claim: Claim) => boolean {
  const isOwn = ownClaims(asked);
  const own = claims.findIndex((claim) => claim.isReservation === true && isOwn(claim));
  if (own === -1) return isOwn;
  const later = new Set(claims.filter((claim, index) => claim.at > claims[own]!.at || (claim.isReservation === true && claim.at === claims[own]!.at && index > own)));
  return (claim) => isOwn(claim) || later.has(claim);
}

/** The first release that is open for some work and that has something left beside what is set aside of it: its launch's, its budget's or its workflow's. One of a week's windfall is for what draws on that week. */
export function releaseFor({ releases, claims, combined }: Pick<Stands, "releases" | "claims" | "combined">, week: PoolId | null, asked: Pick<Asked, "budget" | "provider" | "thread" | "ancestors" | "ready" | "startId" | "run" | "isStart">): string | null {
  // Mostly none is open, and then nobody has to work out the claims.
  if (releases.length === 0) return null;
  const { budget, thread, ancestors, ready = [] } = asked;
  const worker = { owner: budget, ...(thread === undefined ? {} : { workspace: thread.workspace, lineage: ancestors ?? [thread.thread] }) };
  const isOwn = ownClaims(asked);
  return releases.find(({ id, to, pool, left, ...one }) => mayUse(one, asked.provider) && (pool === null || pool === week) && (ready.some((one) => one.id === id) || isReleasedTo(to, worker)) && roomOf({ claims, combined }, { id, left }, isOwn) > NEARLY)?.id ?? null;
}
/** What is left of a release beside what starts and runs have set aside of it. */
export const roomOf = ({ claims, combined }: Pick<Stands, "claims" | "combined">, { id, left }: Pick<OpenRelease, "id" | "left">, isOwn: (claim: Claim) => boolean = () => false): number =>
  claims.reduce((room, claim) => (claim.release === id && !isOwn(claim) ? room - remainsOf(claim, combined) : room), left);

/** A week can block once its period has begun. A shorter limit can also before that, because what would begin it now can run into what a reservation keeps. */
const canBlock = ({ kind, resetsAt, limit }: PoolNow): boolean => (kind === "short" ? limit.length !== null : kind === "weekly" && resetsAt !== null);

/** The pools that a model draws on. */
export const drawnOn = ({ pools }: Pick<Stands, "pools">, provider: KnownProvider, model: string | null, corrections: Corrections): PoolNow[] => {
  const all = [...pools.values()];
  const limits = all.map(({ limit }) => limit);
  return all.filter(({ limit }) => limit.provider === provider && drawsOn(limit, model, limits, corrections));
};
/** Of the weeks that a model draws on, the one that is inside no other. */
export function weekOf({ pools }: Pick<Stands, "pools">, drawn: readonly PoolNow[]): PoolNow | null {
  const limits = [...pools.values()].map(({ limit }) => limit);
  return drawn.find(({ kind, limit }) => kind === "weekly" && outerOf(limit, limits) === null) ?? drawn.find(({ kind }) => kind === "weekly") ?? null;
}

/** When a reason is over. `null` when nobody can say. */
interface Reason {
  readonly blocker: Blocker;
  readonly clears: Reopening | null;
}
const written = (at: Seconds, about: boolean): Reopening => ({ at: new Date(at * 1000).toISOString().replace(".000Z", "Z"), about });
/** When a pool resets: as the provider named it, or before that when a person expects one. `null` for one that has not begun. */
const resetOf = ({ expectedReset, planUntil, resetsAt }: PoolNow): Reopening | null => (resetsAt === null ? null : expectedReset?.state === "expected" && planUntil !== resetsAt ? { ...written(expectedReset.at, true), expected: true } : written(resetsAt, false));

/** What a limit shorter than a day says to some work. What is set aside for the work itself is never counted. */
function shortCheck(pool: PoolNow, { claims, combined, reservations, short, at: worked, now: at = worked }: Stands, asked: Pick<Asked, "budget" | "slice" | "isStart" | "work-type" | "model" | "provider">, overrides: readonly ActiveOverride[]): Check {
  const found = short.get(pool.id);
  const on: ShortPool = { provider: pool.limit.provider, used: pool.used!, resetsAt: pool.resetsAt, length: pool.limit.length!, capacityUsd: found?.capacityUsd ?? null };
  // A reservation for a sub-slice is for the work in it, and work is asked for by its budget.
  const budget = asked.budget;
  const own = reservations.map((one) => (one.budget === asked.slice ? { ...one, budget } : one));
  const used = new Map(found?.used);
  if (asked.slice != null && used.has(asked.slice)) used.set(budget, used.get(budget) ?? used.get(asked.slice)!);
  const holdings = holdingsOn(own, on, { used, workedBetween: (id, from, until) => (found?.worked.get(id) ?? []).some((span) => span.from < until && (span.until ?? Infinity) > from) }, at);
  const asking = { budget, override: overrides.length === 0 ? null : { confirmsReservations: overrides.some(({ confirmsReservations }) => confirmsReservations === true) } };
  /** Before it has begun, only a reservation or another start gives a reason to wait. Without one no reset would ever let in what is too large for the whole of it. */
  const ofBegun = (check: Check, others: readonly Start[]): Check => (pool.resetsAt === null && check.holdings.length === 0 && others.length === 0 ? { ...check, isHeld: false, recheckAt: null } : check);
  if (asked.isStart !== true) return ofBegun(checkTurn(holdings, on, asking, at), []);
  const live: Start[] = claims.filter((claim) => claim.isReservation === true && claim.provider === pool.limit.provider).map((claim) => ({ id: claim.id!, budget: claim.budget, expectedUsd: claim.usd === null ? null : remainsOf(claim, combined) }));
  return ofBegun(checkStart(holdings, on, asking, { id: "", expectedUsd: expectedUsd(combined, asked["work-type"], asked.model) }, live, at), live);
}

const clock = (at: Seconds): string => `${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Everything of one provider limit that blocks some work, in the order in which a person is told. `returns` is what its budget may take from the reserve. */
function onPool(pool: PoolNow, standing: Stands, asked: Asked, overrides: readonly ActiveOverride[], returns: () => number): { readonly reasons: Reason[]; readonly crosses?: Crossing } {
  const { limit, kind, used, types } = pool;
  const { reserve } = standing.combined;
  const reasons: Reason[] = [];
  const add = (blocker: Blocker["kind"], text: string, clears = resetOf(pool), reservation: ReservationId | null = null): void => {
    reasons.push({ blocker: { kind: blocker, text: clears?.expected === true ? `${text}, and a reset is expected before its own` : text, pool: pool.id, reservation }, clears });
  };
  const isOverridden = overrides.length > 0;
  const isFull = used !== null && used >= 100 && pool.resetsAt !== null;
  const what = kind === "short" ? windowNameOf(limit) : "limit";
  if (isFull) add("provider-limit", `${ownLimit(limit, what)} is reached`);
  /** What lets work past the reserve leaves the last of a limit alone, so that what runs already can end. */
  const isNearEnd = used !== null && !isFull && used >= OVERRIDE_CEILING;
  const nearEnd = (): void => add("provider-limit", `${ownLimit(limit, what)} is nearly reached, at ${tenth(used!)}`);

  if (kind === "short") {
    if (used === null) return { reasons };
    const check = shortCheck(pool, standing, asked, overrides);
    if (!check.isHeld || isFull) return { reasons, ...(check.crosses === null ? {} : { crosses: check.crosses }) };
    if (isOverridden && isNearEnd) nearEnd();
    else if (check.holdings.length > 0 && used < SHORT_CEILING) {
      const { reservation, window } = check.holdings[0]!;
      const whose = standing.combined.budgets.get(reservation.budget)?.name ?? standing.combined.parts.get(reservation.budget)?.name ?? reservation.name;
      add("time-reservation", `${startsWithItsOf(limit, windowNameOf(limit))} reserves ${tenth(check.reservedPct)} remaining for ${whose} until ${clock(window.until)}`, check.recheckAt === null ? resetOf(pool) : written(check.recheckAt, true), reservation.id);
    } else if (used >= SHORT_CEILING) add("short-pool", `${startsWithItsOf(limit, windowNameOf(limit))} is nearly full, at ${tenth(used)}`);
    // What starts have set aside fills the rest of it.
    else add("short-pool", `What is set aside for other starts fills ${itsOf(limit, windowNameOf(limit))}, which is at ${tenth(used)}`, check.recheckAt === null ? resetOf(pool) : written(check.recheckAt, true));
    return { reasons, ...(check.crosses === null ? {} : { crosses: check.crosses }) };
  }

  // Without a reserve, only the provider's own limit is left to stop anything.
  if (!isFull && reserve > 0 && used !== null && used >= 100 - reserve - NEARLY) {
    const isLetBy = isOverridden || returns() > NEARLY;
    if (isLetBy && isNearEnd) nearEnd();
    else if (!isLetBy) add("reserve", `${nameOf(limit) === fullNameOf(limit) ? nameOf(limit) : startsWithItsOf(limit, "week")} is down to its reserve, ${tenth(reserve)}`);
  }
  const type = asked["work-type"];
  const old = type === null ? undefined : types.get(type);
  if (!isOverridden && old?.cap != null && isUsedUp({ share: old.cap, ordinary: old.used })) add("old-limit", old.cap === 0 ? `${typeName(type!)} has no share of ${itsOf(limit, "week")}` : `${typeName(type!)} has used its ${tenth(old.cap)} of ${itsOf(limit, "week")}`);
  return { reasons };
}

/** Everything of combined capacity that blocks some work of a budget. None of it is about a provider. */
function onBudget(standing: Stands, stand: Stand, asked: Pick<Asked, "budget" | "slice" | "isStart" | "isAutomation" | "startId" | "thread" | "run" | "messageId">): Reason[] {
  const { combined } = standing;
  const { budget, slice } = asked;
  const own = combined.budgets.get(budget);
  const reasons: Reason[] = [];
  const add = (kind: Blocker["kind"], text: string, opensAt: Seconds | null): void => void reasons.push({ blocker: { kind, text, pool: null, reservation: null }, clears: opensAt === null ? null : written(opensAt, true) });
  if (!stand.isOpen(budget, standing.claims.some((claim) => claim.isReservation === true && ownClaims(asked)(claim)))) {
    const who = workFor(combined, budget);
    add("budget", own === undefined || own.share <= 0 ? `${who} has no rolling share` : `${who} has used its ${tenth(own.share)} rolling share`, own?.opensAt ?? null);
  }
  if (slice != null && stand.isPartUsedUp(slice)) {
    const part = combined.parts.get(slice)!;
    add("sub-slice", part.share <= 0 ? `${part.name} has no share of ${own?.name ?? "its budget"}` : `${part.name} has used its ${tenth(part.share)} of ${own?.name ?? "its budget"}`, part.opensAt);
  }
  if ((asked.isAutomation === true || asked.isStart === true) && stand.isNarrowed(budget) && isPlaceTaken(standing, asked)) {
    add("narrowed", `Another automated run holds ${budget === UNASSIGNED_BUDGET ? "the one place for work without a budget" : `${workFor(combined, budget)}'s one place`}`, null);
  }
  return reasons;
}

/** Whether another automated run has the one place of a narrowed budget. */
function isPlaceTaken({ narrowedHolders = [] }: Stands, { budget, isStart = false, startId = null, thread, run, messageId = null }: Pick<Asked, "budget" | "isStart" | "startId" | "thread" | "run" | "messageId">): boolean {
  const isPlaceholder = (holder: NarrowedHolder): boolean => holder.startId === null && holder.thread === "" && holder.run === null && holder.messageId == null;
  const isOwn = (holder: NarrowedHolder): boolean => {
    if (isStart) return false;
    if (startId !== null && (holder.startId === startId || isPlaceholder(holder))) return true;
    if (thread === undefined || holder.workspace !== thread.workspace || holder.thread !== thread.thread) return false;
    return holder.messageId != null ? messageId !== null && holder.messageId === messageId : run != null && holder.run === run;
  };
  return narrowedHolders.some((holder) => holder.budget === budget && !isOwn(holder));
}

/** When all of some reasons are over: at the latest of their times, and at no known one when a reason has none. Whatever says a time for several reasons takes it from here. */
export const whenAllAreOver = (times: readonly (Reopening | null)[]): Reopening | null =>
  times.reduce((last, one) => (last === null || one === null ? null : Date.parse(one.at) > Date.parse(last.at) || (one.at === last.at && one.expected) ? one : last));

/** When something is worth another look at the latest, where nobody knows when it is over: in a day, at a full hour, so that it is said alike for a while. */
export const lookAgainAt = (now: Seconds): Seconds => Math.ceil((now + DAY) / HOUR) * HOUR;

/** When everything is over, and when nobody can say that, a time at which it is worth another look, which T3 Code and the gateway need. */
function decided(reasons: readonly Reason[], { at: worked, now: at = worked }: Pick<Stands, "at" | "now">): Pick<Decision, "reasons" | "reopens" | "atLatest"> {
  const blockers = reasons.map(({ blocker }) => blocker);
  if (reasons.length === 0) return { reasons: blockers, reopens: null };
  const reopens = whenAllAreOver(reasons.map(({ clears }) => clears));
  if (reopens !== null) return { reasons: blockers, reopens };
  const known = reasons.flatMap(({ clears }) => (clears === null ? [] : [clears]));
  return { reasons: blockers, reopens, atLatest: known.length === 0 ? written(lookAgainAt(at), true).at : whenAllAreOver(known)!.at };
}

export const NOTHING: Decision = { reasons: [], reopens: null, budget: null, aside: null, overrides: [] };

/**
 * Says what blocks a start or a turn, on every limit that its model draws on and on combined capacity, and when nothing
 * will. Nothing else in Broam decides that: gates are what it says of one budget or one limit, and the page, the hook and
 * the composer show it.
 */
export function decide(standing: Stands, asked: Asked, corrections: Corrections): Decision {
  const { budget, provider, model, isHeld } = asked;
  if (!standing.isLimited || !isHeld) return NOTHING;
  const { combined, claims } = standing;
  const drawn = drawnOn(standing, provider, model, corrections);
  const week = weekOf(standing, drawn);
  const overrides = overridesFor(standing, asked.thread, asked.ancestors);
  const stand = new Stand(combined, claims, notCounted(claims, asked));
  const limits = drawn.filter(canBlock).map((pool) => onPool(pool, standing, asked, overrides, () => stand.returningOf(budget)));

  const release = releaseFor(standing, week?.id ?? null, asked);
  const windfall = week === null ? undefined : combined.windfalls.get(week.id);
  const isFree = overrides.length > 0 || (windfall !== undefined && windfall.expiring + windfall.refill > NEARLY);
  const isCovered = isFree || release !== null;
  const reasons = [...limits.flatMap((one) => one.reasons), ...(isCovered ? [] : onBudget(standing, stand, asked))];

  const crosses = limits.find((one) => one.crosses !== undefined)?.crosses;
  const more = { budget, overrides, ...(stand.isNarrowed(budget) ? { isNarrowed: true } : {}), ...(crosses === undefined ? {} : { crosses }) };
  if (reasons.length > 0) return { ...decided(reasons, standing), ...more, aside: null };
  // The run of a start has something set aside already.
  const isReserved = claims.some((claim) => claim.isReservation === true && ownClaims(asked)(claim));
  const isOnRelease = !isFree && release !== null;
  const aside = !isReserved && (isOnRelease || (!isFree && stand.isUsedUp(budget))) ? { slice: asked.slice ?? null, usd: expectedUsd(combined, asked["work-type"], model), release: isOnRelease ? release : null } : null;
  return { ...NOTHING, ...more, aside };
}

/** What an admitted start sets aside, and the ready release that is to pay for it where one is. Nothing under an override, which pays for it, and where nothing holds the workspace. */
export function reserveFor(standing: Stands, asked: Asked, corrections: Corrections): Aside | null {
  if (!standing.isLimited || !asked.isHeld || overridesFor(standing, asked.thread, asked.ancestors).length > 0) return null;
  const week = weekOf(standing, drawnOn(standing, asked.provider, asked.model, corrections));
  return { slice: asked.slice ?? null, usd: expectedUsd(standing.combined, asked["work-type"], asked.model), release: releaseFor(standing, week?.id ?? null, asked) };
}

/** Whether some work waits only for its budget to borrow, so that a turn to do that would be of use to it. */
export function needsLoan(standing: Stands, asked: Omit<Asked, "isHeld">, corrections: Corrections): boolean {
  const { combined, claims, isLimited } = standing;
  const stand = new Stand(combined, claims, notCounted(claims, asked));
  if (!isLimited || !stand.isUsedUp(asked.budget) || !stand.mayBorrow(asked.budget)) return false;
  return decide(standing, { ...asked, isHeld: true }, corrections).reasons.every(({ kind }) => kind === "budget");
}

/** What a budget has left for work on one model without taking from the reserve, in percent of its week, or `null` when something blocks it or no weekly pool fits. */
export function roomOn(standing: Stands, asked: Omit<Asked, "isHeld">, corrections: Corrections, minLeft: number = NEARLY): { readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null {
  if (!standing.isLimited) return null;
  // Going on with another provider takes nothing from the reserve, so no override of the thread counts there.
  const decision = decide(standing.overrides.length === 0 ? standing : { ...standing, overrides: [] }, { ...asked, isHeld: true }, corrections);
  const weekly = drawnOn(standing, asked.provider, asked.model, corrections).filter(({ kind }) => kind === "weekly");
  const pool = weekOf(standing, weekly);
  if (decision.reasons.length > 0 || pool === null) return null;
  const left = Math.min(...weekly.map((one) => leftForStart(one, standing, asked.budget).left));
  return left < minLeft - NEARLY ? null : { pool, left, decision };
}

/** What a new start of a budget could use of one weekly limit now, in percent of that: what the limit has above its reserve, and no more than the budget has left or can borrow. */
export function leftForStart({ id, used }: PoolNow, { combined, claims }: Pick<Stands, "combined" | "claims">, budget: BudgetId): { readonly left: number; readonly borrows: boolean } {
  const stand = new Stand(combined, claims);
  const [left, rate] = [stand.leftOf(budget), combined.rates.get(id)];
  const above = used === null ? Infinity : Math.max(0, 100 - combined.reserve - used);
  return { left: left === null || rate === undefined ? above : Math.min(above, left / rate), borrows: stand.isUsedUp(budget) && stand.mayBorrow(budget) };
}

/** The gate of a budget on combined capacity, for every provider alike. */
export function budgetGate(standing: Stands, budget: BudgetId): { readonly state: "open" | "narrowed" | "closed"; readonly reasons: readonly Blocker[]; readonly reopens: Reopening | null } & Pick<Decision, "atLatest"> {
  const { combined, claims, isLimited } = standing;
  if (!isLimited) return { state: "open", reasons: [], reopens: null };
  const stand = new Stand(combined, claims);
  const reasons = onBudget(standing, stand, { budget });
  if (reasons.length > 0) return { state: "closed", ...decided(reasons, standing) };
  if (!stand.isNarrowed(budget)) return { state: "open", reasons: [], reopens: null };
  return { state: "narrowed", reasons: [{ kind: "narrowed", text: `${workFor(combined, budget)} is narrowed to one automated run at a time`, pool: null, reservation: null }], reopens: null };
}
/** The gate of a sub-slice, beside which its work needs that of its budget. */
export function partGate(standing: Stands, slice: BudgetId): { readonly state: "open" | "narrowed" | "closed"; readonly reasons: readonly Blocker[]; readonly reopens: Reopening | null } {
  const { combined, claims, isLimited } = standing;
  const part = combined.parts.get(slice)!;
  const reasons = isLimited ? onBudget(standing, new Stand(combined, claims), { budget: part.parent, slice }).filter(({ blocker }) => blocker.kind === "sub-slice") : [];
  return reasons.length === 0 ? { state: "open", reasons: [], reopens: null } : { state: "closed", ...decided(reasons, standing) };
}
/** How many points before a limit stops ordinary work it counts as scarce. */
export const SCARCE = 5;
/** Whether a provider's limit lets ordinary work through, whichever budget it is of. What a reservation keeps is not in it. A narrowed one still lets everything through, and says that it will not for long. */
export function guardOf(standing: Stands, pool: PoolNow): { readonly state: "open" | "narrowed" | "closed"; readonly reasons: readonly Blocker[]; readonly reopens: Reopening | null } {
  if (!standing.isLimited || !canBlock(pool)) return { state: "open", reasons: [], reopens: null };
  const asked: Asked = { budget: "", "work-type": null, provider: pool.limit.provider, model: null, isHeld: true };
  const { reasons } = onPool(pool, { ...standing, reservations: [] }, asked, [], () => 0);
  if (reasons.length > 0) return { state: "closed", ...decided(reasons, standing) };
  const { kind, limit, used } = pool;
  const [closesAt, what] = kind === "short" ? [SHORT_CEILING, tenth(SHORT_CEILING)] : [100 - standing.combined.reserve, standing.combined.reserve > 0 ? `its reserve, ${tenth(standing.combined.reserve)}` : "its end"];
  if (used === null || used < closesAt - SCARCE) return { state: "open", reasons: [], reopens: null };
  const name = kind === "short" ? startsWithItsOf(limit, windowNameOf(limit)) : nameOf(limit) === fullNameOf(limit) ? nameOf(limit) : startsWithItsOf(limit, "week");
  return { state: "narrowed", reasons: [{ kind: kind === "short" ? "short-pool" : "reserve", text: `${name} is within ${SCARCE} points of ${what}`, pool: pool.id, reservation: null }], reopens: null };
}

/** The gate of a budget on a weekly pool, as 0.2 speaks of one: closed while either of the two gates is that its work on this limit meets. `budget` is the budget's path. */
export function gateOf(standing: Stands, budget: string, id: PoolId): Gate {
  const own = budgetGate(standing, budgetOfPath(standing.combined, budget));
  const guard = guardOf(standing, standing.pools.get(id)!);
  const closed = [guard, own].filter(({ state }) => state === "closed");
  const here = (reasons: readonly Blocker[]): Gate["reasons"] => reasons.map(({ kind, text }) => ({ kind: kind === "old-limit" ? "type-cap" : kind === "time-reservation" ? "short-pool" : kind, text, pool: id }));
  if (closed.length > 0) {
    // 0.2 knows a time for every closed gate. Where there is none, it is when it is worth another look at the latest.
    const { resetsAt } = standing.pools.get(id)!;
    const reopens = whenAllAreOver(closed.map((one) => one.reopens)) ?? written(resetsAt ?? lookAgainAt(standing.at), true);
    return { budget, pool: id, state: "closed", reasons: here(closed.flatMap(({ reasons }) => reasons)), reopens };
  }
  return { budget, pool: id, state: own.state, reasons: here(own.reasons), reopens: own.reopens };
}

/** Whether a short limit is for what draws on a week. */
export const shortOf = (pools: Iterable<PoolNow>, week: PoolNow): PoolNow[] => [...pools].filter(({ limit }) => kindOf(limit) === "short" && isShortOf(limit, week.limit));
