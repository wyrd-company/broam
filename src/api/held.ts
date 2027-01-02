import { budgetFor } from "../budgets/division.ts";
import type { Standing } from "../decisions/standing.ts";
import type { BudgetId, HeldThread as View, KnownProvider, Label, Need } from "../interface/v0-2/http-api.generated.ts";
import { purposeBy } from "../labels/labels.ts";
import { providerName } from "../pools/limits.ts";
import { poolRefOf } from "./overrides.ts";
import type { HeldThread } from "../turns/turns.ts";
import { reopensAt, time } from "./words.ts";

/** A held thread with what it is for now. */
export type Held = HeldThread & { readonly label: Label };

/** Whether a page lists a held thread. One that nothing blocks is about to go on, unless Broam left it to a person. */
const isListed = ({ hold, after }: HeldThread): boolean => isLeft(hold) || after.reasons.length > 0;
const isLeft = (hold: HeldThread["hold"]): boolean => hold.kind === "after-run" && hold.isLeft;
const budgetOf = ({ division }: Pick<Standing, "division">, { label }: Held): BudgetId => budgetFor(division, purposeBy(label));

/** How many threads of each budget are held, as a page lists them. */
export function heldCounts(held: readonly Held[], standing: Pick<Standing, "division">): ReadonlyMap<BudgetId, number> {
  const counts = new Map<BudgetId, number>();
  for (const one of held.filter(isListed)) counts.set(budgetOf(standing, one), (counts.get(budgetOf(standing, one)) ?? 0) + 1);
  return counts;
}

/** The held threads that a page lists, in the order in which they go on, of one budget or of all. `needOf` gives what an agent said that its thread needs. */
export function heldViews(held: readonly Held[], standing: Pick<Standing, "at" | "division" | "pools">, needOf: (held: Held) => Need | null, only?: BudgetId): View[] {
  return held.filter((one) => isListed(one) && (only === undefined || budgetOf(standing, one) === only)).map((one): View => {
    const { seen, hold, after: { pool: id, reasons, reopens, since }, label } = one;
    const found = standing.pools.get(id);
    const provider = (found?.limit.provider ?? id.slice(0, id.indexOf("/"))) as KnownProvider;
    const need = needOf(one);
    return {
      thread: { workspace: seen.workspace, thread: seen.id },
      title: seen.title,
      budget: budgetOf(standing, one),
      "work-type": label["work-type"].value,
      // The pool and the provider come from the record of its hold.
      pool: found === undefined ? { id, provider, name: providerName(provider), "full-name": providerName(provider) } : poolRefOf(found.limit),
      since: time(since),
      need: need?.state === "given" ? { low: need.low, high: need.high } : null,
      ...(isLeft(hold) ? { state: "needs-person", reasons: [], reopens: null } : { state: "waiting", reasons, reopens: reopensAt(reasons, reopens, standing.at) }),
    };
  });
}
