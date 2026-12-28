import { INTERVAL, MINUTE, WEEK, type Interval, type Promotion, type Reading, type Seconds, type Usage } from "../src/pools/types.ts";

/** A Monday at 09:00:00 UTC, on the boundary of an interval. */
export const MONDAY = Date.UTC(2027, 2, 1, 9) / 1000;

export const used = (session: string, price: number, rest: Partial<Usage> = {}): Usage => ({ account: null, client: "agents/box", session, provider: "claude", model: "claude-opus-5-6", requests: 1, tokens: Math.round(price * 1000), price, unpricedTokens: 0, ...rest });

export interface Story {
  readonly from: Seconds;
  readonly to: Seconds;
  /** When the provider resets, on its date or ahead of it, each with the reset it names from then on. The first is the period that `from` is in. */
  readonly weeks: readonly { readonly start: Seconds; readonly resetsAt?: Seconds; readonly used?: number }[];
  /** What each interval holds, by its start. */
  readonly work?: (start: Seconds) => readonly Usage[];
  /** Percent used in an interval that never passed Xolotl. */
  readonly outside?: (start: Seconds) => number;
  /** How long the window is. Without it, a week. */
  readonly length?: Seconds;
  /** US dollars that one percent takes, at a time. */
  readonly takes?: (at: Seconds) => number;
  /** Whether the provider can be read at a time. */
  readonly isRead?: (at: Seconds) => boolean;
}

export interface Told {
  readonly readings: readonly Reading[];
  readonly intervals: readonly Interval[];
  readonly promotions?: readonly Promotion[];
}

/** A made-up provider: it counts exactly, reports whole percents, and is read a minute before each interval ends. */
export function told({ from, to, weeks, work = () => [], outside = () => 0, takes = () => 10, isRead = () => true, length = WEEK }: Story): Told {
  const readings: Reading[] = [];
  const intervals: Interval[] = [];
  let level = 0;
  let week = -1;
  for (let start = from; start < to; start += INTERVAL) {
    const at = start + INTERVAL - MINUTE;
    while (weeks[week + 1] !== undefined && weeks[week + 1]!.start <= at) level = weeks[++week]!.used ?? 0;
    const usage = work(start);
    level += usage.reduce((sum, { price }) => sum + price, 0) / takes(start) + outside(start);
    intervals.push({ start, usage });
    const present = weeks[week]!;
    if (isRead(at)) readings.push({ at, used: Math.min(100, Math.floor(level + 1e-9)), resetsAt: present.resetsAt ?? present.start + length });
  }
  return { readings, intervals };
}
