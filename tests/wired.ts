import { Budgets, COVERING, unsound } from "../src/budgets/budgets.ts";
import { Combining } from "../src/budgets/combining.ts";
import { Counting } from "../src/budgets/counting.ts";
import { estimatesBy } from "../src/budgets/estimates.ts";
import { followDivision } from "../src/budgets/from-owners.ts";
import { Reporting } from "../src/budgets/reporting.ts";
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
  readonly combining: Combining;
  readonly standings: Standings;
  readonly changes: Changes;
}
/** Everything that measures, divides and decides, put together on a store as the service does. */
export function wired(store: Store, source: Pick<Xolotl, "accounts" | "intervals">, now: () => Seconds, going: () => Going = () => ({ held: [], claims: [] })): Wired {
  const budgets = new Budgets(store);
  const labels = new Labels(store, () => budgets.now().covers, now);
  const purposes = purposesOf(store, labels);
  const combining = new Combining({ store, corrections: [], runSpans: () => going().runSpans ?? [], releases: () => going().releases ?? [], limitedSince: () => budgets.limitedSince() });
  const counting = new Counting(store, { budgets, lent: (from, to) => new Map([...combining.capacities.lent(from, to)].map(([id, usd]) => [store.books.pathOf(id), usd])) });
  const pools = new Pools(store, source, [], purposes, counting, combining, now, (until, onlyFrom) => settleRemovals(store, labels, until, onlyFrom), (at) => new Reporting(store, combining.capacities).pruning(at));
  const standings: Standings = new Standings({ pools, budgets, labels, combining, store, purposes, going, corrections: [], clock: now });
  const changes = new Changes(store, {
    problem: () => unsound(budgets.now(), (workspace) => store.isJoined(workspace)),
    follow: (change, action) => {
      labels.follow(change, COVERING.includes(action));
      if (action === "workspace.remove") pools.settleRemovals();
    },
    mirror: () => {
      const { division, covers } = budgets.now();
      followDivision(store, division, covers, estimatesBy(store.estimates()), now());
    },
    nextReset: () => nextReset(standings.now),
    lastWeekEnd: () => pools.lastWeekEnd(),
    isChangedSince: (change) => labels.history().isChangedSince(change),
  }, now);
  return { store, budgets, labels, pools, combining, standings, changes };
}
