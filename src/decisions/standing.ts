import { activeOverridesAfter, activeOverridesOf, type ActiveOverride, type PaidOf } from "../allowances/overrides.ts";
import { openReleases, type OpenRelease } from "../allowances/releases.ts";
import type { Budgets } from "../budgets/budgets.ts";
import { byBudget, NOTHING_NOTED } from "../budgets/counting.ts";
import { budgetFor, capOn, inOrder, reserveOn, type Division } from "../budgets/division.ts";
import { estimatesBy, leftOn, type Estimate } from "../budgets/estimates.ts";
import { borrowedOf, canBorrow, comesBack, inProportion, lendersOf, lentOf, loansOf, mayBorrow, shareOut, STEP, totalOf, weigh, type Percents, type Weighed } from "../budgets/lending.ts";
import { isDownToReserve, NEARLY, reserveLeft } from "../budgets/payments.ts";
import { roundedParts, tenth } from "../budgets/tenths.ts";
import { expectedIn, waitingOn, type Expected, type Held, type HeldFor } from "../budgets/waiting.ts";
import type { BudgetId, Percent, PoolId, Share, WorkType } from "../interface/v0-2/http-api.generated.ts";
import type { History, Labels, There } from "../labels/labels.ts";
import { expectedFor, GRACE, horizonOf, live, type Announcement, type Expected as ExpectedReset } from "../pools/expected-resets.ts";
import { elapsed, forecastOf, lasting, type Forecast } from "../pools/forecast.ts";
import { kindOf, type Corrections, type LimitKind } from "../pools/limits.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { Measured, Pool, Pools, Purposes, WhoseOf } from "../pools/pools.ts";
import { promotionNow, promotionsOf, type RecordedPromotion } from "../pools/promotions.ts";
import { endOf, INTERVAL, intervalAt, type Limit, type Promotion, type Seconds } from "../pools/types.ts";
import type { Purpose, Store, StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import type { StoredRelease } from "../store/turn-store.ts";
import type { Claim, StoredRunSpan } from "../turns/types.ts";
import { borrowersOf, type Borrower, type Work as WaitingWork } from "./borrowers.ts";
import { budgetOfClaim, chargeShareOf, claimKey, isOfPeriod, liveClaims, remainsOf } from "./claims.ts";
import { loansFor } from "./decisions.ts";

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
  /** What it could borrow until the reset by the forecast, before what runs have claimed. */
  readonly byReset: number;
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

/** What can be borrowed on a weekly pool. */
export interface Lending {
  /** What the one whose turn it is could borrow if no run had claimed any of it. */
  readonly can: number;
  /** The budget whose turn it is. It can borrow for as long as something is left. */
  readonly borrower: BudgetId | null;
  /** The budget that is next, and about when enough is lent for it to open. `null` when nobody can say, or not before the reset. */
  readonly next: { readonly budget: BudgetId; readonly at: Seconds } | null;
}

/** Budgets whose gate is currently narrowed on one weekly pool, kept across refreshes for hysteresis. */
export interface StoredNarrowed {
  readonly periodStart: Seconds;
  readonly budgets: readonly BudgetId[];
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
  /** `null` for a pool that is not weekly, or whose period has not begun. */
  readonly lending: Lending | null;
  /** Budgets whose gate on this weekly pool is narrowed to one automated run at a time. */
  readonly narrowed: ReadonlySet<BudgetId>;
  /** What a run is expected to use, by its work type and model, where that is known. */
  readonly expected: Expected;
  /** What each run that claimed something was charged since. */
  readonly charged: ReadonlyMap<string, number>;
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
  /** Whose turn it is to borrow on each weekly pool, with what the next answer to that depends on. */
  readonly borrowers: ReadonlyMap<PoolId, Borrower>;
  readonly narrowed?: ReadonlyMap<PoolId, StoredNarrowed>;
  /** The open overrides on the present periods, for decisions and turns. */
  readonly overrides: readonly ActiveOverride[];
  /** What ready work was given and has not spent, on the present periods. */
  readonly releases: readonly OpenRelease[];
  /** What each release of the present periods has paid. */
  readonly released: ReadonlyMap<string, number>;
  /** What planning said that epics take, those without a budget included. */
  readonly estimates: readonly Estimate[];
  /** Whose a charge is, and what it was for, by what budgets cover now. */
  readonly workOf: (charge: Work) => ReturnType<WhoseOf> & { readonly purpose: Purpose };
}

/** A claim with whether its run goes on, as far as its server shows that now. */
export type GoingClaim = Claim & {
  readonly isRunning: boolean;
  /** For a start whose owner nobody named: what says it now, in the place of `budget`. */
  readonly follows?: There;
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
  readonly going: Going;
  /** What a run is expected to use of a pool. */
  readonly expected: (pool: Pool) => Expected;
  readonly borrowers: ReadonlyMap<PoolId, Borrower>;
  readonly narrowed?: ReadonlyMap<PoolId, StoredNarrowed>;
  readonly overrides?: readonly StoredOverride[];
  readonly paidOf?: PaidOf;
  readonly removals?: readonly WorkspaceRemoval[];
  readonly corrections: Corrections;
  readonly planAt?: Seconds;
  readonly announcements?: ReadonlyMap<PoolId, Announcement>;
  readonly promotions?: readonly RecordedPromotion[];
  readonly estimates?: readonly Estimate[];
  /** The workspaces that are currently joined. Claims and grace periods of removed workspaces count for nothing. */
  readonly joined?: ReadonlySet<string>;
}

/** What is the same for every pool while one standing is worked out. */
interface Around extends Pick<Known, "planAt" | "division" | "expected" | "corrections" | "limitedSince" | "whoseOf"> {
  readonly at: Seconds;
  readonly isLimited: boolean;
  readonly workOf: Standing["workOf"];
  readonly claims: readonly GoingClaim[];
  readonly limits: readonly Limit[];
  readonly announcements: ReadonlyMap<PoolId, Announcement>;
  readonly promotions: readonly RecordedPromotion[];
  readonly estimates: readonly Estimate[];
  /** The held threads, each with what it is for. */
  readonly held: readonly HeldFor[];
  readonly narrowed: ReadonlyMap<PoolId, StoredNarrowed>;
}
/** A pool before it is settled whose turn it is to borrow there. `toLend` is what that depends on, where something can be lent at all. */
interface Divided {
  readonly pool: Omit<PoolNow, "lending">;
  readonly toLend: { readonly own: Weighed["own"]; readonly spareAt: Weighed["spareAt"]; readonly present: MeasuredPeriod; readonly above: number } | null;
}

/** Divides what every pool measured between the budgets, by what the work was for, and works out what they lend each other. */
export function standingOf({ measured, history, purposeOf, going, borrowers, narrowed = new Map(), joined, announcements = new Map(), promotions = [], estimates = [], ...known }: Known): Standing {
  const { at, through } = measured;
  const { division, limitedSince, whoseOf, corrections } = known;
  const isLimited = limitedSince !== null;
  const workOf: Standing["workOf"] = (charge) => {
    const who = whoseOf(charge);
    return { ...who, purpose: purposeOf === undefined ? history.at(who, charge.interval) : purposeOf(charge) };
  };
  const goingClaims = joined === undefined ? going.claims : going.claims.filter(({ workspace }) => joined.has(workspace));
  const goingHeld = joined === undefined ? going.held : going.held.filter(({ workspace }) => joined.has(workspace));
  const claims = liveClaims(goingClaims, through, at);
  const held = goingHeld.map((one) => ({ ...one, label: one.label ?? history.present(one) }));
  const divided = measured.pools.map((pool) => dividedOf(pool, { ...known, at, isLimited, workOf, claims, held, narrowed, announcements, promotions, estimates, limits: measured.pools.map(({ limit }) => limit) }));

  const paidOf: PaidOf = known.paidOf ?? ((limit) => measured.pools.find((p) => p.limit.provider === limit.provider && p.limit.account === limit.account && p.limit.window === limit.window)?.noted.paid ?? []);
  const released = new Map<string, number>();
  for (const { kind, allowance, percent } of measured.pools.flatMap(({ noted }) => noted.paid)) if (kind === "release") released.set(allowance!, (released.get(allowance!) ?? 0) + percent);
  const stand = { released, at, through, measured, unread: measured.unread, isLimited, division, claims, estimates, overrides: activeOverridesOf(known.overrides ?? [], measured.pools, paidOf, known.removals ?? []), workOf };
  const before: Standing = { ...stand, releases: openReleases(going.releases ?? [], new Map(divided.map(({ pool }) => [pool.id, pool])), released, at, division.finished), borrowers, pools: new Map(divided.map(({ pool }) => [pool.id, { ...pool, lending: null }])) };
  /** What would go on if its budget could borrow. */
  const works = held.flatMap(({ id, workspace, thread, provider, model, label, goesOn, overrideThread }): WaitingWork[] => {
    const lineageThread = id === undefined ? thread : overrideThread;
    const asked = {
      owner: label.owner.value,
      "work-type": label["work-type"].value,
      provider,
      model,
      ...(lineageThread === undefined ? {} : { thread: { workspace, thread: lineageThread }, ancestors: history.ancestorsOf(workspace, lineageThread) }),
    };
    const pools = goesOn ? loansFor(before, asked, corrections) : null;
    return pools === null || pools.length === 0 ? [] : [{ budget: budgetFor(division, asked), pools }];
  });
  const underBudgetsNow = (all: readonly GoingClaim[]): GoingClaim[] => all.map((claim) => ({ ...claim, budget: budgetOfClaim(division, claim) }));
  const own = underBudgetsNow(claims);
  const claimedOn = ({ id, beganAt, charged }: Pick<PoolNow, "id" | "beganAt" | "charged">, budget?: BudgetId): number => own.filter((claim) => isOfPeriod(claim, beganAt) && (budget === undefined || claim.budget === budget)).reduce((sum, claim) => sum + remainsOf(claim, id, charged), 0);

  const lendable = divided.flatMap(({ pool, toLend }) => (toLend === null ? [] : [{ pool, ...toLend, can: canBorrow(toLend.own, toLend.above), claimed: claimedOn(pool) }]));
  const pools = lendable.map(({ pool, own: all, can, claimed }) => ({
    id: pool.id,
    left: can - claimed,
    waiting: [...all].filter(([, one]) => mayBorrow(one)).map(([budget, one]) => ({ budget, load: (borrowedOf(one) + claimedOn(pool, budget)) / one.share })),
  }));
  // A run can have ended and been measured since the last look. Its claim sets nothing aside any more, and still says when the turn was used.
  const next = borrowersOf({ pools, works, claims: underBudgetsNow(goingClaims), before: borrowers, now: at, ...(joined === undefined ? {} : { joined }) });
  const lending = new Map(lendable.map(({ pool, can, ...rest }) => {
    const { turn, isKept, first } = next.get(pool.id)!;
    const opens = first === null || isKept ? null : opensAt({ ...rest, forecast: pool.forecast, now: at });
    return [pool.id, { can, borrower: turn?.budget ?? null, next: first === null || opens === null ? null : { budget: first, at: opens } }] as const;
  }));
  return { ...before, borrowers: new Map([...next].flatMap(([id, { turn }]) => (turn === null ? [] : [[id, turn]]))), pools: new Map(divided.map(({ pool }) => [pool.id, { ...pool, lending: lending.get(pool.id) ?? null }])) };
}

/** Divides one pool between the budgets, with what they have lent and where they land. */
function dividedOf(pool: Pool, { at, division, expected, corrections, limitedSince, whoseOf, isLimited, workOf, claims, limits, held, narrowed: previousNarrowed, announcements, planAt = at, promotions, estimates }: Around): Divided {
  const { id, limit, state, latest, previous, firstReadAt, charges, noted } = pool;
  const kind = kindOf(limit);
  const present = state?.present ?? null;
  const used = state === null ? (latest?.used ?? null) : state.used;
  const resetsAt = present?.resetsAt ?? null;
  const expectedReset = kind === "weekly" && resetsAt !== null ? expectedFor(announcements, limit, limits, planAt, resetsAt) : null;
  const planUntil = expectedReset !== null && live(expectedReset) ? expectedReset.at : resetsAt;
  const plain = { id, limit, kind, used, beganAt: present?.start ?? null, resetsAt, expectedReset, planUntil, promotion: promotionNow(promotions, limit, at), isNew: limitedSince !== null && firstReadAt !== null && firstReadAt > limitedSince };
  if (kind !== "weekly") return { pool: { ...plain, reserve: 0, reserveLeft: null, slices: new Map(), types: new Map(), forecast: null, narrowed: new Set(), expected: new Map(), charged: new Map(), shown: { outside: 0, before: 0, notDivided: 0 } }, toLend: null };

  const purposes = new Map<Work, Purpose>();
  const purposeOf = (charge: Work): Purpose => purposes.getOrInsertComputed(charge, () => workOf(charge).purpose);
  const budgetOf = (charge: Work): BudgetId => budgetFor(division, purposeOf(charge), charge.interval);
  const types = new Map<WorkType, number>([...division.caps.keys()].map((type) => [type, 0]));
  for (const charge of present?.charges ?? []) {
    const type = purposeOf(charge)["work-type"];
    if (type !== null) types.set(type, (types.get(type) ?? 0) + charge.percent);
  }

  const expects = expected(pool);
  const horizon = present === null ? undefined : horizonOf(expectedReset, present.to);
  const { own, courses, spareAt } = weigh(state, previous, budgetOf, division, id, waitingOn(limit, expects, held, division, limits, corrections), { ...(horizon === undefined ? {} : { planUntil: horizon }), promotions: promotionsOf(promotions, limit), left: leftOn(estimates, limit, limits, corrections, division) });

  // Until somebody has set a limit, nothing stops at a share, and so nothing is borrowed.
  const lenders = isLimited ? lendersOf(loansOf(own), byBudget(division, noted.parts)) : new Map<BudgetId, Percents>();
  const lentBy = lentOf(lenders);
  const had = byBudget(division, noted.back);
  const reserve = reserveOn(division, id);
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
  const slices = new Map([...own].map(([budget, { share, used: all, ordinary, borrows }]): [BudgetId, SliceNow] => [budget, { share, used: all, ordinary, borrows, back: back.get(budget)!, byReset: borrows && share > 0 ? onCourse - totalOf(more) + (more.get(budget) ?? 0) : 0, shown: shown.get(budget)! }]));
  const charged = chargedTo(claims, charges, whoseOf);
  const narrowed = narrowedOf({ isLimited, present, forecast, alone, left, own, division, poolId: id, claims, charged, at, previous: previousNarrowed.get(id) });
  return {
    pool: { ...plain, reserve, reserveLeft: left, slices, types: new Map([...types].map(([type, sum]) => [type, { cap: capOn(division, type, id), used: sum }])), forecast, narrowed, expected: expects, charged, shown: rest },
    toLend: present === null || !isLimited ? null : { own, spareAt, present, above: used === null || left === null ? 0 : Math.max(0, 100 - left - used) },
  };
}

/**
 * Works out which budgets have a narrowed gate on one weekly pool, with hysteresis so a rounded reading does not
 * oscillate a gate open and closed.
 */
function narrowedOf({
  isLimited,
  present,
  forecast,
  alone,
  left,
  own,
  division,
  poolId,
  claims,
  charged,
  at,
  previous,
}: {
  readonly isLimited: boolean;
  readonly present: MeasuredPeriod | null;
  readonly forecast: (Forecast & { readonly borrowing: number }) | null;
  readonly alone: Forecast | null;
  readonly left: number | null;
  readonly own: Weighed["own"];
  readonly division: Division;
  readonly poolId: PoolId;
  readonly claims: readonly Claim[];
  readonly charged: ReadonlyMap<string, number>;
  readonly at: Seconds;
  readonly previous: StoredNarrowed | undefined;
}): ReadonlySet<BudgetId> {
  if (!isLimited || present === null || forecast === null || alone === null || left === null) return new Set();
  const ceiling = 100 - left;
  const withoutLoans = Math.max(0, forecast.pool.forecast - forecast.borrowing - totalOf(loansOf(own)));
  if (withoutLoans <= ceiling + NEARLY) return new Set();

  const kept = new Set<BudgetId>(
    previous !== undefined && previous.periodStart === present.start
      ? previous.budgets.filter((budget) => own.has(budget))
      : [],
  );
  const growthOf = (budget: BudgetId): number => {
    const course = alone.budgets.get(budget);
    return course === undefined ? 0 : Math.max(0, course.forecast - course.used);
  };
  let remaining = withoutLoans;
  for (const budget of kept) remaining -= growthOf(budget);

  if (withoutLoans > ceiling + 2 + NEARLY && remaining > ceiling + NEARLY) {
    const passed = elapsed({ start: present.start, resetsAt: forecast.resetsAt }, at);
    const claimedFor = (budget: BudgetId): number =>
      claims
        .filter((claim) => isOfPeriod(claim, present.start) && budgetOfClaim(division, claim) === budget)
        .reduce((sum, claim) => sum + remainsOf(claim, poolId, charged), 0);
    const order = inOrder(division);
    const orderIndex = new Map(order.map((budget, index) => [budget, index]));
    const candidates = [...own.entries()]
      .filter(([budget]) => !kept.has(budget) && growthOf(budget) > NEARLY)
      .map(([budget, slice]) => ({
        budget,
        growth: growthOf(budget),
        ahead: slice.ordinary + claimedFor(budget) - slice.share * passed,
        rank: orderIndex.get(budget) ?? order.length,
      }))
      .sort((a, b) => (Math.abs(b.ahead - a.ahead) > NEARLY ? b.ahead - a.ahead : a.rank - b.rank));
    for (const candidate of candidates) {
      if (remaining <= ceiling + NEARLY) break;
      kept.add(candidate.budget);
      remaining -= candidate.growth;
    }
  }
  return kept;
}

/**
 * About when enough can be borrowed for a budget to open, if every budget goes on at its pace. What each leaves unused
 * then stays the same, or grows where less of an estimate counts, and more of it is lent the more of the week has
 * passed. `null` when that is not before the reset, or when the pool is down to its reserve by then.
 */
function opensAt({ own, spareAt, present, above, forecast, claimed, now }: NonNullable<Divided["toLend"]> & { readonly forecast: Forecast | null; readonly claimed: number; readonly now: Seconds }): Seconds | null {
  if (forecast === null) return null;
  const needed = totalOf(loansOf(own)) + claimed + STEP;
  const plan = { start: present.start, resetsAt: forecast.resetsAt };
  const isEnough = (at: Seconds): boolean => spareAt(elapsed(plan, at)) * elapsed(plan, at) ** 2 >= needed - NEARLY;
  // What is lent changes only with an interval, so nothing opens before the one in progress is counted.
  const first = endOf({ start: intervalAt(now) });
  let [from, to] = [0, Math.ceil((plan.resetsAt - first) / INTERVAL) - 1];
  if (to < 0 || !isEnough(first + to * INTERVAL)) return null;
  // It never gets less, so half of what is left can be passed over each time.
  while (from < to) {
    const middle = (from + to) >>> 1;
    if (isEnough(first + middle * INTERVAL)) to = middle;
    else from = middle + 1;
  }
  const opens = first + to * INTERVAL;
  const more = [...forecast.budgets.values(), forecast.outside].reduce((sum, { used, pace, forecast: lands }) => sum + Math.min(pace * Math.max(0, lasting(forecast, forecast.from, opens)), lands - used), 0);
  return above - more - claimed >= STEP ? opens : null;
}

/** What the runs that claimed something were charged since, as far as nobody else can have used it. */
function chargedTo(claims: readonly Claim[], charges: readonly Charge[], whoseOf: WhoseOf): ReadonlyMap<string, number> {
  const starts = claims.flatMap((claim) => {
    if (claim.isReservation === true) return claim.run !== null && claim.beganAt != null ? [intervalAt(claim.beganAt)] : [];
    return [intervalAt(claim.at)];
  });
  if (starts.length === 0) return new Map();
  const since = Math.min(...starts);
  const own = Map.groupBy(claims, ({ workspace, thread }) => `${workspace}\n${thread}`);
  const charged = new Map<string, number>();
  for (let index = charges.length - 1; index >= 0 && charges[index]!.interval >= since; index--) {
    const { interval, percent } = charges[index]!;
    const { workspace, thread } = whoseOf(charges[index]!);
    for (const claim of own.get(`${workspace}\n${thread}`) ?? []) {
      const share = chargeShareOf(claim, interval);
      if (share > 0) charged.set(claimKey(claim), (charged.get(claimKey(claim)) ?? 0) + percent * share);
    }
  }
  return charged;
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
  readonly store: Pick<Store, "borrowers" | "keepBorrower" | "narrowed" | "keepNarrowed" | "overrides" | "paidBack" | "removals" | "workspaces" | "expectedResets" | "promotions" | "estimates">;
  readonly purposes?: Purposes;
  readonly whoseOf?: () => WhoseOf;
  /** What is known now where turns are decided. */
  readonly going: () => Going;
  readonly corrections: Corrections;
  readonly clock: () => Seconds;
  /** What has to look again when something can have changed. */
  readonly refreshed?: () => void;
}

/**
 * What is so once some time has passed, also before the next pass has worked it out. From its advertised reset on a
 * pool's week is over. The new one has not begun until something shows it, and blocks nothing. And when a budget did
 * not open at the time that was foreseen, it opens with the next interval at the earliest. Whoever decides from a copy
 * of where everything stands needs this too.
 */
export function asTimePasses<Stands extends Pick<Standing, "pools" | "overrides" | "releases"> & Partial<Pick<Standing, "measured">>>(standing: Stands, now: Seconds): Stands {
  const isPast = ({ resetsAt }: PoolNow): boolean => resetsAt !== null && resetsAt <= now;
  const isLate = ({ lending }: PoolNow): boolean => lending !== null && lending.next !== null && lending.next.at <= now;
  const isDue = ({ expectedReset }: PoolNow): boolean => expectedReset?.state === "expected" && expectedReset.at <= now;
  const overrides = activeOverridesAfter(standing.overrides, now);
  if (![...standing.pools.values()].some((pool) => isPast(pool) || isLate(pool) || isDue(pool)) && overrides.length === standing.overrides.length && overrides.every((one, index) => one === standing.overrides[index])) return standing;
  const measured = standing.measured && { ...standing.measured, pools: standing.measured.pools.map((pool): Pool => {
    const { state } = pool;
    if (state === null || state.present === null || state.present.resetsAt > now) return pool;
    return { ...pool, previous: state.present, state: { status: "not-begun", used: 0, estimated: true, readAt: state.readAt, notDivided: 0, present: null }, charges: [], noted: NOTHING_NOTED };
  }) };
  const pools = new Map([...standing.pools].map(([id, pool]): [PoolId, PoolNow] => {
    if (!isPast(pool)) {
      const opens = endOf({ start: intervalAt(now) });
      // A copy sent to the turn worker must never promise a reopening in the past.
      const current = isDue(pool) ? { ...pool, expectedReset: { ...pool.expectedReset!, state: "due" as const } } : pool;
      return [id, isLate(pool) ? { ...current, lending: { ...pool.lending!, next: opens < pool.planUntil! ? { ...pool.lending!.next!, at: opens } : null } } : current];
    }
    const slices = new Map([...pool.slices].map(([budget, { share, borrows }]) => [budget, { share, borrows, used: 0, ordinary: 0, back: 0, byReset: 0, shown: { used: 0, borrowed: 0, from: [], lent: 0 } }] as const));
    const types = new Map([...pool.types].map(([type, { cap }]) => [type, { cap, used: 0 }] as const));
    return [id, { ...pool, used: 0, beganAt: null, resetsAt: null, expectedReset: null, planUntil: null, reserveLeft: pool.reserveLeft === null ? null : reserveLeft({ reserve: pool.reserve, drawn: 0, used: 0 }), slices, types, forecast: null, lending: null, narrowed: new Set(), charged: new Map(), shown: { outside: 0, before: 0, notDivided: 0 } }];
  }));
  return { ...standing, pools, overrides, releases: standing.releases.filter(({ pool }) => pools.get(pool)!.resetsAt !== null), ...(measured && { measured }) };
}

/** Keeps where everything stands, so that nobody who answers or decides has to work it out. */
export class Standings {
  readonly #parts: Parts;
  #now: Standing;
  #expected: { readonly of: Measured; readonly byPool: Map<PoolId, Expected> } | undefined;
  #borrowers: ReadonlyMap<PoolId, Borrower>;
  #narrowed: ReadonlyMap<PoolId, StoredNarrowed>;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#borrowers = parts.store.borrowers();
    this.#narrowed = parts.store.narrowed();
    this.#now = this.work();
  }

  /** Where everything stands at this moment. */
  get now(): Standing {
    const now = this.#parts.clock();
    return (this.#now = nextPlanChange(this.#now) <= now ? this.work() : asTimePasses(this.#now, now));
  }

  /** Works it out again, after a pass or a change, and keeps whose turn it is to borrow and which gates are narrowed. */
  refresh(): void {
    this.#now = this.work();
    const { borrowers, pools } = this.#now;
    for (const pool of new Set([...this.#borrowers.keys(), ...borrowers.keys()])) {
      const turn = borrowers.get(pool) ?? null;
      if (JSON.stringify(turn) !== JSON.stringify(this.#borrowers.get(pool) ?? null)) this.#parts.store.keepBorrower(pool, turn);
    }
    this.#borrowers = borrowers;
    const narrowed = new Map<PoolId, StoredNarrowed>();
    for (const pool of pools.values()) {
      if (pool.kind === "weekly" && pool.beganAt !== null && pool.narrowed.size > 0) {
        narrowed.set(pool.id, { periodStart: pool.beganAt, budgets: [...pool.narrowed].sort() });
      }
    }
    for (const pool of new Set([...this.#narrowed.keys(), ...narrowed.keys()])) {
      const next = narrowed.get(pool) ?? null;
      if (JSON.stringify(next) !== JSON.stringify(this.#narrowed.get(pool) ?? null)) this.#parts.store.keepNarrowed(pool, next);
    }
    this.#narrowed = narrowed;
    this.#parts.refreshed?.();
  }

  /** Works it out from what is set at this moment, and keeps nothing. */
  work(): Standing {
    const { pools, budgets, labels, store, purposes, whoseOf, going, corrections, clock } = this.#parts;
    const joined = new Set(store.workspaces().map(({ id }) => id));
    const current = purposes?.()(Infinity);
    const known = { measured: pools.latest, limitedSince: budgets.limitedSince(), division: budgets.now().division, history: labels.history(), whoseOf: current?.whoseOf ?? whoseOf!(), ...(current === undefined ? {} : { purposeOf: current.purposeOf }), going: going(), borrowers: this.#borrowers, narrowed: this.#narrowed, overrides: store.overrides(), paidOf: (limit: Pick<Limit, "provider" | "account" | "window">) => store.paidBack(limit), removals: store.removals(), planAt: clock(), announcements: store.expectedResets(), promotions: store.promotions(), estimates: estimatesBy(store.estimates()), corrections, joined };
    return asTimePasses(standingOf({ ...known, expected: (pool) => this.#expectedOf(pool, known) }), clock());
  }

  /** What runs are expected to use changes only with what was measured. */
  #expectedOf(pool: Pool, { measured, history, whoseOf, purposeOf }: Pick<Known, "measured" | "history" | "whoseOf" | "purposeOf">): Expected {
    if (this.#expected?.of !== measured) this.#expected = { of: measured, byPool: new Map() };
    return this.#expected.byPool.getOrInsertComputed(pool.id, () => expectedIn(pool.state?.present ?? null, pool.before(), whoseOf, (charge) => (purposeOf === undefined ? history.at(whoseOf(charge), charge.interval) : purposeOf(charge))["work-type"]));
  }
}
