import assert from "node:assert/strict";

import { NOTHING_NOTED } from "../src/budgets/counting.ts";
import type { PastWeek } from "../src/budgets/waiting.ts";
import type { MeasuredPeriod, PoolState } from "../src/pools/measure.ts";
import { Pools, type Measured, type Pool } from "../src/pools/pools.ts";
import { INTERVAL, type Limit, type Seconds } from "../src/pools/types.ts";
import { Xolotl, type AccountNow, type AccountReadings } from "../src/sources/xolotl.ts";
import { Store } from "../src/store/store.ts";
import { XolotlStandIn } from "./stand-ins/xolotl.ts";
import type { Told } from "./told.ts";

/** What work is for that nothing says anything of. */
export const NOTHING = { owner: null, "work-type": null, operator: null };

/** Where nobody has set a budget. */
export const NOBODY_LENDS = { counter: () => null, noted: () => NOTHING_NOTED };

export interface Running {
  readonly pools: Pools;
  readonly store: Store;
  readonly look: () => Promise<void>;
}
export function running(xolotl: XolotlStandIn | Pick<Xolotl, "accounts" | "intervals">, now: () => Seconds, store = new Store(null)): Running {
  const source = xolotl instanceof XolotlStandIn ? new Xolotl(xolotl.url, async () => xolotl.key) : xolotl;
  const pools = new Pools(store, source, [], () => () => ({ whoseOf: ({ workspace }) => ({ workspace, thread: null }), apart: () => "", purposeOf: () => NOTHING, ancestorsOf: (_ws, thread) => [thread] }), NOBODY_LENDS, now);
  return { store, pools, look: async () => (await pools.read(), pools.pass()) };
}
export const stateOf = ({ pools }: Running, id = "claude/7d"): PoolState => pools.latest.pools.find((pool) => pool.id === id)?.state ?? assert.fail(`${id} is not there`);
/** Everything that the last pass worked out, with the weeks before, which are read only when something asks. */
export const workedOut = ({ pools: { latest } }: Pick<Running, "pools">): Omit<Measured, "pools"> & { readonly pools: readonly (Omit<Pool, "before"> & { readonly before: readonly PastWeek[] })[] } => ({ ...latest, pools: latest.pools.map((pool) => ({ ...pool, before: pool.before() })) });
export const charged = ({ charges }: MeasuredPeriod): number => charges.reduce((sum, { percent }) => sum + percent, 0);
export const total = (period: MeasuredPeriod): number => period.before + (period.outside ?? 0) + charged(period);
export const close = (actual: number, expected: number, within = 0.001): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not within ${within} of ${expected}`);

/** The latest of some readings that was taken by a time. */
function latestBy(readings: Told["readings"], at: Seconds): Told["readings"][number] | undefined {
  let from = 0;
  for (let to = readings.length; from < to; ) {
    const middle = (from + to) >>> 1;
    if (readings[middle]!.at <= at) from = middle + 1;
    else to = middle;
  }
  return readings[from - 1];
}

/** Gives what was told as Xolotl would, without a network. The first story of each account has what went through it. `held` is what the list of held resets has at a time. */
export function asXolotl(stories: ReadonlyMap<Limit, Told>, now: () => Seconds, isThere: (account: string, at: Seconds) => boolean = () => true, held: (at: Seconds) => AccountNow["heldResets"] = () => null): Pick<Xolotl, "accounts" | "intervals"> {
  const accounts = (at: Seconds, isNow = false): AccountReadings[] =>
    [...Map.groupBy(stories, ([{ account }]) => account)].filter(([account]) => isThere(account, at)).map(([account, own]) => ({
      provider: own[0]![0].provider,
      account,
      readings: own.flatMap(([limit, { readings, between }]) => {
        const last = latestBy(readings, at);
        const since = isNow ? latestBy(between, at) : undefined;
        const latest = since !== undefined && since.at > (last?.at ?? 0) ? since : last;
        return latest === undefined ? [] : [{ ...limit, ...latest }];
      }),
    }));
  const [first, ...others] = [...Map.groupBy(stories, ([{ account }]) => account).values()].map((own) => own[0]![1].intervals);
  return {
    accounts: async () => accounts(now(), true).map((one) => ({ ...one, heldResets: held(now()) })),
    intervals: async (since) => {
      const from = Math.max(0, (since - first![0]!.start) / INTERVAL);
      const closed = first!.slice(from, from + 288).filter(({ start }) => start + INTERVAL <= now());
      return {
        next: closed.length === 0 ? since : closed.at(-1)!.start + INTERVAL,
        intervals: closed.map(({ start, usage }, index) => ({ interval: { start, usage: [...usage, ...others.flatMap((other) => other[from + index]!.usage)] }, accounts: accounts(start + INTERVAL) })),
      };
    },
  };
}
