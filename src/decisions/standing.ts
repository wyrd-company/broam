import { activeOverridesOf, type ActiveOverride } from "../allowances/overrides.ts";
import { byBudget as byBudgetId, openReleases, type OpenRelease } from "../allowances/releases.ts";
import type { Budgets } from "../budgets/budgets.ts";
import type { Combining, Waiting } from "../budgets/combining.ts";
import { byBudget, NOTHING_NOTED } from "../budgets/counting.ts";
import { budgetFor, capOn, reserveOn, type Division } from "../budgets/division.ts";
import { estimatesBy, leftOn, type Estimate } from "../budgets/estimates.ts";
import { borrowedOf, comesBack, inProportion, lendersOf, lentOf, loansOf, shareOut, totalOf, weigh, type Percents, type Weighed } from "../budgets/lending.ts";
import { isDownToReserve, reserveLeft } from "../budgets/payments.ts";
import { roundedParts, tenth } from "../budgets/tenths.ts";
import { expectedIn, waitingOn, type Expected, type Held, type HeldFor } from "../budgets/waiting.ts";
import type { BudgetId, Percent, PoolId, Share, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { attributions, type Attributions, type Counted, type StartFacts } from "../labels/attribution.ts";
import type { History, Labels } from "../labels/labels.ts";
import { expectedFor, GRACE, horizonOf, live, type Announcement, type Expected as ExpectedReset } from "../pools/expected-resets.ts";
import { forecastOf, type Forecast } from "../pools/forecast.ts";
import { kindOf, type Corrections, type LimitKind } from "../pools/limits.ts";
import { figureOf, type Charge } from "../pools/measure.ts";
import type { Measured, Pool, Pools, Purposes, WhoseOf } from "../pools/pools.ts";
import { promotionNow, promotionsOf, type RecordedPromotion } from "../pools/promotions.ts";
import { DAY, INTERVAL, type Limit, type Promotion, type Seconds } from "../pools/types.ts";
import type { Purpose, Store } from "../store/store.ts";
import type { StoredRelease } from "../store/turn-store.ts";
import type { Reservation } from "../time-reservations/schedule.ts";
import type { Claim, StoredRunSpan } from "../turns/types.ts";
import { borrowersOf, type Borrower } from "./borrowers.ts";
import { liveClaims } from "./claims.ts";
import { Stand, type Combined } from "./combined.ts";
import { needsLoan } from "./decisions.ts";

/** What a budget has of a weekly pool beside its epics, and what it used of that. */
export interface SliceNow {
  readonly share: Share;
  /** Everything charged to it. */
  readonly used: number;
  /** The part that its share and loans paid. Its gate is about this alone. */
  readonly ordinary: number;
  /** Whether it borrows once its share is used. */
  readonly borrows: boolean;
  /** What it may have back from the reserve now that the pool is down to that, or would if it were. */
  readonly back: number;
  /** The same as a page shows it: in tenths, so that everything on it adds up. */
  readonly shown: Shown;
}
export interface Shown {
  readonly used: Percent;
  readonly borrowed: Percent;
  /** Who lent that. Nobody did when a budget passed its share while no other could lend. */
  readonly from: readonly { readonly budget: BudgetId; readonly lent: Percent }[];
  readonly lent: Percent;
}

export interface PoolNow {
  readonly id: PoolId;
  readonly limit: Limit;
  readonly kind: LimitKind;
  /** `null` while nothing is known of it. */
  readonly used: number | null;
  readonly beganAt: Seconds | null;
  /** `null` for a pool whose period has not begun, or that has none. It blocks nothing. */
  readonly resetsAt: Seconds | null;
  /** The entry covering this pool. Only a live one before the provider's reset shortens the plan. */
  readonly expectedReset: ExpectedReset | null;
  readonly planUntil: Seconds | null;
  readonly reserve: Share;
  /** What is really left of the reserve, or `null` while the pool's use is not known. */
  readonly reserveLeft: number | null;
  /** Every budget, in the order of a page. Empty for a pool that is not weekly. */
  readonly slices: ReadonlyMap<BudgetId, SliceNow>;
  /** What each work type that was used or has a cap used, with its cap. */
  readonly types: ReadonlyMap<WorkType, { readonly cap: Share | null; readonly used: number }>;
  /** The promotion that a person recorded of it and that goes on. */
  readonly promotion: Promotion | null;
  /** `borrowing` is what of it budgets are on course to borrow from now on. */
  readonly forecast: (Forecast & { readonly borrowing: number }) | null;
  /** What of its use is no budget's, as a page shows it. */
  readonly shown: { readonly outside: Percent | null; readonly before: Percent; readonly notDivided: Percent };
  /** Whether it was read for the first time in this period, after a person had divided the week. */
  readonly isNew: boolean;
}

/** What says whose a charge is and when it was made. */
type Work = Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null };

/** Everything that a decision depends on, at one time. It is worked out after each pass and each change, and whoever decides or answers reads it. */
export interface Standing {
  readonly at: Seconds;
  /** The end of the last interval that is in it. */
  readonly through: Seconds;
  /** What it was worked out from. */
  readonly measured: Measured;
  /** Whether a person has set a share or the reserve, or had set a limit by type of work in Broam 0.1. Until then nothing is blocked. */
  readonly isLimited: boolean;
  readonly division: Division;
  readonly pools: ReadonlyMap<PoolId, PoolNow>;
  /** The providers of whose limits nothing was read yet. They have no pool, so nothing blocks their work. */
  readonly unread: Measured["unread"];
  /** What runs that go on a loan have set aside. */
  readonly claims: readonly Claim[];
  /** Where every budget stands on combined capacity. */
  readonly combined: Combined;
  /** The open overrides, for decisions and turns. */
  readonly overrides: readonly ActiveOverride[];
  /** What each override has paid, in US dollars. */
  readonly overridePaid: ReadonlyMap<string, number>;
  /** What ready work was given and has not spent. */
  readonly releases: readonly OpenRelease[];
  /** What each release has paid. */
  readonly released: ReadonlyMap<string, number>;
  /** The parts of shorter limits that are kept for a budget at set times. */
  readonly reservations: readonly Reservation[];
  /** What is known of each limit that is shorter than a day, where there are reservations. */
  readonly short: ReadonlyMap<PoolId, ShortNow>;
  /** What planning said that epics take, those without a budget included. */
  readonly estimates: readonly Estimate[];
  /** Whose a charge is, and what it was for, by what budgets cover now. */
  readonly workOf: (charge: Work) => ReturnType<WhoseOf> & { readonly purpose: Purpose };
}

/** What the budgets with a reservation did on a limit that is shorter than a day. */
export interface ShortNow {
  /** What all of it holds in US dollars, or `null` while nothing says it. */
  readonly capacityUsd: number | null;
  /** What each budget and sub-slice used of its present window, in percent. */
  readonly used: ReadonlyMap<string, number>;
  /** When work of each budget that gives its time back was measured or ran. */
  readonly worked: ReadonlyMap<string, readonly { readonly from: Seconds; readonly until: Seconds | null }[]>;
}

/** A claim with whether its run goes on, as far as its server shows that now. */
export type GoingClaim = Claim & {
  readonly isRunning: boolean;
  /** For a start: what says whom it is for now, in the place of `budget`. */
  readonly start?: StartFacts;
};
/** What is known where turns are decided. */
export interface Going {
  readonly held: readonly Held[];
  readonly claims: readonly GoingClaim[];
  /** Run spans from `TurnStore.run_span`, handed into counting on each pass. */
  readonly runSpans?: readonly StoredRunSpan[];
  /** What ready work was given in the weeks that are kept. */
  readonly releases?: readonly StoredRelease[];
}

export interface Known {
  readonly measured: Measured;
  /** Since when people have set limits, or `null`. */
  readonly limitedSince: Seconds | null;
  readonly division: Division;
  readonly history: History;
  readonly whoseOf: WhoseOf;
  readonly purposeOf?: (charge: Work) => Purpose;
  /** What a run is expected to use of a pool, for what the pages of 0.2 foresee. */
  readonly expected: (pool: Pool) => Expected;
  readonly held: readonly HeldFor[];
  readonly corrections: Corrections;
  readonly planAt?: Seconds;
  readonly announcements?: ReadonlyMap<PoolId, Announcement>;
  readonly promotions?: readonly RecordedPromotion[];
  readonly estimates?: readonly Estimate[];
  /** What everything is decided by. */
  readonly decided: Pick<Standing, "combined" | "claims" | "overrides" | "overridePaid" | "releases" | "released" | "reservations" | "short">;
}

/** What is the same for every pool while one standing is worked out. */
interface Around extends Pick<Known, "planAt" | "division" | "expected" | "corrections" | "limitedSince" | "held"> {
  readonly at: Seconds;
  readonly isLimited: boolean;
  readonly workOf: Standing["workOf"];
  readonly limits: readonly Limit[];
  readonly announcements: ReadonlyMap<PoolId, Announcement>;
  readonly promotions: readonly RecordedPromotion[];
  readonly estimates: readonly Estimate[];
}

/** Divides what every pool measured between the budgets, by what the work was for, as the pages of 0.2 show it. */
export function standingOf({ measured, history, purposeOf, whoseOf, decided, announcements = new Map(), promotions = [], estimates = [], ...known }: Known): Standing {
  const { at, through } = measured;
  const workOf: Standing["workOf"] = (charge) => {
    const who = whoseOf(charge);
    return { ...who, purpose: purposeOf === undefined ? history.at(who, charge.interval) : purposeOf(charge) };
  };
  const isLimited = known.limitedSince !== null;
  const limits = measured.pools.map(({ limit }) => limit);
  return {
    ...decided, at, through, measured, unread: measured.unread, isLimited, division: known.division, estimates, workOf,
    pools: new Map(measured.pools.map((pool) => [pool.id, poolNow(pool, { ...known, at, isLimited, workOf, announcements, promotions, estimates, limits })])),
  };
}

/** Divides one pool between the budgets, with where they land. */
function poolNow(pool: Pool, { at, division, expected, corrections, limitedSince, isLimited, workOf, limits, held, announcements, planAt = at, promotions, estimates }: Around): PoolNow {
  const { id, limit, state, latest, previous, firstReadAt, noted } = pool;
  const kind = kindOf(limit);
  const present = state?.present ?? null;
  const used = state === null ? (latest?.used ?? null) : state.used;
  const resetsAt = present?.resetsAt ?? null;
  const expectedReset = kind === "weekly" && resetsAt !== null ? expectedFor(announcements, limit, limits, planAt, resetsAt) : null;
  const planUntil = expectedReset !== null && live(expectedReset) ? expectedReset.at : resetsAt;
  const plain = { id, limit, kind, used, beganAt: present?.start ?? null, resetsAt, expectedReset, planUntil, promotion: promotionNow(promotions, limit, at), isNew: limitedSince !== null && firstReadAt !== null && firstReadAt > limitedSince };
  if (kind !== "weekly") return { ...plain, reserve: 0, reserveLeft: null, slices: new Map(), types: new Map(), forecast: null, shown: { outside: 0, before: 0, notDivided: 0 } };

  const purposes = new Map<Work, Purpose>();
  const purposeOf = (charge: Work): Purpose => purposes.getOrInsertComputed(charge, () => workOf(charge).purpose);
  const budgetOf = (charge: Work): BudgetId => budgetFor(division, purposeOf(charge), charge.interval);
  const types = new Map<WorkType, number>([...division.caps.keys()].map((type) => [type, 0]));
  for (const charge of present?.charges ?? []) {
    const type = purposeOf(charge)["work-type"];
    if (type !== null) types.set(type, (types.get(type) ?? 0) + charge.percent);
  }

  const horizon = present === null ? undefined : horizonOf(expectedReset, present.to);
  const { own, courses } = weigh(state, previous, budgetOf, division, id, waitingOn(limit, expected(pool), held, division, limits, corrections), { ...(horizon === undefined ? {} : { planUntil: horizon }), promotions: promotionsOf(promotions, limit), left: leftOn(estimates, limit, limits, corrections, division) });

  // Until somebody has set a limit, nothing stops at a share, and so nothing is borrowed.
  const lenders = isLimited ? lendersOf(loansOf(own), byBudget(division, noted.parts)) : new Map<BudgetId, Percents>();
  const had = byBudget(division, noted.back);
  const lentBy = lentOf(lenders);
  const reserve = reserveOn(division, null);
  const left = used === null ? null : reserveLeft({ reserve, drawn: noted.drawn, used });
  const back = new Map([...own].map(([budget, { share, ordinary }]) => [budget, comesBack({ share, ordinary, lent: lentBy.get(budget) ?? 0, back: had.get(budget) ?? 0, left: left ?? 0 })]));
  const isDown = isDownToReserve({ used, reserveLeft: left });

  // Where everything lands: first with every budget closing at its share, and then with what is on course to be lent.
  const closing = (more: Percents) => (budget: string): number => {
    const { share, ordinary } = own.get(budget)!;
    return !isLimited ? Infinity : isDown ? ordinary + back.get(budget)! : Math.max(share, ordinary) + (more.get(budget) ?? 0);
  };
  const alone = courses === null ? null : forecastOf(courses, closing(new Map()));
  const onCourse = alone === null || left === null || !isLimited || isDown ? 0 : Math.max(0, Math.min(totalOf([...own.values()].map(({ spare }) => spare)) - totalOf(loansOf(own)), 100 - left - alone.pool.forecast));
  const more = shareOut(onCourse, [...own].map(([budget, one]) => {
    const course = courses?.budgets.get(budget);
    const heading = course === undefined ? 0 : course.ordinary + course.heading - course.used;
    return { id: budget, share: one.share, borrowed: borrowedOf(one), wants: one.borrows ? heading - Math.max(one.share, one.ordinary) : 0 };
  }));
  const forecast = courses === null ? null : { ...forecastOf(courses, closing(more)), borrowing: totalOf(more) };

  const { slices: shown, ...rest } = shownOf(pool, own, lenders, used);
  const slices = new Map([...own].map(([budget, { share, used: all, ordinary, borrows }]): [BudgetId, SliceNow] => [budget, { share, used: all, ordinary, borrows, back: back.get(budget)!, shown: shown.get(budget)! }]));
  return { ...plain, reserve, reserveLeft: left, slices, types: new Map([...types].map(([type, sum]) => [type, { cap: capOn(division, type, id), used: sum }])), forecast, shown: rest };
}

/** Rounds everything that a page shows of a pool together: what each budget used adds up with the rest to what the pool used, and who lent it to what was borrowed. */
function shownOf({ state }: Pool, own: Weighed["own"], lenders: ReadonlyMap<BudgetId, Percents>, used: number | null): PoolNow["shown"] & { readonly slices: ReadonlyMap<BudgetId, Shown> } {
  const present = state?.present ?? null;
  // The use of a week that has not begun is nobody's.
  const { outside, before, notDivided } = used === null ? { outside: null, before: 0, notDivided: 0 } : state === null || present === null ? { outside: 0, before: 0, notDivided: used } : { outside: present.outside, before: present.before, notDivided: state.notDivided };
  const rounded = roundedParts(used ?? 0, [...[...own.values()].map((one) => one.used), outside ?? 0, before, notDivided]);
  const lent = new Map<BudgetId, number>();
  const slices = [...own].map(([budget, one], index) => {
    const all = rounded[index]!;
    // What an allowance paid is neither its share's nor borrowed.
    const borrowed = borrowedOf(one) > 0 ? Math.max(0, tenth(all - tenth(one.used - one.ordinary) - one.share)) : 0;
    const parts = [...inProportion(borrowed, lenders.get(budget) ?? new Map())];
    const tenths = roundedParts(borrowed, parts.map(([, part]) => part));
    const from = parts.map(([lender], part) => ({ budget: lender, lent: tenths[part]! })).filter((part) => part.lent > 0);
    for (const part of from) lent.set(part.budget, (lent.get(part.budget) ?? 0) + part.lent);
    return [budget, { used: all, borrowed, from }] as const;
  });
  const [shownOutside, shownBefore, shownNotDivided] = rounded.slice(own.size);
  return { outside: outside === null ? null : shownOutside!, before: shownBefore!, notDivided: shownNotDivided!, slices: new Map(slices.map(([budget, one]) => [budget, { ...one, lent: tenth(lent.get(budget) ?? 0) }])) };
}

/** When the first of the weeks that go on will end, or `null` when none does. */
export function nextReset({ pools }: Pick<Standing, "pools">): Seconds | null {
  const resets = [...pools.values()].flatMap(({ kind, resetsAt }) => (kind === "weekly" && resetsAt !== null ? [resetsAt] : []));
  return resets.length === 0 ? null : Math.min(...resets);
}

/** When a plan changes by the clock alone. A pass still has to see a reading to end the entry or mark it missed. */
export function nextPlanChange({ pools }: Pick<Standing, "pools">): Seconds {
  let next = Infinity;
  for (const { expectedReset: entry } of pools.values()) {
    if (entry?.state === "expected") next = Math.min(next, entry.at);
    if (entry?.state === "due") next = Math.min(next, entry.at + GRACE);
  }
  return next;
}

interface Parts {
  readonly pools: Pick<Pools, "latest">;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly combining: Combining;
  readonly store: Store;
  readonly purposes: Purposes;
  /** What is known now where turns are decided. */
  readonly going: () => Going;
  readonly corrections: Corrections;
  readonly clock: () => Seconds;
  /** What has to look again when something can have changed. */
  readonly refreshed?: () => void;
}

/**
 * What is so once some time has passed, also before the next pass has worked it out. From its advertised reset on a
 * pool's week is over. The new one has not begun until something shows it, and blocks nothing. Whoever decides from a copy
 * of where everything stands needs this too.
 */
export function asTimePasses<Stands extends Pick<Standing, "at" | "pools" | "overrides" | "releases" | "combined"> & Partial<Pick<Standing, "measured" | "short">>>(standing: Stands, now: Seconds): Stands {
  const isPast = ({ resetsAt }: PoolNow): boolean => resetsAt !== null && resetsAt <= now;
  const isDue = ({ expectedReset }: PoolNow): boolean => expectedReset?.state === "expected" && expectedReset.at <= now;
  const hasOpened = ({ opensAt }: { readonly opensAt: Seconds | null }): boolean => opensAt !== null && opensAt <= now;
  const { combined } = standing;
  const overrides = standing.overrides.filter(({ until }) => until > now);
  const isSame = ![...standing.pools.values()].some((pool) => isPast(pool) || isDue(pool)) && ![...combined.budgets.values(), ...combined.parts.values()].some(hasOpened) && overrides.length === standing.overrides.length;
  if (isSame) return standing;
  const measured = standing.measured && { ...standing.measured, pools: standing.measured.pools.map((pool): Pool => {
    const { state } = pool;
    if (state === null || state.present === null || state.present.resetsAt > now) return pool;
    return { ...pool, previous: state.present, state: { status: "not-begun", used: 0, estimated: true, readAt: state.readAt, notDivided: 0, present: null }, charges: [], noted: NOTHING_NOTED };
  }) };
  const windfalls = new Map(combined.windfalls);
  const pools = new Map([...standing.pools].map(([id, pool]): [PoolId, PoolNow] => {
    // A copy sent to the turn worker must never promise a reopening in the past.
    if (!isPast(pool)) return [id, isDue(pool) ? { ...pool, expectedReset: { ...pool.expectedReset!, state: "due" as const } } : pool];
    // What would have been lost at the reset is lost, and what an earlier one had given back ends with it.
    windfalls.delete(id);
    const slices = new Map([...pool.slices].map(([budget, { share, borrows }]) => [budget, { share, borrows, used: 0, ordinary: 0, back: 0, shown: { used: 0, borrowed: 0, from: [], lent: 0 } }] as const));
    const types = new Map([...pool.types].map(([type, { cap }]) => [type, { cap, used: 0 }] as const));
    return [id, { ...pool, used: 0, beganAt: null, resetsAt: null, expectedReset: null, planUntil: null, reserveLeft: pool.reserveLeft === null ? null : reserveLeft({ reserve: pool.reserve, drawn: 0, used: 0 }), slices, types, forecast: null, shown: { outside: 0, before: 0, notDivided: 0 } }];
  }));
  // Enough has aged out by the time that was foreseen for it, also when nothing has worked that out yet.
  const aged = <One extends { readonly share: number; readonly spent: number; readonly opensAt: Seconds | null }>(one: One, whole: number): One => (hasOpened(one) ? { ...one, opensAt: null, spent: Math.min(one.spent, Math.max(0, (one.share / 100) * whole * (1 - 1e-6))) } : one);
  const budgets = new Map([...combined.budgets].map(([id, one]) => [id, aged(one, combined.capacity ?? 0)] as const));
  const parts = new Map([...combined.parts].map(([id, one]) => [id, aged(one, ((budgets.get(one.parent)?.share ?? 0) / 100) * (combined.capacity ?? 0))] as const));
  // What was used of a short limit is no part of its next window, so a reservation keeps all of its room there.
  const short = standing.short && new Map([...standing.short].map(([id, one]) => [id, pools.get(id)?.resetsAt == null ? { ...one, used: new Map() } : one] as const));
  return { ...standing, pools, overrides, ...(short && { short }), combined: { ...combined, budgets, parts, windfalls }, releases: standing.releases.filter(({ pool }) => pool === null || pools.get(pool)?.resetsAt != null), ...(measured && { measured }) };
}

/** What a page says of time reservations looks this far back for work that keeps one. */
const LOOKS_BACK = 2 * DAY;

/** Keeps where everything stands, so that nobody who answers or decides has to work it out. */
export class Standings {
  readonly #parts: Parts;
  #now: Standing;
  #expected: { readonly of: Measured; readonly byPool: Map<PoolId, Expected> } | undefined;
  #borrower: Borrower | null;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#borrower = parts.store.borrowers().get(COMBINED) ?? null;
    this.#now = this.work();
  }

  /** Where everything stands at this moment. */
  get now(): Standing {
    const now = this.#parts.clock();
    return (this.#now = nextPlanChange(this.#now) <= now ? this.work() : asTimePasses(this.#now, now));
  }

  /** Works it out again, after a pass or a change, and keeps whose turn it is to borrow. */
  refresh(): void {
    this.#now = this.work();
    const { borrower } = this.#now.combined;
    if (JSON.stringify(borrower) !== JSON.stringify(this.#borrower)) this.#parts.store.keepBorrower(COMBINED, borrower);
    this.#borrower = borrower;
    this.#parts.refreshed?.();
  }

  /** Works it out from what is set at this moment, and keeps nothing. */
  work(): Standing {
    const { pools, budgets, labels, store, purposes, going: read, corrections, clock } = this.#parts;
    const now = clock();
    const { whoseOf, purposeOf } = purposes()(Infinity);
    const joined = new Set(store.workspaces().map(({ id }) => id));
    const going = read();
    const held = going.held.filter(({ workspace }) => joined.has(workspace));
    const history = labels.history();
    const known = { measured: pools.latest, limitedSince: budgets.limitedSince(), division: budgets.now().division, history, whoseOf, purposeOf, planAt: now, announcements: store.expectedResets(), promotions: store.promotions(), estimates: estimatesBy(store.estimates()), corrections };
    const decided = this.#decided(going, held, joined, now);
    const standing = standingOf({ ...known, decided, held: held.map((one) => ({ ...one, label: one.label ?? history.present(one) })), expected: (pool) => this.#expectedOf(pool, known) });
    return asTimePasses({ ...standing, combined: { ...standing.combined, borrower: this.#nextBorrower(standing, held, going, joined, now) } }, now);
  }

  /** What everything is decided by, but for whose turn it is to borrow. */
  #decided({ claims, releases: given = [], runSpans = [] }: Going, held: readonly Held[], joined: ReadonlySet<string>, now: Seconds): Known["decided"] {
    const { store, combining, pools: { latest } } = this.#parts;
    const { books } = store;
    const by = attributions(store);
    const counted = placed(claims, by).filter(({ workspace }) => joined.has(workspace));
    const own = liveClaims(counted, latest.through, now);
    const waiting = held.map((one): Waiting => ({ id: one.id ?? `${one.workspace}
${one.thread}`, ...placeOf(one.start === undefined ? by.of(one.workspace, one.thread) : by.ofStart(one.workspace, one.start)), type: one.start === undefined ? by.reportedType(one.workspace, one.thread) : one.start.workType, model: one.model }));
    const combined = combining.now({ now, waiting, claims: own, borrower: this.#borrower, by });
    const [released, overridePaid] = [books.paidBy("release"), books.paidBy("override")];
    const weeks = new Map(latest.pools.flatMap(({ id, state }) => (state?.present == null ? [] : [[id, state.present.start] as const])));
    const reservations = books.reservations().filter(({ enabled }) => enabled);
    return {
      combined,
      claims: own,
      overrides: activeOverridesOf(store.overrides(), overridePaid, combined.capacity, now, store.removals()),
      releases: openReleases(byBudgetId(given, combined.paths), released, now, { weeks, isActive: (id) => combined.budgets.has(id) }),
      overridePaid,
      released,
      reservations,
      short: reservations.length === 0 ? new Map() : shortNow(latest, reservations, runSpans, by, this.#parts.purposes()(Infinity).whoseOf, now),
    };
  }

  /** Settles whose turn it is to borrow, by what would go on with it. */
  #nextBorrower(standing: Standing, held: readonly Held[], { claims }: Going, joined: ReadonlySet<string>, now: Seconds): Borrower | null {
    const { combined } = standing;
    const { capacity } = combined;
    const before = new Map(this.#borrower === null ? [] : [[COMBINED, this.#borrower]]);
    if (capacity === null || !standing.isLimited) return null;
    const by = attributions(this.#parts.store);
    const { labels, corrections } = this.#parts;
    const history = labels.history();
    const works = held.filter(({ goesOn }) => goesOn).flatMap(({ id, workspace, thread, provider, model, start, overrideThread }) => {
      const lineage = id === undefined ? thread : overrideThread;
      const place = placeOf(start === undefined ? by.of(workspace, thread) : by.ofStart(workspace, start));
      const asked = {
        ...place,
        "work-type": start === undefined ? by.reportedType(workspace, thread) : start.workType,
        provider,
        model,
        ...(start === undefined ? {} : { isStart: true }),
        ...(lineage === undefined ? {} : { thread: { workspace, thread: lineage }, ancestors: history.ancestorsOf(workspace, lineage) }),
      };
      return needsLoan(standing, asked, corrections) ? [{ budget: place.budget, pools: [COMBINED] }] : [];
    });
    const stand = new Stand(combined, standing.claims);
    const waiting = [...combined.budgets.values()].filter(({ id }) => stand.mayBorrow(id) && stand.isUsedUp(id)).map(({ id }) => ({ budget: id, load: stand.loanOf(id) / stand.allowanceOf(id)! }));
    // A run can have ended and been measured since the last look. Its claim sets nothing aside any more, and still says when the turn was used.
    const used = placed(claims, by).filter(({ release, isReservation, usd }) => release == null && (isReservation !== true || usd !== null)).map((claim) => ({ ...claim, parts: { [COMBINED]: claim.usd ?? 0 } }));
    return borrowersOf({ pools: [{ id: COMBINED, left: (stand.lendable / capacity) * 100, waiting }], works, claims: used, before, now, joined }).get(COMBINED)!.turn;
  }

  /** What runs are expected to use changes only with what was measured. */
  #expectedOf(pool: Pool, { measured, history, whoseOf, purposeOf }: Pick<Known, "measured" | "history" | "whoseOf" | "purposeOf">): Expected {
    if (this.#expected?.of !== measured) this.#expected = { of: measured, byPool: new Map() };
    return this.#expected.byPool.getOrInsertComputed(pool.id, () => expectedIn(pool.state?.present ?? null, pool.before(), whoseOf, (charge) => (purposeOf === undefined ? history.at(whoseOf(charge), charge.interval) : purposeOf(charge))["work-type"]));
  }
}
/** What the turn to borrow is kept under. There is one, for all providers together. */
const COMBINED = "";
const placeOf = ({ budget, slice }: Counted): { readonly budget: string; readonly slice: string | null } => ({ budget: budget.id, slice: slice?.id ?? null });
/** What starts have set aside counts for whom they are for now, which can have changed since. */
const placed = (claims: readonly GoingClaim[], by: Attributions): GoingClaim[] => claims.map((claim) => (claim.start === undefined ? claim : { ...claim, ...placeOf(by.ofStart(claim.workspace, claim.start)) }));

/** What each budget did on the limits shorter than a day, for the reservations that there are. */
function shortNow({ pools, through }: Measured, reservations: readonly Reservation[], spans: readonly StoredRunSpan[], by: Attributions, whoseOf: WhoseOf, now: Seconds): Standing["short"] {
  const named = new Set(reservations.filter(({ releaseIdleMin }) => releaseIdleMin !== null).map(({ budget }) => budget));
  const worked = new Map<string, { readonly from: Seconds; readonly until: Seconds | null }[]>();
  const add = ({ budget, slice }: Counted, from: Seconds, until: Seconds | null): void => {
    for (const { id } of slice === null ? [budget] : [budget, slice]) if (named.has(id)) worked.getOrInsertComputed(id, () => []).push({ from, until });
  };
  if (named.size > 0) {
    for (const { workspace, thread, beganAt, endedAt, refusedAt } of spans) if (refusedAt == null && (endedAt ?? now) >= now - LOOKS_BACK) add(by.of(workspace, thread), beganAt, endedAt);
    for (const { limit, charges } of pools) {
      if (kindOf(limit) !== "weekly") continue;
      for (const charge of charges) {
        if (charge.interval < through - LOOKS_BACK) continue;
        const { workspace, thread } = whoseOf(charge);
        add(by.of(workspace, thread, charge.interval), charge.interval, charge.interval + INTERVAL);
      }
    }
  }
  return new Map(pools.filter(({ limit }) => kindOf(limit) === "short").map(({ id, state, learned }) => {
    const used = new Map<string, number>();
    for (const charge of state?.present?.charges ?? []) {
      const { workspace, thread } = whoseOf(charge);
      const { budget, slice } = by.of(workspace, thread, charge.interval);
      for (const one of slice === null ? [budget] : [budget, slice]) used.set(one.id, (used.get(one.id) ?? 0) + charge.percent);
    }
    return [id, { capacityUsd: learned === null ? null : 100 * figureOf(learned), used, worked }] as const;
  }));
}
