import { drawsOn, type Corrections } from "./limits.ts";
import { periodsOf, type Beginning, type FirstWork, type Period } from "./periods.ts";
import { DAY, INTERVAL, intervalFrom, MINUTE, WEEK, type Limit, type Promotion, type Reading, type Seconds, type UsageIn } from "./types.ts";

/** What one session did with one model in one interval, and what that is of the pool. Several of one session can be added up. */
export interface Charge {
  /** The interval, by its start. When several are added up, the last of them. */
  readonly interval: Seconds;
  /** The workspace that had the client key then, or `null` when none had it. */
  readonly workspace: string | null;
  readonly client: string | null;
  readonly session: string | null;
  readonly model: string | null;
  /** Tokens at list price, in US dollars. Where nothing in the period had a price, it is tokens. */
  readonly work: number;
  /** Number of provider requests in this charge, when known. */
  readonly requests?: number;
  /** Percent of the pool's period. */
  readonly percent: number;
  /** The part of `percent` that an allowance paid, and not its budget's share or a loan. Absent where none did. */
  readonly paid?: number;
  /** The part of `paid` that overrides paid. */
  readonly extra?: number;
}

/** One period of a pool, divided. `before`, `outside` and the charges add up to `divided`. */
export interface MeasuredPeriod {
  readonly start: Seconds;
  readonly end: Seconds | null;
  /** The reset that a reading named, or the one that a full period would have. */
  readonly resetsAt: Seconds;
  /** The time that `charges` and `outside` are about: from when Broam measured the period until the end of its last interval. */
  readonly from: Seconds;
  readonly to: Seconds;
  /** What the provider's reading was at `to`, or what is carried forward from measured work. Of a period that is over, its last reading. */
  readonly divided: number;
  /** What was used before Broam measured the period. */
  readonly before: number;
  /** What measured work does not explain. `null` while nothing is known about how much one percent takes. */
  readonly outside: number | null;
  readonly charges: readonly Charge[];
  /** The work behind one percent as it was at `to`, in US dollars. `null` until the first five points of rise, and where nothing had a price. */
  readonly workPerPercent: number | null;
}

/** What a pool is known to be at a time. */
export interface PoolState {
  /** `unread`: nothing says how much is used. `not-begun`: nobody has used it since its last period. */
  readonly status: "unread" | "not-begun" | "begun";
  /** `null` when it is not known. */
  readonly used: number | null;
  /** Whether `used` is carried forward from measured work. */
  readonly estimated: boolean;
  /** When the provider was last read. */
  readonly readAt: Seconds | null;
  /** What the pool rose since the last interval, and is not divided yet. */
  readonly notDivided: number;
  readonly present: MeasuredPeriod | null;
}

/** What the work so far has shown about how much one percent takes, for the next period to go on from. */
export interface Learned {
  /** Since when it has been so. */
  readonly since: Seconds;
  /** The work behind one percent in each of the last fifty points of rise, five at a time. */
  readonly stretches: readonly number[];
  /** The latest stretches, as long as each says that one percent takes less by more than a quarter. */
  readonly low: readonly Stretch[];
  /** When the last of them all began and ended. Absent from what 0.2 wrote down. */
  readonly latest?: Pick<Stretch, "since" | "to">;
}

/** Five points of rise: when they began and ended, and what one percent of them took. */
export interface Stretch {
  readonly since: Seconds;
  readonly to: Seconds;
  readonly figure: number;
}

/** A period that is over. Once a reading of the next has confirmed it, or none came for a day, nothing changes it any more. */
export interface EndedPeriod {
  readonly period: MeasuredPeriod;
  readonly isConfirmed: boolean;
  /** What the next period is worked out from. `null` when the pool ended with it. */
  readonly next: Beginning | null;
  readonly learned: Learned | null;
}

export interface Recorded {
  /** Where the last settled period left off, or `null` for a pool with none. */
  readonly beginning: Beginning | null;
  readonly learned: Learned | null;
  /** The pool's readings since the beginning, in the order in which they were taken. */
  readonly readings: readonly Reading[];
  /** What the provider's models did since the beginning, in the order of the intervals. */
  readonly usage: readonly UsageIn[];
  /** The end of the last closed interval. */
  readonly through: Seconds;
  /** Whether the pool is gone since the time that it is worked out for, so that its open period ends there. */
  readonly isOver?: boolean;
  /** What a person recorded of the pool. */
  readonly promotions?: readonly Promotion[];
}

/** How far a pool has to rise before the work behind the rise says how much one percent takes. */
const STRETCH = 5;
/** The number of stretches, so fifty points of rise, that the learned figure is the median of. */
const LEARNED_FROM = 10;
/** How many stretches in a row have to say that the provider lowered its allowance. Until then it can be use from outside, which looks the same. */
const LOWERED_AFTER = 3;
/** For how long nobody may have worked before a rise can be nobody's work. Providers count within minutes, and requests end within minutes. */
const REST = 30 * MINUTE;
/** How far a pool has to rise in such rests. One point more can be rounding, and use from elsewhere reaches two soon. */
const RISEN_AT_REST = 2;
/** How many times what it rose in such rests use from elsewhere can explain. Most of it comes while budgets work too, and a smaller allowance is not to pass for it for ever. */
const EXPLAINS = 6;
/** What a stretch has to say of the present figure, as a part of it, to be taken for the same while the account is used elsewhere. */
const SAME_AT_LEAST = 0.95;
/** How long after the end of a promotion that a person recorded a stretch can begin that shows it. A later one says something else. */
const ENDS_WITHIN = WEEK;
/** The part of a stretch's tokens that can be without a price while its work still says how much one percent takes. */
const UNPRICED_AT_MOST = 0.1;
/** After how long without a reading use is carried forward. */
export const READING_LOST = 10 * MINUTE;

function median(values: readonly number[]): number {
  const sorted = values.toSorted((one, other) => one - other);
  const middle = sorted.length / 2;
  return ((sorted[Math.ceil(middle) - 1] ?? 0) + (sorted[Math.floor(middle)] ?? 0)) / 2;
}

/** One use of a pool, with what it is counted as and what is known of its price. */
interface Work {
  readonly usage: UsageIn;
  readonly work: number;
}

/** The work behind each use of a pool in a period. A model without a price counts at the average price of its provider's other tokens there. Where none has a price, every token counts the same, because only the proportions matter. */
function workIn(period: Period, usage: readonly UsageIn[], draws: (usage: UsageIn) => boolean): { readonly work: readonly Work[]; readonly isPriced: boolean } {
  let price = 0;
  let pricedTokens = 0;
  const own: UsageIn[] = [];
  for (const one of usage) {
    if (one.interval < period.from.at) continue;
    if (period.end !== null && one.interval >= period.end) break;
    price += one.price;
    pricedTokens += one.tokens - one.unpricedTokens;
    if (draws(one)) own.push(one);
  }
  const isPriced = price > 0 && pricedTokens > 0;
  const average = isPriced ? price / pricedTokens : 1;
  const work: Work[] = [];
  for (const one of own) {
    const amount = one.price + one.unpricedTokens * average;
    if (amount > 0) work.push({ usage: one, work: amount });
  }
  return { work, isPriced: isPriced || work.length === 0 };
}

/** The latest of the readings that were taken by a time. */
const readingBy = (readings: readonly Reading[], at: Seconds): Reading | undefined => readings.findLast((reading) => reading.at <= at);

interface Rate extends Learned {
  readonly stretches: number[];
  readonly low: Stretch[];
  latest?: NonNullable<Learned["latest"]>;
}
/** What one percent takes by what was learned, in US dollars. */
export const figureOf = ({ stretches }: Pick<Learned, "stretches">): number => median(stretches.slice(-LEARNED_FROM));

/** How many points of a period use from elsewhere can explain yet. */
interface Elsewhere {
  left: number;
}

/**
 * What a pool rose while nobody worked, which a smaller allowance never makes it do. A rise counts between two readings in
 * the same rest, so one that was read late counts for nothing, and only above every reading before, because a rounded one
 * can fall by a point and rise again. It goes by nothing from before the period, because what is known of that depends on
 * what was settled by then, and takes the interval that the period began in for one with work.
 */
function risenAtRest({ from, readings }: Period, usage: readonly UsageIn[], through: Seconds): number {
  const begins = intervalFrom(from.at);
  let rests = begins + REST;
  let last = -Infinity;
  let highest = from.used;
  let risen = 0;
  let next = 0;
  for (const { at, used } of readings) {
    // What was done since the last interval is not known yet.
    if (at > through) break;
    for (; next < usage.length && usage[next]!.interval < at; next++) if (usage[next]!.interval >= begins) rests = usage[next]!.interval + INTERVAL + REST;
    if (last >= rests) risen += Math.max(0, used - highest);
    highest = Math.max(highest, used);
    last = at;
  }
  return risen >= RISEN_AT_REST ? risen : 0;
}

/** Takes one more stretch. It adds to the present figure, or shows that the provider changed the allowance. */
function take(rates: Rate[], stretch: Stretch, promotions: readonly Promotion[], elsewhere: Elsewhere): "ended" | void {
  const rate = rates.at(-1);
  if (rate === undefined) {
    rates.push({ since: stretch.since, stretches: [stretch.figure], low: [] });
    return;
  }
  const figure = figureOf(rate);
  if (stretch.figure > figure * 1.25) return void rates.push({ since: stretch.since, stretches: [stretch.figure], low: [] });
  const ended = promotions.find(({ until }) => rate.since < until && until < stretch.to && stretch.since < until + ENDS_WITHIN);
  if (ended !== undefined && stretch.figure < (figure * (1 + 1 / ended.factor)) / 2) {
    // A person said that the allowance falls and by how much, so nothing has to confirm it. From its end on it is learned like any other, and the same end says nothing more.
    rates.push({ since: ended.until, stretches: [figure / ended.factor], low: [] });
    return "ended";
  }
  if (stretch.figure >= figure * (elsewhere.left > 0 ? SAME_AT_LEAST : 0.75)) {
    rate.stretches.push(stretch.figure);
    rate.low.length = 0;
    return;
  }
  if (elsewhere.left > 0) {
    rate.low.length = 0;
    elsewhere.left -= STRETCH * (1 - stretch.figure / figure);
  } else if (rate.low.push(stretch) === LOWERED_AFTER) rates.push({ since: rate.low[0]!.since, stretches: rate.low.map((one) => one.figure), low: [] });
}

/** Learns from a period what one percent takes, by the priced work behind each five points of rise, and where the provider changed it. */
function learn(rates: Rate[], { from, end, readings }: Period, through: Seconds, work: readonly Work[], promotions: readonly Promotion[], elsewhere: Elsewhere): void {
  let before = { at: from.at, used: from.used };
  let done = { price: 0, tokens: 0, unpricedTokens: 0 };
  let used = from.used;
  let nextWork = 0;
  let nextReading = 0;
  for (let interval = intervalFrom(from.at); interval < (end ?? through); interval += INTERVAL) {
    for (; nextWork < work.length && work[nextWork]!.usage.interval <= interval; nextWork++) {
      const { price, tokens, unpricedTokens } = work[nextWork]!.usage;
      done = { price: done.price + price, tokens: done.tokens + tokens, unpricedTokens: done.unpricedTokens + unpricedTokens };
    }
    for (; nextReading < readings.length && readings[nextReading]!.at <= interval + INTERVAL; nextReading++) used = readings[nextReading]!.used;
    const rise = used - before.used;
    if (rise < STRETCH) continue;
    if (done.tokens === 0) {
      // A stretch without any work was used outside. It says nothing about what one percent takes, and stands between those before and after it.
      const rate = rates.at(-1);
      if (rate !== undefined) rate.low.length = 0;
    } else if (done.price > 0 && done.unpricedTokens <= done.tokens * UNPRICED_AT_MOST) {
      // What an average price says of work without one is a guess, so it teaches nothing, and a stretch with much of it is passed over.
      const stretch = { since: before.at, to: interval + INTERVAL, figure: done.price / rise };
      // After a gap in the readings, one of them can cover several stretches on both sides of a promotion's end. Once that end is counted, this mixture says nothing about what follows it.
      for (let count = Math.floor(rise / STRETCH); count > 0; count--) if (take(rates, stretch, promotions, elsewhere) === "ended") break;
      rates.at(-1)!.latest = { since: stretch.since, to: stretch.to };
    }
    before = { at: interval + INTERVAL, used };
    done = { price: 0, tokens: 0, unpricedTokens: 0 };
  }
}

/** Divides what a pool rose in a period between the sessions that worked in it. */
function divide(period: Period, work: readonly Work[], rates: readonly Rate[], length: Seconds, through: Seconds, now: Seconds): Pick<PoolState, "used" | "estimated" | "notDivided"> & { readonly measured: MeasuredPeriod } {
  const to = Math.max(period.from.at, period.end === null ? through : intervalFrom(period.end));
  const figures = rates.map((rate) => ({ since: rate.since, figure: figureOf(rate) }));
  /** What some work is of the pool, by what one percent took when it was done. Until that is known, only the proportions are right. */
  const explained = ({ usage: { interval }, work: amount }: Work): number => amount / ((figures.findLast(({ since }) => since <= interval) ?? figures[0])?.figure ?? 1);

  const last = period.readings.at(-1);
  // The total of a period that is over stays at its last reading.
  const estimated = period.end === null && (last === undefined || now - last.at > READING_LOST);
  const since = last ?? period.from;
  let used: number | null = last?.used ?? (work.length === 0 || period.end !== null ? period.from.used : null);
  let divided = period.end === null ? Math.min(readingBy(period.readings, to)?.used ?? period.from.used, used ?? Infinity) : (used ?? 0);
  if (estimated && figures.length > 0) {
    let carried = since.used;
    // Of the interval that the last reading fell into, the part after it counts, as if the work were spread evenly.
    for (const one of work) carried += explained(one) * Math.min(1, Math.max(0, (one.usage.interval + INTERVAL - since.at) / INTERVAL));
    used = divided = Math.min(100, carried);
  }

  const before = Math.min(period.from.used, divided);
  const rise = divided - before;
  let explainedRise = 0;
  for (const one of work) explainedRise += explained(one);
  let outside: number | null = 0;
  if (work.length === 0) outside = rise;
  else if (figures.length === 0) outside = null;
  // One point can be the provider's rounding.
  else outside = Math.max(0, rise - explainedRise - 1);
  const share = explainedRise === 0 ? 0 : (rise - (outside ?? 0)) / explainedRise;

  const measured: MeasuredPeriod = {
    start: period.start,
    end: period.end,
    resetsAt: period.resetsAt ?? period.start + length,
    from: period.from.at,
    to,
    divided,
    before,
    outside,
    charges: work.map((one) => ({ interval: one.usage.interval, workspace: one.usage.workspace, client: one.usage.client, session: one.usage.session, model: one.usage.model, work: one.work, requests: one.usage.requests, percent: explained(one) * share })),
    workPerPercent: figures.at(-1)?.figure ?? null,
  };
  return { measured, used, estimated, notDivided: used === null ? 0 : used - divided };
}

/** Works out a pool from where its last settled period left off, as it stands at a time: the periods that ended since, and its state. The same record gives the same answer, however it came in. */
export function measure(limit: Limit & { readonly length: Seconds }, limits: readonly Limit[], corrections: Corrections, recorded: Recorded, now: Seconds): { readonly ended: readonly EndedPeriod[]; readonly state: PoolState; readonly learned: Learned | null; readonly accepted?: readonly Reading[] } {
  const { usage, through, promotions = [], isOver = false } = recorded;
  const known = new Map<string | null, boolean>();
  const draws = ({ model }: UsageIn): boolean => known.getOrInsertComputed(model, () => drawsOn(limit, model, limits, corrections));
  const periods = periodsOf(recorded.beginning, recorded.readings, limit.length, now, firstWorkOf(usage, draws));
  const last = periods.at(-1);
  if (isOver && last !== undefined) periods[periods.length - 1] = { ...last, end: now };

  const rates: Rate[] = recorded.learned === null ? [] : [{ since: recorded.learned.since, stretches: [...recorded.learned.stretches], low: [...recorded.learned.low], ...(recorded.learned.latest === undefined ? {} : { latest: recorded.learned.latest }) }];
  const ended: EndedPeriod[] = [];
  let latest: ReturnType<typeof divide> | undefined;
  for (const [index, period] of periods.entries()) {
    const { work, isPriced } = workIn(period, usage, draws);
    learn(rates, period, through, work, promotions, { left: EXPLAINS * risenAtRest(period, usage, through) });
    // Work that is counted in tokens is not explained by what is known of work in dollars.
    latest = divide(period, work, isPriced ? rates : [], limit.length, through, now);
    if (period.end === null) continue;
    // A pool that nobody has used since its last period has begun no other, so none is left when it is gone.
    if (period.next === null && period.resetsAt === null && work.length === 0) continue;
    const following = periods[index + 1];
    ended.push({
      period: latest.measured,
      isConfirmed: following === undefined || following.readings.length > 0 || now >= period.end + DAY,
      next: period.next,
      learned: learnedOf(rates.at(-1)),
    });
  }

  const readAt = readingBy(recorded.readings, now)?.at ?? null;
  const learned = learnedOf(rates.at(-1));
  if (last === undefined || latest === undefined || isOver) return { ended, learned, state: { status: "unread", used: null, estimated: false, readAt, notDivided: 0, present: null } };
  const { measured, ...rest } = latest;
  if (last.resetsAt === null) {
    // The provider names no reset, because nobody has used the pool since the last one.
    const unused = last.readings.at(-1);
    if (unused !== undefined) return { ended, learned, state: { status: "not-begun", used: unused.used, estimated: false, readAt, notDivided: 0, present: null } };
    // The reset has passed, no reading has named the next, and nothing was used since.
    if (measured.charges.length === 0) return { ended, learned, state: { status: "not-begun", ...rest, readAt, notDivided: 0, present: null } };
  }
  const accepted = last.lastUnused === undefined ? last.readings : [last.lastUnused, ...last.readings];
  return { ended, learned, accepted, state: { status: "begun", ...rest, readAt, present: measured } };
}

const learnedOf = (rate: Rate | undefined): Learned | null => (rate === undefined ? null : { since: rate.since, stretches: rate.stretches.slice(-LEARNED_FROM), low: [...rate.low], ...(rate.latest === undefined ? {} : { latest: rate.latest }) });

/** Finds the first measured work for a pool when deciding whether an unused week moved. */
export function firstWorkOf(usage: readonly UsageIn[], draws: (usage: UsageIn) => boolean): FirstWork {
  let worked: Seconds[] | undefined;
  return (since) => {
    worked ??= [...new Set(usage.filter((one) => (one.price > 0 || one.unpricedTokens > 0) && draws(one)).map(({ interval }) => interval))];
    let from = 0;
    for (let to = worked.length; from < to; ) {
      const middle = (from + to) >>> 1;
      if (worked[middle]! < since) from = middle + 1;
      else to = middle;
    }
    return worked[from] ?? null;
  };
}

/** When what a charge was for changed, in the order of time. */
export type ChangesOf = (charge: Pick<Charge, "workspace" | "session">) => readonly Seconds[];

/** Names between which of these changes a charge was made. */
export function between(changesOf: ChangesOf): (charge: Charge) => string {
  const times = new Map<string, readonly Seconds[]>();
  return (charge) => {
    const changes = times.getOrInsertComputed(`${charge.workspace}\n${charge.session}`, () => changesOf(charge));
    return changes.length === 0 ? "" : String(changes.findLast((at) => at <= charge.interval));
  };
}

/** Adds up the charges of each workspace, client key, session and model, apart where `apart` names them differently. */
export function summed<One extends Charge>(charges: readonly One[], apart: (charge: One) => string = () => ""): One[] {
  const sums = new Map<string, One & { interval: Seconds; work: number; requests?: number; percent: number; paid?: number; extra?: number }>();
  for (const charge of charges) {
    const key = `${charge.workspace}\n${charge.client}\n${charge.session}\n${charge.model}\n${apart(charge)}`;
    const sum = sums.get(key);
    if (sum === undefined) sums.set(key, { ...charge });
    else {
      sum.interval = Math.max(sum.interval, charge.interval);
      sum.work += charge.work;
      if (charge.requests !== undefined) sum.requests = (sum.requests ?? 0) + charge.requests;
      sum.percent += charge.percent;
      if (charge.paid !== undefined) sum.paid = (sum.paid ?? 0) + charge.paid;
      if (charge.extra !== undefined) sum.extra = (sum.extra ?? 0) + charge.extra;
    }
  }
  return [...sums.values()];
}
