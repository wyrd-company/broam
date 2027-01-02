import type { Percent } from "../interface/v0-2/http-api.generated.ts";

export const tenth = (percent: number): Percent => Math.round(percent * 10) / 10;

/** Rounds the parts of a whole to a tenth so that they add up to the whole, rounded. */
export function roundedParts(whole: number, parts: readonly number[]): Percent[] {
  const exact = parts.map((part) => part * 10);
  const rounded = exact.map((part) => Math.floor(part + 1e-9));
  let missing = Math.round(whole * 10) - rounded.reduce((sum, part) => sum + part, 0);
  const byRest = exact.map((part, index) => ({ index, rest: part - rounded[index]! })).toSorted((one, other) => other.rest - one.rest);
  for (const { index } of byRest) if (missing-- > 0) rounded[index]!++;
  return rounded.map((part) => part / 10);
}
