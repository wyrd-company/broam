import type { Percent, Time } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";

export const time = (at: Seconds): Time => new Date(at * 1000).toISOString().replace(".000Z", "Z");
export const timeOrNull = (at: Seconds | null): Time | null => (at === null ? null : time(at));
export const tenth = (percent: number): Percent => Math.round(percent * 10) / 10;
export const tenthOrNull = (percent: number | null): Percent | null => (percent === null ? null : tenth(percent));

/** Rounds the parts of a whole to a tenth so that they add up to the whole, rounded. */
export function roundedParts(whole: number, parts: readonly number[]): Percent[] {
  const exact = parts.map((part) => part * 10);
  const rounded = exact.map((part) => Math.floor(part + 1e-9));
  let missing = Math.round(whole * 10) - rounded.reduce((sum, part) => sum + part, 0);
  const byRest = exact.map((part, index) => ({ index, rest: part - rounded[index]! })).toSorted((one, other) => other.rest - one.rest);
  for (const { index } of byRest) if (missing-- > 0) rounded[index]!++;
  return rounded.map((part) => part / 10);
}
