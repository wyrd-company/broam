import type { Release } from "../src/allowances/releases.ts";
import { Combining, type Measurable, type Waiting } from "../src/budgets/combining.ts";
import type { Combined } from "../src/decisions/combined.ts";
import { Stand } from "../src/decisions/combined.ts";
import { attributions } from "../src/labels/attribution.ts";
import { INTERVAL, poolId, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import type { NewOverride } from "../src/store/store.ts";
import type { Claim, StoredRunSpan } from "../src/turns/types.ts";
import { Budgeting } from "./budgeting.ts";
import { limit } from "./standing.ts";
import { MONDAY } from "./told.ts";

export const [CLAUDE, CODEX] = [limit("claude", "7d"), limit("codex", "7d")];

interface Week {
  readonly limit: Limit;
  /** US dollars behind one percent, or `null` while nothing says it. */
  rate: number | null;
  readonly readings: { at: Seconds; used: number; resetsAt: Seconds }[];
  readonly ended: { end: Seconds; resetsAt: Seconds }[];
}

/** Combined capacity over a store of 0.3, with provider weeks of which a test says what they take and how far they are. Each thread has a conversation of its own name. */
export class CombinedWorld {
  readonly budgeting = new Budgeting();
  readonly store = this.budgeting.store;
  /** The end of what is measured, and the present. */
  now: Seconds = MONDAY;
  limitedSince: Seconds | null = 0;
  readonly releases: Release[] = [];
  readonly runs: StoredRunSpan[] = [];
  readonly weeks: Week[];
  readonly #combining: Combining;

  /** Each week takes $1,000 in all, and resets so many seconds after Monday. */
  constructor(weeks: Readonly<Record<string, { readonly limit: Limit; readonly rate?: number | null; readonly resetsIn?: Seconds }>> = { claude: { limit: CLAUDE } }) {
    this.weeks = Object.values(weeks).map(({ limit: one, rate = 10, resetsIn = 5 * 86_400 }) => ({ limit: one, rate, readings: [{ at: MONDAY - 60, used: 0, resetsAt: MONDAY + resetsIn }], ended: [] }));
    for (const { limit: one } of this.weeks) if (this.store.accountOf(one.provider) === null) this.store.beginAccount(one.provider, one.account, 0);
    this.#combining = this.fresh();
    this.count();
  }

  fresh(): Combining {
    return new Combining({ store: this.store, corrections: [], runSpans: () => this.runs, releases: () => this.releases, limitedSince: () => this.limitedSince });
  }
  week = (one: Limit = CLAUDE): Week => this.weeks.find((week) => week.limit === one)!;
  /** Has the provider say how much of a week is used. */
  read(used: number, { at = this.now, of = CLAUDE, resetsAt }: { readonly at?: Seconds; readonly of?: Limit; readonly resetsAt?: Seconds } = {}): void {
    const { readings } = this.week(of);
    readings.push({ at, used, resetsAt: resetsAt ?? readings.at(-1)!.resetsAt });
  }

  /** Has threads use some US dollars in the next interval, and counts it. */
  use(by: Readonly<Record<string, number>>, rest: Parameters<Budgeting["use"]>[2] = {}): void {
    this.budgeting.use(this.now, by, { account: rest.provider === "codex" ? CODEX.account : CLAUDE.account, client: "agents/box", ...rest });
    this.now += INTERVAL;
    this.count();
  }
  /** Lets time pass in which nobody works. */
  pass(seconds: Seconds): void {
    for (const until = this.now + seconds; this.now < until; this.now += INTERVAL) this.store.recordInterval({ start: this.now, usage: [] });
    this.count();
  }
  measurable = (): Measurable[] => this.weeks.map(({ limit: one, rate, readings, ended }) => ({ limit: one, learned: rate === null ? null : { since: 0, stretches: [rate], low: [] }, readings, ended, used: null, charges: [] }));
  count(combining = this.#combining): void {
    combining.count(this.measurable(), this.now, this.now);
  }

  grant(thread: string, usd: number | null, rest: Partial<NewOverride> = {}): string {
    return this.store.addOverride({ changeId: `press-${thread}-${this.now}-${usd}`, workspace: "box", thread, provider: "claude", model: "opus", amount: usd === null ? "no-limit" : 1, at: this.now, by: { issuer: "i", subject: "1", name: "Ana" }, pools: [], usd, expiresAt: this.now + WEEK, confirmsReservations: false, ...rest }).id;
  }
  /** What was paid in all, by what paid it and the thread. */
  get paid(): string[] {
    const sums = new Map<string, number>();
    for (const { kind, allowance, session, usd } of this.store.books.payments(0)) {
      const key = `${kind}${kind === "windfall" ? ` ${allowance}` : ""}: ${session}`;
      sums.set(key, (sums.get(key) ?? 0) + usd);
    }
    return [...sums].map(([key, usd]) => `${key} $${Math.round(usd * 100) / 100}`);
  }

  combined({ claims = [], waiting = [], borrower = null, combining = this.#combining }: { readonly claims?: readonly Claim[]; readonly waiting?: readonly Waiting[]; readonly borrower?: string | null; readonly combining?: Combining } = {}): Combined {
    return combining.now({ now: this.now, waiting, claims, borrower: borrower === null ? null : { budget: borrower, since: 0, usedAt: null, passed: [] }, by: attributions(this.store) });
  }
  stand = (...given: Parameters<CombinedWorld["combined"]>): Stand => new Stand(this.combined(...given), given[0]?.claims ?? []);
  /** What a budget has used of its share, in US dollars. */
  spent = (id: string): number => Math.round(this.combined().budgets.get(id)!.spent * 100) / 100;
  windfall(of: Limit = CLAUDE): number {
    const { expiring, refill } = this.combined().windfalls.get(poolId(of))!;
    return Math.round((expiring + refill) * 100) / 100;
  }
}
