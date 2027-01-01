import { INTERVAL, MINUTE, WEEK, type Interval, type Promotion, type Reading, type Seconds, type Usage } from "../src/pools/types.ts";

/** A Monday at 09:00:00 UTC, on the boundary of an interval. */
export const MONDAY = Date.UTC(2027, 2, 1, 9) / 1000;

export const used = (session: string, price: number, rest: Partial<Usage> = {}): Usage => ({ account: "claude-1", workspace: null, client: "agents/box", session, provider: "claude", model: "claude-opus-5-6", requests: 1, tokens: Math.round(price * 1000), price, unpricedTokens: 0, ...rest });

export interface Story {
  readonly from: Seconds;
  readonly to: Seconds;
  /** When the provider resets, on its date or ahead of it, each with the reset it names from then on. The first is the period that `from` is in. `used` is what is used then, by what was used before. */
  readonly weeks: readonly { readonly start: Seconds; readonly resetsAt?: Seconds; readonly used?: number | ((before: number) => number) }[];
  /** What each interval holds, by its start. */
  readonly work?: (start: Seconds) => readonly Usage[];
  /** Percent used in an interval that never passed Xolotl. */
  readonly outside?: (start: Seconds) => number;
  /** What the provider counts some work as, in US dollars. Without it, its price. */
  readonly counts?: (usage: Usage) => number;
  /** How long the window is. Without it, a week. */
  readonly length?: Seconds;
  /** US dollars that one percent takes, at a time. */
  readonly takes?: (at: Seconds) => number;
  /** Whether the provider can be read at a time. */
  readonly isRead?: (at: Seconds) => boolean;
}

export interface Told {
  readonly readings: readonly Reading[];
  /** What the provider said two minutes into each interval. Xolotl gives that only until the interval is over. */
  readonly between: readonly Reading[];
  readonly intervals: readonly Interval[];
  readonly promotions?: readonly Promotion[];
}

/** A made-up provider: it counts exactly, reports whole percents, and is read a minute before each interval ends. */
export function told({ from, to, weeks, work = () => [], outside = () => 0, takes = () => 10, counts = ({ price }) => price, isRead = () => true, length = WEEK }: Story): Told {
  const readings: Reading[] = [];
  const between: Reading[] = [];
  const intervals: Interval[] = [];
  let level = 0;
  let week = -1;
  for (let start = from; start < to; start += INTERVAL) {
    const at = start + INTERVAL - MINUTE;
    const reach = (time: Seconds): void => {
      while (weeks[week + 1] !== undefined && weeks[week + 1]!.start <= time) level = usedAt(weeks[++week]!.used ?? 0);
    };
    const usedAt = (left: number | ((before: number) => number)): number => (typeof left === "number" ? left : left(level));
    const read = (time: Seconds): Reading => ({ at: time, used: Math.min(100, Math.floor(level + 1e-9)), resetsAt: weeks[week]!.resetsAt ?? weeks[week]!.start + length });
    reach(start + 2 * MINUTE);
    if (week >= 0 && isRead(start + 2 * MINUTE)) between.push(read(start + 2 * MINUTE));
    reach(at);
    const usage = work(start);
    level += usage.reduce((sum, one) => sum + counts(one), 0) / takes(start) + outside(start);
    intervals.push({ start, usage });
    if (isRead(at)) readings.push(read(at));
  }
  return { readings, between, intervals };
}
