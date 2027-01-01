import { Budgets, COVERING, unsound } from "../src/budgets/budgets.ts";
import { Counting } from "../src/budgets/counting.ts";
import { Changes } from "../src/changes/changes.ts";
import { nextReset, Standings, type Going } from "../src/decisions/standing.ts";
import { Labels } from "../src/labels/labels.ts";
import { Pools } from "../src/pools/pools.ts";
import type { Seconds } from "../src/pools/types.ts";
import type { Xolotl } from "../src/sources/xolotl.ts";
import type { Store } from "../src/store/store.ts";
import { purposesOf, settleRemovals } from "../src/workspaces/whose.ts";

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
  const counting = new Counting(store, { budgets, held: () => labels.withLabels(going().held), releases: () => going().releases ?? [] });
  const pools = new Pools(store, source, [], purposes, counting, now, (until, onlyFrom) => settleRemovals(store, labels, until, onlyFrom));
  const standings: Standings = new Standings({ pools, budgets, labels, store, purposes, going, corrections: [], clock: now });
  const changes = new Changes(store, {
    problem: () => unsound(budgets.now(), (workspace) => store.isJoined(workspace)),
    follow: (change, action) => {
      labels.follow(change, COVERING.includes(action));
      if (action === "workspace.remove") pools.settleRemovals();
    },
    nextReset: () => nextReset(standings.now),
    lastWeekEnd: () => pools.lastWeekEnd(),
    isChangedSince: (change) => labels.history().isChangedSince(change),
  }, now);
  return { store, budgets, labels, pools, standings, changes };
}
