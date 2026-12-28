import { Budgets, COVERING, isSound } from "../src/budgets/budgets.ts";
import { Counting } from "../src/budgets/counting.ts";
import { workedBefore } from "../src/budgets/waiting.ts";
import { Changes } from "../src/changes/changes.ts";
import { nextReset, Standings, type Going } from "../src/decisions/standing.ts";
import { Labels } from "../src/labels/labels.ts";
import { Pools } from "../src/pools/pools.ts";
import type { Seconds } from "../src/pools/types.ts";
import type { Xolotl } from "../src/sources/xolotl.ts";
import type { Store } from "../src/store/store.ts";
import { purposesOf, whose } from "../src/workspaces/whose.ts";

export interface Wired {
  readonly store: Store;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly pools: Pools;
  readonly standings: Standings;
  readonly changes: Changes;
}
/** Everything that measures, divides and decides, put together on a store as the service does. */
export function wired(store: Store, source: Pick<Xolotl, "accounts" | "intervals">, now: () => Seconds, going: () => Going = () => ({ held: [], claims: [] })): Wired {
  const budgets = new Budgets(store);
  const labels = new Labels(store, () => budgets.now().covers, now);
  const purposes = purposesOf(store, labels);
  const before = workedBefore(store);
  const counting = new Counting(store, { budgets, purposes, held: () => labels.withLabels(going().held), workedBefore: before });
  const pools = new Pools(store, source, [], purposes, counting, now);
  const standings: Standings = new Standings({ pools, budgets, labels, store, workedBefore: before, whoseOf: () => whose(store), going, corrections: [], clock: now });
  const changes = new Changes(store, { isSound: () => isSound(budgets.now()), follow: (change, action) => labels.follow(change, COVERING.includes(action)), nextReset: () => nextReset(standings.now), lastWeekEnd: () => pools.lastWeekEnd(), isChangedSince: (change) => labels.history().isChangedSince(change) }, now);
  return { store, budgets, labels, pools, standings, changes };
}
