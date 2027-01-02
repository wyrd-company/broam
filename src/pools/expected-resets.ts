import type { PoolId } from "../interface/v0-2/http-api.generated.ts";
import { outerOf } from "./limits.ts";
import { HOUR, poolId, type Limit, type Reading, type Seconds } from "./types.ts";

/** What a person entered for one pool of the measured account, in the week beginning at `week`. */
export interface Announcement {
  readonly account: string;
  readonly week: Seconds;
  readonly expectedAt: Seconds;
  readonly by: string;
  /** The first reading that showed the same week two hours later. */
  readonly missedAt: Seconds | null;
}

export const GRACE = 2 * HOUR;

/** Only readings accepted in the open period count. A moving start of an unused week is no end. */
export function afterReadings(entry: Announcement, prevEnd: Seconds, readings: readonly Reading[]): Announcement | null {
  if (prevEnd > entry.week) return null;
  if (entry.missedAt !== null) return entry;
  const evidence = readings.find(({ at }) => at >= entry.expectedAt + GRACE);
  if (evidence === undefined) return entry;
  if (!readings.some(({ at, used }) => at <= evidence.at && used > 0)) return null;
  return { ...entry, missedAt: evidence.at };
}

export interface Expected {
  readonly pool: PoolId;
  readonly at: Seconds;
  readonly by: string;
  readonly state: "expected" | "due" | "unknown" | "missed";
}

export function expectation(pool: PoolId, { expectedAt: at, by, missedAt }: Announcement, now: Seconds): Expected {
  return { pool, at, by, state: missedAt !== null ? "missed" : now < at ? "expected" : now < at + GRACE ? "due" : "unknown" };
}

export const live = (entry: Expected | null): boolean => entry?.state === "expected" || entry?.state === "due";

/** Once due, there is no time left to forecast, even when the last measured interval ended earlier. */
export function horizonOf(entry: Expected | null, measuredTo: Seconds): Seconds | undefined {
  if (entry?.state === "expected") return entry.at;
  return entry?.state === "due" ? Math.min(entry.at, measuredTo) : undefined;
}

/** The earliest live entry wins, with the pool's own first on a tie. An old warning never hides a live entry. */
export function expectedFor(entries: ReadonlyMap<PoolId, Announcement>, limit: Limit, limits: readonly Limit[], now: Seconds, resetsAt: Seconds, prevEnd?: (one: Limit) => Seconds): Expected | null {
  const outer = outerOf(limit, limits);
  const all = (outer === null ? [limit] : [limit, outer]).flatMap((one) => {
    const id = poolId(one);
    const entry = entries.get(id);
    return entry?.account === one.account && entry.expectedAt < resetsAt && (prevEnd === undefined || entry.week >= prevEnd(one)) ? [expectation(id, entry, now)] : [];
  });
  return all.filter(live).sort((a, b) => a.at - b.at)[0] ?? all[0] ?? null;
}
