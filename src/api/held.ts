import type { Standing } from "../decisions/standing.ts";
import { saidOf } from "../events/gates.ts";
import type { BudgetId, HeldThread as View, Need } from "../interface/http-api.generated.ts";
import type { Attributions } from "../labels/attribution.ts";
import type { HeldThread } from "../turns/turns.ts";
import { reopensAt, time } from "./words.ts";

/** Whether a page lists a held thread. One that nothing blocks is about to go on, unless Broam left it to a person. */
const isListed = ({ hold, after }: HeldThread): boolean => isLeft(hold) || after.reasons.length > 0;
const isLeft = (hold: HeldThread["hold"]): boolean => hold.kind === "after-run" && hold.isLeft;

/** How many threads of each budget are held, as a page lists them. */
export function heldCounts(held: readonly HeldThread[], by: Attributions): ReadonlyMap<BudgetId, number> {
  const counts = new Map<BudgetId, number>();
  for (const one of held.filter(isListed)) {
    const budget = by.of(one.seen.workspace, one.seen.id).budget.id;
    counts.set(budget, (counts.get(budget) ?? 0) + 1);
  }
  return counts;
}

/** The held threads that a page lists, in the order in which they go on, of one budget or of all. */
export function heldViews(
  held: readonly HeldThread[],
  standing: Pick<Standing, "at">,
  by: Attributions,
  needOf: (held: HeldThread) => Need | null,
  only?: BudgetId,
): View[] {
  return held
    .filter((one) => isListed(one) && (only === undefined || by.of(one.seen.workspace, one.seen.id).budget.id === only))
    .map((one): View => {
      const { seen, hold, after: { reasons, reopens, since } } = one;
      const need = needOf(one);
      return {
        thread: { workspace: seen.workspace, thread: seen.id },
        title: seen.title,
        "work-type": by.workType(seen.workspace, seen.id).value,
        since: time(since),
        need: need?.state === "given" ? { "low-usd": need["low-usd"], "high-usd": need["high-usd"] } : null,
        ...(isLeft(hold)
          ? { state: "needs-person", reasons: [], reopens: null }
          : { state: "waiting", reasons: reasons.map(saidOf), reopens: reopensAt(reasons, reopens, standing.at) }),
      };
    });
}
