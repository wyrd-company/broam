import { INTERVAL, type Reading, type Seconds } from "./types.ts";

/** The time between two resets of a pool. */
export interface Period {
  readonly start: Seconds;
  /** The reset that readings name. `null` until one taken since the start has named it. */
  readonly resetsAt: Seconds | null;
  /** When it ended, or `null` for the present one. */
  readonly end: Seconds | null;
  /** Since when Broam measures it, and what was used before that. */
  readonly from: Pick<Reading, "at" | "used">;
  /** The readings that were taken in it, in their order. */
  readonly readings: readonly Reading[];
}

export interface Timeline {
  readonly periods: readonly Period[];
  /** The present reading of a pool whose provider names no reset. Then no period is present. */
  readonly notBegun: Reading | null;
}

type Open = { -readonly [Key in keyof Period]: Period[Key] } & { readings: Reading[] };

/** A provider can name one reset a little differently each time. */
const same = (one: Seconds | null, other: Seconds | null): boolean => one !== null && other !== null && Math.abs(one - other) < INTERVAL;

/** Divides a pool's readings into its periods, as they stand at a time. The readings are in the order in which they were taken. */
export function periodsOf(readings: readonly Reading[], length: Seconds, now: Seconds): Timeline {
  const periods: Period[] = [];
  let present: Open | null = null;
  let notBegun: Reading | null = null;

  const begin = (start: Seconds, resetsAt: Seconds | null, taken: Reading[]): Open => ({ start, resetsAt, end: null, from: { at: start, used: 0 }, readings: taken });
  const end = (at: Seconds): void => {
    if (present !== null) periods.push({ ...present, end: at });
    present = null;
  };
  /** Ends the present period when its reset has come, and begins the next with it. */
  const reach = (time: Seconds): void => {
    const reset = present?.resetsAt ?? null;
    if (reset === null || time < reset) return;
    end(reset);
    present = begin(reset, null, []);
  };

  for (const reading of readings) {
    if (reading.at > now) break;
    reach(reading.at);
    const { at, used, resetsAt } = reading;
    const open = present as Open | null;

    if (open === null) {
      if (resetsAt === null) notBegun = reading;
      else if (resetsAt <= at) present = begin(resetsAt, null, []);
      // A pool that Broam saw before its week began has been measured from the start. Any other begins with its first reading.
      else if (notBegun === null) present = { ...begin(resetsAt - length, resetsAt, [reading]), from: { at, used } };
      else present = begin(resetsAt - length, resetsAt, [reading]);
      continue;
    }

    const last = open.readings.at(-1);
    if (resetsAt === null) {
      if (open.resetsAt === null) present = null;
      else if (last !== undefined && used < last.used - 1) end(at);
      else {
        open.readings.push(reading);
        continue;
      }
      notBegun = reading;
      continue;
    }

    const ended = periods.at(-1)?.resetsAt ?? null;
    const isStale = at < open.start || resetsAt <= at || resetsAt - open.start < INTERVAL || (open.resetsAt !== null && same(resetsAt, ended) && !same(open.resetsAt, ended));
    if (isStale) continue;

    if (last !== undefined && used < last.used - 1) {
      end(at);
      present = begin(at, resetsAt, [reading]);
    } else if (resetsAt - length - open.start >= INTERVAL && open.readings.every((earlier) => earlier.used === 0)) {
      // Nobody has used it since the reset, so the provider's week began later.
      present = begin(resetsAt - length, resetsAt, [reading]);
    } else {
      open.resetsAt = resetsAt;
      open.readings.push(reading);
    }
  }
  reach(now);
  return { periods: present === null ? periods : [...periods, present], notBegun: present === null ? notBegun : null };
}
