import { drawsOn, type Corrections } from "./limits.ts";
import { periodsOf, type Period } from "./periods.ts";
import { endOf, MINUTE, type Interval, type Limit, type Promotion, type Reading, type Seconds, type Usage } from "./types.ts";

/** What one session did with one model in one interval, and what that is of the pool. */
export interface Charge {
  /** The interval, by its start. */
  readonly interval: Seconds;
  readonly client: string | null;
  readonly session: string | null;
  readonly model: string | null;
  /** Tokens at list price, in US dollars. */
  readonly work: number;
  /** Percent of the pool's period. */
  readonly percent: number;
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
  /** What the provider's reading was at `to`, or what is carried forward from measured work. */
  readonly divided: number;
  /** What was used before Broam measured the period. */
  readonly before: number;
  /** What measured work does not explain. `null` while nothing is known about how much one percent takes. */
  readonly outside: number | null;
  readonly charges: readonly Charge[];
  /** The work behind one percent as it was at `to`, in US dollars. `null` until the first five points of rise. */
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
  readonly past: readonly MeasuredPeriod[];
}

/** How far a pool has to rise before the work behind the rise says how much one percent takes. */
const STRETCH = 5;
/** The number of stretches, so fifty points of rise, that the learned figure is the median of. */
const LEARNED_FROM = 10;
/** How many stretches in a row have to say that the provider lowered its allowance. Until then it can be use from outside, which looks the same. */
const LOWERED_AFTER = 3;
/** After how long without a reading use is carried forward. */
export const READING_LOST = 10 * MINUTE;

const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const value of values) total += value;
  return total;
};

function median(values: readonly number[]): number {
  const sorted = values.toSorted((one, other) => one - other);
  const middle = sorted.length / 2;
  return ((sorted[Math.ceil(middle) - 1] ?? 0) + (sorted[Math.floor(middle)] ?? 0)) / 2;
}

type Work = Omit<Charge, "percent">;

/** The intervals that belong to a period: those that began in it since it is measured. */
const intervalsOf = (period: Period, intervals: readonly Interval[]): readonly Interval[] =>
  intervals.filter(({ start }) => start >= period.from.at && (period.end === null || start < period.end));

/** The work behind each use of a pool in some intervals. A model without a price counts at the average price of its provider's other tokens there. */
function workOf(intervals: readonly Interval[], limit: Limit, draws: (usage: Usage) => boolean): Work[] {
  let price = 0;
  let pricedTokens = 0;
  const own: { readonly interval: Seconds; readonly usage: Usage }[] = [];
  for (const { start: interval, usage: all } of intervals) {
    for (const usage of all) {
      if (usage.provider !== limit.provider) continue;
      price += usage.price;
      pricedTokens += usage.tokens - usage.unpricedTokens;
      if (draws(usage)) own.push({ interval, usage });
    }
  }
  const average = pricedTokens === 0 ? 0 : price / pricedTokens;
  const work: Work[] = [];
  for (const { interval, usage } of own) {
    const amount = usage.price + usage.unpricedTokens * average;
    if (amount > 0) work.push({ interval, client: usage.client, session: usage.session, model: usage.model, work: amount });
  }
  return work;
}

/** The latest of the readings that were taken by a time. */
const readingBy = (readings: readonly Reading[], at: Seconds): Reading | undefined => readings.findLast((reading) => reading.at <= at);

/** Five points of rise: when they began and ended, and what one percent of them took. */
interface Stretch {
  readonly since: Seconds;
  readonly to: Seconds;
  readonly figure: number;
}
/** What one percent takes, for the work since a time and until the next of these. */
interface Rate {
  readonly since: Seconds;
  readonly stretches: number[];
  /** The latest stretches, as long as each says that one percent takes less by more than a quarter. */
  readonly low: Stretch[];
}
const figureOf = ({ stretches }: Rate): number => median(stretches.slice(-LEARNED_FROM));

/** Takes one more stretch. It adds to the present figure, or shows that the provider changed the allowance. */
function take(rates: Rate[], stretch: Stretch, promotions: readonly Promotion[]): void {
  const rate = rates.at(-1);
  if (rate === undefined) {
    rates.push({ since: -Infinity, stretches: [stretch.figure], low: [] });
    return;
  }
  const figure = figureOf(rate);
  if (stretch.figure > figure * 1.25) rates.push({ since: stretch.since, stretches: [stretch.figure], low: [] });
  else if (stretch.figure >= figure * 0.75) {
    rate.stretches.push(stretch.figure);
    rate.low.length = 0;
  } else if (promotions.some(({ until }) => rate.since < until && until < stretch.to)) {
    // The end of a promotion says that the allowance falls, so nothing has to confirm it.
    rates.push({ since: stretch.since, stretches: [stretch.figure], low: [] });
  } else if (rate.low.push(stretch) === LOWERED_AFTER) rates.push({ since: rate.low[0]!.since, stretches: rate.low.map((one) => one.figure), low: [] });
}

/** Learns from one more period what one percent takes, by the work behind each five points of rise, and where the provider changed it. */
function learn(rates: Rate[], period: Period, intervals: readonly Interval[], work: readonly Work[], promotions: readonly Promotion[]): void {
  const inInterval = new Map<Seconds, number>();
  for (const { interval, work: amount } of work) inInterval.set(interval, (inInterval.get(interval) ?? 0) + amount);
  let done = 0;
  let from = { at: period.from.at, used: period.from.used, done };
  for (const interval of intervals) {
    done += inInterval.get(interval.start) ?? 0;
    const rise = (readingBy(period.readings, endOf(interval))?.used ?? from.used) - from.used;
    if (rise < STRETCH) continue;
    // A stretch without any work was used outside, and says nothing about what one percent takes.
    if (done > from.done) {
      const stretch = { since: from.at, to: endOf(interval), figure: (done - from.done) / rise };
      for (let count = Math.floor(rise / STRETCH); count > 0; count--) take(rates, stretch, promotions);
    }
    from = { at: endOf(interval), used: from.used + rise, done };
  }
}

/** Divides what a pool rose in a period between the sessions that worked in it. */
function divide(period: Period, intervals: readonly Interval[], work: readonly Work[], rates: readonly Rate[], length: Seconds, now: Seconds): Pick<PoolState, "used" | "estimated" | "notDivided"> & { readonly measured: MeasuredPeriod } {
  const at = period.end ?? now;
  const to = intervals.length === 0 ? period.from.at : endOf(intervals.at(-1)!);
  const figures = rates.map((rate) => ({ since: rate.since, figure: figureOf(rate) }));
  /** What some work is of the pool, by what one percent took when it was done. Until that is known, only the proportions are right. */
  const explained = ({ interval, work: amount }: Work): number => amount / (figures.findLast(({ since }) => since <= interval)?.figure ?? 1);

  const last = period.readings.at(-1);
  const estimated = last === undefined || at - last.at > READING_LOST;
  const since = last ?? period.from;
  let used: number | null = last?.used ?? (work.length === 0 ? period.from.used : null);
  let divided = Math.min(readingBy(period.readings, to)?.used ?? period.from.used, used ?? Infinity);
  if (estimated && figures.length > 0) {
    used = Math.min(100, since.used + sum(work.filter(({ interval }) => interval >= since.at).map(explained)));
    divided = used;
  }

  const before = Math.min(period.from.used, divided);
  const rise = divided - before;
  const explainedRise = sum(work.map(explained));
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
    charges: work.map((one) => ({ interval: one.interval, client: one.client, session: one.session, model: one.model, work: one.work, percent: explained(one) * share })),
    workPerPercent: figures.at(-1)?.figure ?? null,
  };
  return { measured, used, estimated, notDivided: used === null ? 0 : used - divided };
}

export interface Recorded {
  /** The pool's readings, in the order in which they were taken. */
  readonly readings: readonly Reading[];
  /** All closed intervals, in their order. */
  readonly intervals: readonly Interval[];
  /** What a person recorded of the pool. */
  readonly promotions?: readonly Promotion[];
}

/** Works out everything about a pool from what was recorded, as it stands at a time. The same record gives the same answer, however it came in. */
export function measure(limit: Limit & { readonly length: Seconds }, limits: readonly Limit[], corrections: Corrections, recorded: Recorded, now: Seconds): PoolState {
  const { periods, notBegun } = periodsOf(recorded.readings, limit.length, now);
  const known = new Map<string | null, boolean>();
  const draws = ({ model }: Usage): boolean => known.getOrInsertComputed(model, () => drawsOn(limit, model, limits, corrections));
  const rates: Rate[] = [];
  // Each period is divided by what was known when it ended, so a period that is over never changes.
  const results = periods.map((period) => {
    const intervals = intervalsOf(period, recorded.intervals);
    const work = workOf(intervals, limit, draws);
    learn(rates, period, intervals, work, recorded.promotions ?? []);
    return divide(period, intervals, work, rates, limit.length, now);
  });
  const common = {
    readAt: readingBy(recorded.readings, now)?.at ?? null,
    past: results.filter(({ measured }) => measured.end !== null).map(({ measured }) => measured),
  };

  const latest = results.at(-1);
  if (latest === undefined || latest.measured.end !== null) {
    if (notBegun === null) return { ...common, status: "unread", used: null, estimated: false, notDivided: 0, present: null };
    return { ...common, status: "not-begun", used: notBegun.used, estimated: false, notDivided: 0, present: null };
  }
  const { measured, ...rest } = latest;
  // The reset has passed, no reading has named the next, and nothing was used since.
  if (periods.at(-1)?.resetsAt === null && measured.charges.length === 0) return { ...common, ...rest, status: "not-begun", notDivided: 0, present: null };
  return { ...common, ...rest, status: "begun", present: measured };
}
