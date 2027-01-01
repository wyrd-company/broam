import assert from "node:assert/strict";

import { NOTHING_NOTED, type Noted } from "../src/budgets/counting.ts";
import { UNDIVIDED, withBudget, withShare, type Divided, type Division, type OutOfBounds } from "../src/budgets/division.ts";
import { totalOf } from "../src/budgets/lending.ts";
import type { Borrower } from "../src/decisions/borrowers.ts";
import type { Asked, NarrowedHolder, Stands } from "../src/decisions/decisions.ts";
import { standingOf, type Going, type Known, type Standing, type StoredNarrowed } from "../src/decisions/standing.ts";
import { History } from "../src/labels/labels.ts";
import type { Charge, MeasuredPeriod } from "../src/pools/measure.ts";
import type { Pool } from "../src/pools/pools.ts";
import { DAY, INTERVAL, poolId, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import type { StoredOverride } from "../src/store/store.ts";
import { MONDAY } from "./told.ts";

export const limit = (provider: Limit["provider"], window: string, length: Seconds | null = WEEK): Limit => ({ provider, account: `${provider}-1`, window, length });
export const CLAUDE = limit("claude", "7d");

export const done = (outcome: Divided | OutOfBounds): Division => ("code" in outcome ? assert.fail(JSON.stringify(outcome)) : outcome.division);
export const divided = (shares: Record<string, number>, caps: Record<string, number> = {}, keeps: readonly string[] = []): Division => {
  const budgets = Object.entries(shares).reduce((division, [id, share]) => done(withBudget(division, id, id.split("/").at(-1)!.replace(/^./u, (first) => first.toUpperCase()), share)), UNDIVIDED);
  return { ...Object.entries(caps).reduce((division, [type, share]) => done(withShare(division, { kind: "type-cap", "work-type": type }, null, share)), budgets), keeps: new Set(keeps) };
};

export interface Used {
  /** Percent that each owner used, `none` without one, or an owner with a work type after a colon. */
  readonly by?: Record<string, number>;
  /** What the pool used in all. Without it, what the owners did. */
  readonly used?: number | null;
  readonly resetsIn?: Seconds;
  readonly hasBegun?: boolean;
  /** What an allowance paid of what each owner used. */
  readonly paid?: Record<string, number>;
  readonly lent?: Partial<Noted>;
}
/** A pool in the middle of its period in which each owner has a session of its own. */
export function poolOf(one: Limit, { by = {}, used, resetsIn = 3 * DAY, hasBegun = true, paid = {}, lent = {} }: Used): Pool {
  const charges = Object.entries(by).map(([session, percent]): Charge => ({ interval: MONDAY - INTERVAL, workspace: "box", client: "box", session, model: null, work: percent, percent, ...(paid[session] === undefined ? {} : { paid: paid[session] }) }));
  const sum = charges.reduce((total, { percent }) => total + percent, 0);
  const whole = used === undefined ? sum : used;
  const length = one.length ?? WEEK;
  const present: MeasuredPeriod = { start: MONDAY + resetsIn - length, end: null, resetsAt: MONDAY + resetsIn, from: MONDAY + resetsIn - length, to: MONDAY, divided: whole ?? 0, before: 0, outside: Math.max(0, (whole ?? 0) - sum), charges, workPerPercent: 1 };
  const drawn = lent.drawn ?? totalOf(lent.back ?? new Map()) + totalOf(lent.overrideUsed ?? new Map());
  const paidRows = lent.paid ?? [...(lent.overrideUsed ?? new Map())].map(([allowance, percent]) => ({ interval: MONDAY - INTERVAL, client: null, session: null, model: null, budget: "", kind: "override" as const, allowance, percent }));
  return { id: poolId(one), limit: one, latest: null, previous: null, endedAt: null, prevEnd: 0, firstReadAt: null, charges, before: () => [], noted: { ...NOTHING_NOTED, ...lent, drawn, paid: paidRows }, state: { status: hasBegun ? "begun" : "not-begun", used: whole, estimated: false, readAt: MONDAY, notDivided: 0, present: hasBegun ? present : null } };
}

export interface Around extends Partial<Going>, Partial<Pick<Known, "promotions" | "announcements" | "estimates">> {
  readonly limitedSince?: Seconds | null;
  /** Whose turn it is to borrow. */
  readonly borrowers?: Readonly<Record<string, Borrower>>;
  /** Previously narrowed gates by pool, for testing hysteresis. */
  readonly narrowed?: Readonly<Record<string, StoredNarrowed>>;
  readonly narrowedHolders?: readonly NarrowedHolder[];
  readonly expected?: ReadonlyMap<string, number>;
  readonly overrides?: readonly StoredOverride[];
}
/** Where everything stands when each session is a thread that says what it is for. */
export const standing = (division: Division, pools: readonly Pool[], { limitedSince = 0, held = [], claims = [], releases = [], borrowers = {}, narrowed = {}, narrowedHolders, expected = new Map(), overrides = [], announcements = new Map(), promotions = [], estimates = [] }: Around = {}): Standing & Pick<Stands, "narrowedHolders"> => {
  const threads = [...new Set([...pools.flatMap(({ state }) => state?.present?.charges ?? []).map(({ session }) => session!), ...held.map(({ thread }) => thread)])];
  const built = standingOf({
    measured: { at: MONDAY, through: MONDAY, pools, models: [], accountsLeftOut: [], unread: [] },
    limitedSince,
    division,
    history: new History(threads.flatMap((thread) => {
      const [owner, type] = thread.split("#")[0]!.split(":");
      const said = { kind: "said", workspace: "box", thread, at: 0 } as const;
      return [...(owner === "none" ? [] : [{ ...said, part: "owner", value: owner! } as const]), ...(type === undefined ? [] : [{ ...said, part: "work-type", value: type } as const])];
    })),
    whoseOf: ({ session }) => ({ workspace: "box", thread: session }),
    going: { held, claims, releases },
    expected: () => expected,
    borrowers: new Map(Object.entries(borrowers)),
    narrowed: new Map(Object.entries(narrowed)),
    overrides,
    announcements,
    promotions,
    estimates,
    corrections: [],
  });
  return narrowedHolders === undefined ? built : { ...built, narrowedHolders };
};
export const asked = (owner: string | null, rest: Partial<Asked> = {}): Asked => ({ owner, "work-type": null, provider: "claude", model: "claude-opus-5-6", isHeld: true, ...rest });
/** A time so many seconds after the moment that everything here is about. */
export const at = (seconds: Seconds): string => new Date((MONDAY + seconds) * 1000).toISOString().replace(".000Z", "Z");
