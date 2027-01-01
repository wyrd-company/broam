import { ordinaryWorkOf } from "./forecast.ts";
import { drawsOn, insideOf, type Corrections } from "./limits.ts";
import { periodsOf, type Beginning, type FirstWork, type GivenBy, type Period } from "./periods.ts";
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
  /** What of the pool it took beside `percent`, which the provider gave back. Absent where it gave nothing back. */
  readonly givenBack?: number;
  /** The work that the share or a loan paid, of a charge that was given back and that an allowance paid in part. Of any other, `percent` and `paid` say it. */
  readonly ordinaryWork?: number;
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
  /** The readings of each limit that is inside this one, by its window. */
  readonly inside?: ReadonlyMap<string, readonly Reading[]>;
  /** The claimed resets that gave back a part of this pool. */
  readonly claims?: readonly Claimed[];
}

/** A held reset that was claimed and gave back a part of its provider's week, by what the provider's list showed. */
export interface Claimed {
  /** The windows that it refilled. */
  readonly windows: readonly string[];
  /** When the list had it last, and when it was first without it. */
  readonly had: Seconds;
  readonly gone: Seconds;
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
/** How far apart a claim can show in the list of held resets and in the readings. Xolotl reads both every five minutes, and a reading can come ahead with any request. */
export const CLAIM_SHOWS_WITHIN = 15 * MINUTE;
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
}
const figureOf = ({ stretches }: Pick<Learned, "stretches">): number => median(stretches.slice(-LEARNED_FROM));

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
function risenAtRest({ from, readings }: Part, usage: readonly UsageIn[], through: Seconds): number {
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
function learn(rates: Rate[], { from, end, readings, work }: Part, through: Seconds, promotions: readonly Promotion[], elsewhere: Elsewhere): void {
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
    }
    before = { at: interval + INTERVAL, used };
    done = { price: 0, tokens: 0, unpricedTokens: 0 };
  }
}

/** A part of a period in which its use only rose, with the work that was done in it: from its beginning, or from where some was given back, until the next such time. */
interface Part extends Omit<Period, "givenBack"> {
  readonly work: readonly Work[];
}
function partsOf({ givenBack, ...period }: Period, work: readonly Work[]): Part[] {
  if (givenBack.length === 0) return [{ ...period, work }];
  return [...givenBack, null].map((next, index) => {
    const from = givenBack[index - 1] ?? period.from;
    const isIn = (at: Seconds): boolean => (index === 0 || at >= from.at) && at < (next?.at ?? Infinity);
    return { ...period, from, end: next?.at ?? period.end, readings: period.readings.filter(({ at }) => isIn(at)), work: work.filter(({ usage }) => isIn(usage.interval)) };
  });
}

/** What a period's use is made of. */
interface Divided {
  readonly before: number;
  readonly outside: number;
  readonly charges: readonly Charge[];
}
const sumOf = (charges: readonly Charge[]): number => charges.reduce((sum, { percent }) => sum + percent, 0);

/** Takes out what was given back when so much is left: of the charges that `isGiven` names first, then of the use that no measured work explains, and only then of the others. So nobody else has used less or more because of it. */
function giveBack({ before, outside, charges }: Divided, left: number, isGiven: (charge: Charge) => boolean): Divided {
  let gone = Math.max(0, before + outside + sumOf(charges) - left);
  /** What stays of an amount, as a part of it. */
  const stays = (amount: number): number => {
    const taken = Math.min(gone, amount);
    gone -= taken;
    return amount === 0 ? 1 : (amount - taken) / amount;
  };
  const less = (charge: Charge, part: number): Charge => (part === 1 || charge.percent === 0 ? charge : { ...charge, percent: charge.percent * part, givenBack: (charge.givenBack ?? 0) + charge.percent * (1 - part) });
  const [ofGiven, ofOutside, ofBefore] = [stays(sumOf(charges.filter(isGiven))), stays(outside), stays(before)];
  const ofOthers = stays(sumOf(charges.filter((charge) => !isGiven(charge))));
  return { before: before * ofBefore, outside: outside * ofOutside, charges: charges.map((charge) => less(charge, isGiven(charge) ? ofGiven : ofOthers)) };
}

/** Divides what a pool rose in a period between the sessions that worked in it. `drawsOnAny` says whether a model draws on one of some windows. */
function divide(period: Period, parts: readonly Part[], work: readonly Work[], rates: readonly Rate[], length: Seconds, through: Seconds, now: Seconds, drawsOnAny: (windows: readonly string[], model: string | null) => boolean): Pick<PoolState, "used" | "estimated" | "notDivided"> & { readonly measured: MeasuredPeriod } {
  const to = Math.max(period.from.at, period.end === null ? through : intervalFrom(period.end));
  const figures = rates.map((rate) => ({ since: rate.since, figure: figureOf(rate) }));
  /** What some work is of the pool, by what one percent took when it was done. Until that is known, only the proportions are right. */
  const explained = ({ usage: { interval }, work: amount }: Work): number => amount / ((figures.findLast(({ since }) => since <= interval) ?? figures[0])?.figure ?? 1);

  const { from, readings } = parts.at(-1)!;
  const last = readings.at(-1);
  // The total of a period that is over stays at its last reading.
  const estimated = period.end === null && (last === undefined || now - last.at > READING_LOST);
  const since = last ?? from;
  let used: number | null = last?.used ?? (work.length === 0 || period.end !== null ? from.used : null);
  let divided = period.end === null ? Math.min(readingBy(readings, to)?.used ?? from.used, used ?? Infinity) : (used ?? 0);
  if (estimated && figures.length > 0) {
    let carried = since.used;
    // Of the interval that the last reading fell into, the part after it counts, as if the work were spread evenly.
    for (const one of work) carried += explained(one) * Math.min(1, Math.max(0, (one.usage.interval + INTERVAL - since.at) / INTERVAL));
    used = divided = Math.min(100, carried);
  }

  let all: Divided = { before: 0, outside: 0, charges: [] };
  for (const [index, part] of parts.entries()) {
    const reached = index === parts.length - 1 ? divided : part.readings.at(-1)!.used;
    const begins = Math.min(part.from.used, reached);
    const given = period.givenBack[index - 1]?.windows;
    all = given === undefined ? { ...all, before: begins } : giveBack(all, begins, ({ model }) => drawsOnAny(given, model));
    const rise = reached - begins;
    let explainedRise = 0;
    for (const one of part.work) explainedRise += explained(one);
    // One point can be the provider's rounding. Where no figure is known, nobody can say what is from outside.
    const outside = part.work.length === 0 ? rise : figures.length === 0 ? 0 : Math.max(0, rise - explainedRise - 1);
    const share = explainedRise === 0 ? 0 : (rise - outside) / explainedRise;
    const charges = part.work.map((one): Charge => ({ interval: one.usage.interval, workspace: one.usage.workspace, client: one.usage.client, session: one.usage.session, model: one.usage.model, work: one.work, requests: one.usage.requests, percent: explained(one) * share }));
    all = { ...all, outside: all.outside + outside, charges: [...all.charges, ...charges] };
  }

  const measured: MeasuredPeriod = {
    start: period.start,
    end: period.end,
    resetsAt: period.resetsAt ?? period.start + length,
    from: period.from.at,
    to,
    divided,
    before: all.before,
    outside: work.length > 0 && figures.length === 0 ? null : all.outside,
    charges: all.charges,
    workPerPercent: figures.at(-1)?.figure ?? null,
  };
  return { measured, used, estimated, notDivided: used === null ? 0 : used - divided };
}

/**
 * Tells a claimed reset that gave back a part of a pool from one that began its week anew, as far as is known at a time.
 * It was claimed when the list of held resets lost one of that kind about then and the pool fell by no more than the
 * limits that it refills had. A limit inside a pool never holds more of it than it shows of itself. As long as the list
 * can still show a claim the week goes on, so that nothing is settled too soon.
 */
function claimedBy(limit: Limit, limits: readonly Limit[], { inside = new Map(), claims = [] }: Pick<Recorded, "inside" | "claims">, now: Seconds): GivenBy {
  const all = insideOf(limit, limits).map(({ window }) => window);
  return (last, lower) => {
    const since = last.at - CLAIM_SHOWS_WITHIN;
    /** The most that a limit showed until then. Its own reading can have fallen before this one. */
    const had = (window: string): number => {
      const readings = (inside.get(window) ?? []).filter(({ at }) => at <= lower.at);
      return Math.max(0, ...readings.slice(Math.max(0, readings.findLastIndex(({ at }) => at <= since))).map(({ used }) => used));
    };
    const explains = (windows: readonly string[]): boolean => last.used - lower.used <= windows.reduce((sum, window) => sum + had(window), 0) + 1;
    const claim = claims.find((one) => one.gone >= since && one.had <= lower.at + CLAIM_SHOWS_WITHIN && explains(one.windows));
    return claim?.windows ?? (now < lower.at + CLAIM_SHOWS_WITHIN && explains(all) ? all : null);
  };
}

/** Works out a pool from where its last settled period left off, as it stands at a time: the periods that ended since, and its state. The same record gives the same answer, however it came in. */
export function measure(limit: Limit & { readonly length: Seconds }, limits: readonly Limit[], corrections: Corrections, recorded: Recorded, now: Seconds): { readonly ended: readonly EndedPeriod[]; readonly state: PoolState } {
  const { usage, through, promotions = [], isOver = false } = recorded;
  const known = new Map<string | null, boolean>();
  const draws = ({ model }: UsageIn): boolean => known.getOrInsertComputed(model, () => drawsOn(limit, model, limits, corrections));
  const periods = periodsOf(recorded.beginning, recorded.readings, limit.length, now, firstWorkOf(usage, draws), claimedBy(limit, limits, recorded, now));
  const drawsOnAny = (windows: readonly string[], model: string | null): boolean => insideOf(limit, limits).some((one) => windows.includes(one.window) && drawsOn(one, model, limits, corrections));
  const last = periods.at(-1);
  if (isOver && last !== undefined) periods[periods.length - 1] = { ...last, end: now };

  const rates: Rate[] = recorded.learned === null ? [] : [{ since: recorded.learned.since, stretches: [...recorded.learned.stretches], low: [...recorded.learned.low] }];
  const ended: EndedPeriod[] = [];
  let latest: ReturnType<typeof divide> | undefined;
  for (const [index, period] of periods.entries()) {
    const { work, isPriced } = workIn(period, usage, draws);
    const parts = partsOf(period, work);
    const elsewhere = { left: EXPLAINS * parts.reduce((sum, part) => sum + risenAtRest(part, usage, through), 0) };
    for (const part of parts) learn(rates, part, through, promotions, elsewhere);
    // Work that is counted in tokens is not explained by what is known of work in dollars.
    latest = divide(period, parts, work, isPriced ? rates : [], limit.length, through, now, drawsOnAny);
    if (period.end === null) continue;
    // A pool that nobody has used since its last period has begun no other, so none is left when it is gone.
    if (period.next === null && period.resetsAt === null && work.length === 0) continue;
    const following = periods[index + 1];
    ended.push({
      period: latest.measured,
      // What was given back last is only taken for that until a claim can no longer show.
      isConfirmed: following === undefined || ((following.readings.length > 0 || now >= period.end + DAY) && now >= (period.givenBack.at(-1)?.at ?? -Infinity) + CLAIM_SHOWS_WITHIN),
      next: period.next,
      learned: learnedOf(rates.at(-1)),
    });
  }

  const readAt = readingBy(recorded.readings, now)?.at ?? null;
  if (last === undefined || latest === undefined || isOver) return { ended, state: { status: "unread", used: null, estimated: false, readAt, notDivided: 0, present: null } };
  const { measured, ...rest } = latest;
  if (last.resetsAt === null) {
    // The provider names no reset, because nobody has used the pool since the last one.
    const unused = last.readings.at(-1);
    if (unused !== undefined) return { ended, state: { status: "not-begun", used: unused.used, estimated: false, readAt, notDivided: 0, present: null } };
    // The reset has passed, no reading has named the next, and nothing was used since.
    if (measured.charges.length === 0) return { ended, state: { status: "not-begun", ...rest, readAt, notDivided: 0, present: null } };
  }
  return { ended, state: { status: "begun", ...rest, readAt, present: measured } };
}

const learnedOf = (rate: Rate | undefined): Learned | null => (rate === undefined ? null : { since: rate.since, stretches: rate.stretches.slice(-LEARNED_FROM), low: [...rate.low] });

function firstWorkOf(usage: readonly UsageIn[], draws: (usage: UsageIn) => boolean): FirstWork {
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
  const sums = new Map<string, One & { interval: Seconds; work: number; requests?: number; percent: number; paid?: number; givenBack?: number; ordinaryWork?: number }>();
  for (const charge of charges) {
    const key = `${charge.workspace}\n${charge.client}\n${charge.session}\n${charge.model}\n${apart(charge)}`;
    const sum = sums.get(key);
    if (sum === undefined) sums.set(key, { ...charge });
    else {
      if (sum.ordinaryWork !== undefined || charge.ordinaryWork !== undefined) sum.ordinaryWork = ordinaryWorkOf(sum) + ordinaryWorkOf(charge);
      sum.interval = Math.max(sum.interval, charge.interval);
      sum.work += charge.work;
      if (charge.requests !== undefined) sum.requests = (sum.requests ?? 0) + charge.requests;
      sum.percent += charge.percent;
      if (charge.paid !== undefined) sum.paid = (sum.paid ?? 0) + charge.paid;
      if (charge.givenBack !== undefined) sum.givenBack = (sum.givenBack ?? 0) + charge.givenBack;
    }
  }
  return [...sums.values()];
}
