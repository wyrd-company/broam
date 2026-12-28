import type { PoolId } from "../interface/http-api.generated.ts";
import { XolotlError, type AccountReadings, type Xolotl } from "../sources/xolotl.ts";
import type { PastPeriod, Store } from "../store/store.ts";
import type { Corrections } from "./limits.ts";
import { measure, type Charge, type PoolState } from "./measure.ts";
import { periodsOf } from "./periods.ts";
import { intervalAt, intervalFrom, poolId, WEEK, type Limit, type Reading, type Seconds } from "./types.ts";

/** How long intervals and readings are kept. After that, only what each thread was charged is. */
const KEPT = 5 * WEEK;
/** For how long a pool's state is as good as new when nothing was recorded since. */
const FRESH = 5;

/** The order in which a page shows the providers. */
const ORDER = ["claude", "codex", "antigravity"];

export interface Pool {
  readonly id: PoolId;
  readonly limit: Limit;
  /** `null` for a limit without a length, which has no periods. Its latest reading is all there is. */
  readonly state: PoolState | null;
  readonly latest: Reading | null;
}

/** Whose a charge is: a thread's, or a client key's outside any thread. */
export type WhoseOf = (charge: Charge) => { readonly workspace: string | null; readonly thread: string | null };

/** The pools, from what Xolotl and T3 Code report. */
export class Pools {
  readonly #store: Store;
  readonly #xolotl: Xolotl;
  readonly #corrections: Corrections;
  readonly #now: () => Seconds;
  #latest: { readonly revision: number; readonly at: Seconds; readonly pools: readonly Pool[] } | undefined;

  constructor(store: Store, xolotl: Xolotl, corrections: Corrections, now: () => Seconds) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#corrections = corrections;
    this.#now = now;
  }

  /** Asks Xolotl for everything since the last time. After a stop, that is all that Broam missed. */
  async read(): Promise<readonly AccountReadings[]> {
    try {
      const accounts = await this.#xolotl.accounts();
      for (const { provider, readings, heldResets } of accounts) {
        this.#store.recordReadings(readings, false);
        this.#store.setHeldResets(provider, heldResets ?? []);
      }
      await this.#readIntervals();
      this.#store.setState("xolotl-silent-since", null);
      return accounts;
    } catch (error) {
      if (error instanceof XolotlError && this.#store.state("xolotl-silent-since") === null) this.#store.setState("xolotl-silent-since", this.#now());
      throw error;
    }
  }

  async #readIntervals(): Promise<void> {
    const now = this.#now();
    // The earliest beginning of a present period. An interval that a period began in belongs to the one before it.
    const starts = this.#store.limits().flatMap((limit) => {
      const present = limit.length === null ? undefined : periodsOf(this.#store.readingsOf(limit), limit.length, now).periods.at(-1);
      return present === undefined || present.end !== null ? [] : [intervalFrom(present.start)];
    });
    const since = Math.min(intervalAt(now), ...starts);
    const from = this.#store.state("intervals-from");
    if (from === null) {
      this.#store.transaction(() => {
        this.#store.setState("intervals-from", since);
        this.#store.setState("intervals-to", since);
      });
    } else if (since < from) {
      // A pool's beginning became known after the first start.
      await this.#readPages(since, from);
      this.#store.setState("intervals-from", since);
    }
    await this.#readPages(this.#store.state("intervals-to")!, Infinity, (next) => this.#store.setState("intervals-to", next));
  }

  /** Keeps the closed intervals from a time until another, page by page, until Xolotl has no more. */
  async #readPages(from: Seconds, until: Seconds, read: (next: Seconds) => void = () => undefined): Promise<void> {
    for (let since = from; since < until; ) {
      const { next, intervals } = await this.#xolotl.intervals(since);
      if (next === since) return;
      this.#store.transaction(() => {
        for (const { interval, readings } of intervals) this.#store.recordInterval(interval, readings);
        read(next);
      });
      since = next;
    }
  }

  /** Every pool as it stands now. */
  all(): readonly Pool[] {
    const at = this.#now();
    const { revision } = this.#store;
    if (this.#latest?.revision === revision && Math.abs(at - this.#latest.at) < FRESH) return this.#latest.pools;
    const limits = this.#store.limits().toSorted((one, other) => ORDER.indexOf(one.provider) - ORDER.indexOf(other.provider));
    const intervals = this.#store.intervals();
    const pools = limits.map((limit): Pool => {
      const { length } = limit;
      const readings = this.#store.readingsOf(limit);
      const state = length === null ? null : measure({ ...limit, length }, limits, this.#corrections, { readings, intervals }, at);
      return { id: poolId(limit), limit, state, latest: readings.at(-1) ?? null };
    });
    this.#latest = { revision, at, pools };
    return pools;
  }

  /** Keeps only what each thread was charged in the periods that ended five weeks ago, and deletes their intervals. */
  archive(whoseOf: WhoseOf): void {
    const until = this.#now() - KEPT;
    let oldest = until;
    this.#store.transaction(() => {
      for (const { limit, state } of this.all()) {
        for (const period of state?.past ?? []) {
          if (period.end! > until) {
            oldest = Math.min(oldest, period.start);
            break;
          }
          this.#store.archive({ ...limit, start: period.start, end: period.end!, used: period.divided, before: period.before, outside: period.outside, charges: summed(period.charges, whoseOf) });
        }
        if (state?.present) oldest = Math.min(oldest, state.present.start);
      }
      if ((this.#store.intervals()[0]?.start ?? Infinity) < oldest) this.#store.deleteIntervals(oldest);
    });
  }
}

/** The charges of each thread, and of each client key outside any. */
function summed(charges: readonly Charge[], whoseOf: WhoseOf): PastPeriod["charges"] {
  const sums = new Map<string, { client: string | null; workspace: string | null; thread: string | null; percent: number; work: number }>();
  for (const charge of charges) {
    const { workspace, thread } = whoseOf(charge);
    const client = thread === null ? charge.client : null;
    const sum = sums.getOrInsertComputed(JSON.stringify([client, workspace, thread]), () => ({ client, workspace, thread, percent: 0, work: 0 }));
    sum.percent += charge.percent;
    sum.work += charge.work;
  }
  return [...sums.values()];
}
