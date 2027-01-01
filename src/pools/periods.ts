import { DAY, INTERVAL, intervalAt, type Reading, type Seconds } from "./types.ts";

/** Where a pool's open period is worked out from. What was before it is settled and stays as it is. */
export interface Beginning {
  /** When the period before it ended. */
  readonly at: Seconds;
  /** From when on readings are about it. The first of them can have come later than the period began, and what was read in between had been passed over. */
  readonly readFrom: Seconds;
  /** What the last reading of that period said. A reading that still says it is stale. */
  readonly ended: Ended;
}
interface Ended {
  readonly resetsAt: Seconds;
  readonly used: number;
}

/** The time between two resets of a pool. */
export interface Period {
  readonly start: Seconds;
  /** The reset that readings name. `null` until one has named it. */
  readonly resetsAt: Seconds | null;
  /** When it ended, or `null` for the present one. */
  readonly end: Seconds | null;
  /** Where the next one goes on from, once this one has ended. */
  readonly next: Beginning | null;
  /** From when on intervals count in it, and what was used before that. */
  readonly from: Pick<Reading, "at" | "used">;
  /** The readings that were accepted in it, in their order. */
  readonly readings: readonly Reading[];
  /** Last accepted zero before an unused week moved forward. It proves the pool was read, but is outside the measured period. */
  readonly lastUnused?: Reading;
}

type Open = { -readonly [Key in keyof Period]: Period[Key] } & { readings: Reading[] };

/** The first interval since a time in which work was measured that draws on the pool, or `null`. */
export type FirstWork = (since: Seconds) => Seconds | null;

/**
 * Divides a pool's readings since a beginning into its periods, as they stand at a time. The readings are in the order in
 * which they were taken. All but the last period have ended. Once a period has ended, the next one is open from then on,
 * and its start is settled by the reading that names its reset.
 *
 * `periods.test.ts` has a table of what each reading does in each state.
 */
export function periodsOf(beginning: Beginning | null, readings: readonly Reading[], length: Seconds, now: Seconds, firstWork: FirstWork): Period[] {
  const periods: Period[] = [];
  const begin = (start: Seconds): Open => ({ start, resetsAt: null, end: null, next: null, from: { at: start, used: 0 }, readings: [] });
  let open: Open | null = beginning === null ? null : begin(beginning.at);
  let ended: Ended | null = beginning?.ended ?? null;

  /** Ends the open period, whose reset a reading has named, and begins the next. */
  const end = (period: Period, resetsAt: Seconds, at: Seconds, readFrom = at): Open => {
    ended = { resetsAt, used: period.readings.at(-1)?.used ?? period.from.used };
    periods.push({ ...period, end: at, next: { at, readFrom, ended } });
    return begin(at);
  };
  /** Ends the open period when its reset has come. */
  const reach = (time: Seconds): void => {
    if (open !== null && open.resetsAt !== null && time >= open.resetsAt) open = end(open, open.resetsAt, open.resetsAt);
  };

  for (const reading of readings) {
    if (reading.at > now) break;
    if (beginning !== null && reading.at < beginning.readFrom) continue;
    reach(reading.at);
    if (open === null) {
      [open, ended] = first(reading, length);
      continue;
    }
    if (isStale(reading, open, ended)) continue;
    if (open.resetsAt !== null && isOfTheNext(reading, open, open.resetsAt, length, firstWork)) open = end(open, open.resetsAt, reading.at);
    const before = periods.at(-1);
    const start = (reading.resetsAt ?? 0) - length;
    // However the period before ended, its next one began a window before the reset that its first reading names, when that is between the two readings. After a day without a reading it is too late for that.
    if (before && open.readings.length === 0 && start > before.readings.at(-1)!.at && start < open.start && reading.at < open.start + DAY) open = end(periods.pop()!, before.resetsAt!, start, reading.at);
    accept(open, reading, length, firstWork, periods.length === 0 && beginning === null);
  }
  reach(now);
  return open === null ? periods : [...periods, open];
}

/** The period of the first reading that there is. Broam measures it from then on. */
function first(reading: Reading, length: Seconds): [Open, Ended | null] {
  const { at, used, resetsAt } = reading;
  const open = { end: null, next: null, readings: [reading] };
  if (resetsAt === null) return [{ ...open, start: at, resetsAt, from: { at, used: 0 } }, null];
  if (resetsAt > at) return [{ ...open, start: resetsAt - length, resetsAt, from: { at, used } }, null];
  // It is about a period that is over, so it says only when the next one began.
  return [{ ...open, start: resetsAt, resetsAt: null, from: { at: resetsAt, used: 0 }, readings: [] }, { resetsAt, used }];
}

/** Whether a reading is about a period that has ended. Resets only ever move ahead, so one that names an earlier reset is. */
function isStale({ at, used, resetsAt }: Reading, open: Open, ended: Ended | null): boolean {
  if (at < open.start) return true;
  if (resetsAt === null) return false;
  // Two resets that are named less than an interval apart can be one, because a provider names it a little differently each time.
  if (resetsAt <= at || resetsAt - open.start < INTERVAL) return true;
  const present = open.resetsAt ?? ended?.resetsAt;
  if (present !== undefined && present - resetsAt >= INTERVAL) return true;
  if (ended === null || Math.abs(resetsAt - ended.resetsAt) >= INTERVAL) return false;
  // Two periods can also end that close together. The nearer reset is the one that is meant, and until one is named, what was used tells.
  return open.resetsAt === null ? used >= ended.used - 1 : Math.abs(resetsAt - ended.resetsAt) < Math.abs(resetsAt - open.resetsAt);
}

/** Whether a reading shows that the open period ended before its reset: less is used, or another reset is named although something was used before this one. */
function isOfTheNext({ used, resetsAt }: Reading, open: Open, present: Seconds, length: Seconds, firstWork: FirstWork): boolean {
  if (used < (open.readings.at(-1)?.used ?? 0) - 1) return true;
  return resetsAt !== null && resetsAt - present >= INTERVAL && !isUnused(open, resetsAt - length, firstWork);
}

/** Takes a reading into the open period, and settles when that began once the reading names its reset. */
function accept(open: Open, reading: Reading, length: Seconds, firstWork: FirstWork, isFirst: boolean): void {
  if (reading.resetsAt !== null) {
    const start = reading.resetsAt - length;
    if (isFirst && open.resetsAt === null && start < open.start) {
      // Broam met the pool before anyone had used it, and the provider now says since when its week counts.
      open.start = start;
      open.from = { at: start, used: 0 };
    } else if (start - open.start >= INTERVAL && isUnused(open, start, firstWork)) {
      // The provider counts the week from its first use. That request is in the interval that the week began in, or in the one before when the reset is named a little late.
      const near = Math.max(open.from.at, intervalAt(start) - INTERVAL);
      open.start = start;
      open.from = { at: Math.max(open.from.at, Math.min(intervalAt(start), firstWork(near) ?? Infinity)), used: 0 };
      const earlier = open.readings.findLast(({ at }) => at < start);
      if (earlier !== undefined) open.lastUnused = earlier;
      open.readings = open.readings.filter(({ at }) => at >= start);
    }
    open.resetsAt = reading.resetsAt;
  }
  open.readings.push(reading);
}

/** Whether nothing was used in the open period before a time: no reading above zero until then or of the reset that is named, and no measured work but that of the first request, which began the week. */
function isUnused(open: Open, until: Seconds, firstWork: FirstWork): boolean {
  const work = firstWork(open.from.at);
  return open.readings.every(({ at, used, resetsAt }) => used === 0 || (at >= until && resetsAt === null)) && (work === null || work >= intervalAt(until) - INTERVAL);
}
