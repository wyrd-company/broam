import { DAY, HOUR, type Reading, type Seconds } from "./types.ts";

// What can be used of a provider's week without counting against any budget: what would be lost at its reset, and what an
// early reset gave back while the use from before it still counts. Everything here comes from what it is given.

/** How long before the end of a week what is left of it can become a windfall. */
const LAST = 2 * DAY;
/** How many points more than time there have to be left for that to begin. They are not taken off it. */
const LEAD = 15;
/** How much earlier than the provider said a reset has to come to count as early. A full week ends within minutes of that. */
const EARLY = HOUR;

/** A week that goes on, by what a windfall of it depends on. */
export interface WeekLeft {
  /** Its readings in order, with what was worked out since the last one where that is known. */
  readonly readings: readonly Pick<Reading, "at" | "used">[];
  /** Its reset, or the one that a person expects before that. */
  readonly planUntil: Seconds;
  readonly length: Seconds;
  readonly reserve: number;
}

/** How many percent of a week are left above its reserve beyond what time is left. */
const leadAt = ({ planUntil, length, reserve }: Omit<WeekLeft, "readings">, used: number, at: Seconds): number =>
  Math.max(0, 100 - reserve - used) - Math.max(0, ((planUntil - at) / length) * 100);

/**
 * What would be lost at the reset, in percent of the week. It begins in the last two days once there is clearly more left
 * than time, and goes on until nothing is, also when the lead gets small. Whether it has begun follows from the readings
 * alone, so a restart changes nothing.
 */
export function expiringAt(week: WeekLeft, at: Seconds): number {
  const from = week.planUntil - LAST;
  if (at < from) return 0;
  let isOpen = false;
  let used: number | null = null;
  const look = (time: Seconds): void => {
    if (used === null || time < from) return;
    const lead = leadAt(week, used, time);
    isOpen = lead > 0 && (isOpen || lead >= LEAD);
  };
  for (const reading of week.readings) {
    if (reading.at > at) break;
    // The lead grows while nothing is used, so it was largest right before the next reading.
    look(reading.at);
    used = reading.used;
    look(reading.at);
  }
  look(at);
  return isOpen ? Math.max(0, leadAt(week, used!, at)) : 0;
}

/** When a week ended, and when its provider had said that it would. */
export interface Ended {
  readonly end: Seconds;
  readonly resetsAt: Seconds;
}
/** When the present week of a limit began early, or `null` when it did not. */
export function earlyReset(ends: readonly Ended[], at: Seconds): Seconds | null {
  const last = ends.filter(({ end }) => end <= at).reduce<Ended | null>((latest, one) => (latest === null || one.end > latest.end ? one : latest), null);
  return last !== null && last.resetsAt - last.end > EARLY ? last.end : null;
}

/** What an early reset gives back, in US dollars: as much as budgets still have counted of the week before it, up to what the week has above its reserve, without what that has paid already. */
export const refillOf = ({ before, capacity, reserve, paid }: { /** Without what allowances paid. */ readonly before: number; readonly capacity: number; readonly reserve: number; readonly paid: number }): number =>
  Math.max(0, Math.min(before, capacity * (1 - reserve / 100)) - paid);
