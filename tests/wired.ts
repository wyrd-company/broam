import { Budgets, COVERING, isSound } from "../src/budgets/budgets.ts";
import { Changes } from "../src/changes/changes.ts";
import { nextReset, Standings } from "../src/decisions/standing.ts";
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
export function wired(store: Store, source: Pick<Xolotl, "accounts" | "intervals">, now: () => Seconds): Wired {
  const budgets = new Budgets(store);
  const labels = new Labels(store, () => budgets.now().covers, now);
  const pools = new Pools(store, source, [], purposesOf(store, labels), now);
  const standings = new Standings({ pools, budgets, labels, whoseOf: () => whose(store), clock: now });
  const changes = new Changes(store, { isSound: () => isSound(budgets.now()), follow: (change, action) => labels.follow(change, COVERING.includes(action)), nextReset: () => nextReset(standings.now), lastWeekEnd: () => pools.lastWeekEnd(), isChangedSince: (change) => labels.history().isChangedSince(change) }, now);
  return { store, budgets, labels, pools, standings, changes };
}
