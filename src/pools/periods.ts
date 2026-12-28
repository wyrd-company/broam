import { INTERVAL, intervalAt, type Reading, type Seconds } from "./types.ts";

/** Where a pool's open period is worked out from. What was before it is settled and stays as it is. */
export interface Beginning {
  /** When the period before it ended. */
  readonly at: Seconds;
  /** Whether the provider named no reset then, because nobody had used the pool since. */
  readonly isWaiting: boolean;
  /** The reset that the period before it ended at, or would have. A reading that still names it is stale. */
  readonly endedReset: Seconds;
}

/** The time between two resets of a pool. */
export interface Period {
  readonly start: Seconds;
  /** The reset that readings name. `null` until one taken since the start has named it. */
  readonly resetsAt: Seconds | null;
  /** When it ended, or `null` for the present one. */
  readonly end: Seconds | null;
  /** From when on intervals count in it, and what was used before that. */
  readonly from: Pick<Reading, "at" | "used">;
  /** The readings that were accepted in it, in their order. */
  readonly readings: readonly Reading[];
}

export interface Timeline {
  readonly periods: readonly Period[];
  /** The present reading of a pool whose provider names no reset. Then no period is present. */
  readonly notBegun: Reading | null;
}

type Open = { -readonly [Key in keyof Period]: Period[Key] } & { readings: Reading[] };

/** The first interval since a time in which work was measured that draws on the pool, or `null`. */
export type FirstWork = (since: Seconds) => Seconds | null;

/** A provider can name one reset a little differently each time. */
const same = (one: Seconds | null, other: Seconds | null): boolean => one !== null && other !== null && Math.abs(one - other) < INTERVAL;

/** Divides a pool's readings since a beginning into its periods, as they stand at a time. The readings are in the order in which they were taken. */
export function periodsOf(beginning: Beginning | null, readings: readonly Reading[], length: Seconds, now: Seconds, firstWork: FirstWork): Timeline {
  const periods: Period[] = [];
  const begin = (start: Seconds, taken: Reading[] = [], resetsAt: Seconds | null = null, from: Period["from"] = { at: start, used: 0 }): Open => ({ start, resetsAt, end: null, from, readings: taken });
  let present: Open | null = beginning === null || beginning.isWaiting ? null : begin(beginning.at);
  let notBegun: Reading | null = null;
  let endedReset = beginning?.endedReset ?? null;
  /** Since when nobody is known to have used the pool. */
  let unusedSince = beginning?.isWaiting ? beginning.at : null;

  const end = (at: Seconds): void => {
    if (present === null) return;
    periods.push({ ...present, end: at });
    endedReset = present.resetsAt;
    present = null;
  };
  /** Ends the present period when its reset has come, and begins the next with it. */
  const reach = (time: Seconds): void => {
    const reset = present?.resetsAt ?? null;
    if (reset === null || time < reset) return;
    end(reset);
    present = begin(reset);
  };
  /** Begins a week that the provider counts from its first use. That request is in the interval that the week began in, or in the one before it when the reset is named a little late. */
  const beginLate = (reading: Reading, since: Seconds): Open => {
    const start = reading.resetsAt! - length;
    const near = Math.max(since, intervalAt(start) - INTERVAL);
    return begin(start, [reading], reading.resetsAt, { at: Math.max(since, Math.min(intervalAt(start), firstWork(near) ?? Infinity)), used: 0 });
  };

  for (const reading of readings) {
    if (reading.at > now) break;
    if (beginning !== null && reading.at < beginning.at) continue;
    reach(reading.at);
    const { at, used, resetsAt } = reading;
    const open = present as Open | null;

    if (open === null) {
      if (resetsAt === null) {
        notBegun = reading;
        unusedSince ??= at;
      } else if (resetsAt <= at) {
        // The first reading there is, of a period that is over.
        if (unusedSince === null) present = begin(resetsAt);
      }
      // A pool that Broam saw before its week began has been measured from the start. Any other begins with its first reading.
      else if (unusedSince === null) present = begin(resetsAt - length, [reading], resetsAt, { at, used });
      else present = beginLate(reading, periods.at(-1)?.end ?? beginning?.at ?? unusedSince);
      continue;
    }

    const last = open.readings.at(-1);
    const hasFallen = last !== undefined && used < last.used - 1;
    if (resetsAt === null) {
      if (open.resetsAt !== null && !hasFallen) {
        open.readings.push(reading);
        continue;
      }
      if (open.resetsAt === null) present = null;
      else end(at);
      notBegun = reading;
      unusedSince = at;
      continue;
    }

    const isStale = at < open.start || resetsAt <= at || resetsAt - open.start < INTERVAL || (open.resetsAt !== null && same(resetsAt, endedReset) && !same(open.resetsAt, endedReset));
    if (isStale) continue;

    if (hasFallen) {
      end(at);
      present = begin(at, [reading], resetsAt);
    } else if (resetsAt - length - open.start >= INTERVAL && isUnused(open, resetsAt - length, firstWork)) {
      present = beginLate(reading, periods.at(-1)?.end ?? beginning?.at ?? open.start);
    } else {
      open.resetsAt = resetsAt;
      open.readings.push(reading);
    }
  }
  reach(now);
  return { periods: present === null ? periods : [...periods, present], notBegun: present === null ? notBegun : null };
}

/** Whether nothing was used in a period before a time: no reading above zero, and no measured work but that of the first request, which began the week. */
function isUnused(open: Open, until: Seconds, firstWork: FirstWork): boolean {
  const work = firstWork(open.from.at);
  return open.readings.every(({ used }) => used === 0) && (work === null || work >= intervalAt(until) - INTERVAL);
}
