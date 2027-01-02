import assert from "node:assert/strict";

import { NOTHING_NOTED, type Noted } from "../src/budgets/counting.ts";
import type { ActiveOverride } from "../src/allowances/overrides.ts";
import { byBudget, openReleases } from "../src/allowances/releases.ts";
import { budgetFor, inOrder, reserveOn, sliceOn, UNASSIGNED, UNDIVIDED, withBudget, type Divided, type Division, type OutOfBounds } from "../src/budgets/division.ts";
import { totalOf } from "../src/budgets/lending.ts";
import { NOT_COMBINED, type BudgetNow, type Combined } from "../src/decisions/combined.ts";
import type { Asked, NarrowedHolder, Stands } from "../src/decisions/decisions.ts";
import { standingOf, type Going, type Known, type Standing } from "../src/decisions/standing.ts";
import { History } from "../src/labels/labels.ts";
import { independent } from "../src/pools/capacity.ts";
import type { Charge, MeasuredPeriod } from "../src/pools/measure.ts";
import type { Pool } from "../src/pools/pools.ts";
import { DAY, INTERVAL, poolId, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import { UNASSIGNED_BUDGET } from "../src/store/budget-tables.ts";
import type { Claim } from "../src/turns/types.ts";
import { MONDAY } from "./told.ts";

export const limit = (provider: Limit["provider"], window: string, length: Seconds | null = WEEK): Limit => ({ provider, account: `${provider}-1`, window, length });
export const CLAUDE = limit("claude", "7d");

export const done = (outcome: Divided | OutOfBounds): Division => ("code" in outcome ? assert.fail(JSON.stringify(outcome)) : outcome.division);
export const divided = (shares: Record<string, number>, caps: Record<string, number> = {}, keeps: readonly string[] = []): Division => {
  const budgets = Object.entries(shares).reduce((division, [id, share]) => done(withBudget(division, id, id.split("/").at(-1)!.replace(/^./u, (first) => first.toUpperCase()), share)), UNDIVIDED);
  return { ...budgets, caps: new Map(Object.entries(caps).map(([type, share]) => [type, { share, only: new Map() }])), keeps: new Set(keeps) };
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
  return { id: poolId(one), limit: one, latest: null, previous: null, endedAt: null, prevEnd: 0, firstReadAt: null, learned: { since: 0, stretches: [1], low: [] }, charges, before: () => [], noted: { ...NOTHING_NOTED, ...lent, drawn, paid: paidRows }, state: { status: hasBegun ? "begun" : "not-begun", used: whole, estimated: false, readAt: MONDAY, notDivided: 0, present: hasBegun ? present : null } };
}

export interface Around extends Partial<Going>, Partial<Pick<Known, "promotions" | "announcements" | "estimates">>, Partial<Pick<Standing, "reservations" | "short">> {
  readonly limitedSince?: Seconds | null;
  /** The budget whose turn it is to borrow. */
  readonly borrower?: string;
  readonly narrowedHolders?: readonly NarrowedHolder[];
  /** What a run is expected to use, in US dollars. */
  readonly expected?: ReadonlyMap<string, number>;
  readonly overrides?: readonly ActiveOverride[];
  /** What is known of combined capacity in the place of what follows from the pools. */
  readonly combined?: Partial<Combined>;
  /** What is known of single budgets in the place of what follows from the pools. */
  readonly budgets?: Readonly<Record<string, Partial<BudgetNow>>>;
}
/** The ID of a budget that a test names by its path. Here that is the path itself. */
export const idOf = (path: string): string => (path === UNASSIGNED ? UNASSIGNED_BUDGET : path);
/** Where everything stands when each session is a thread that says what it is for, and one percent of each week takes one dollar. */
export const standing = (division: Division, pools: readonly Pool[], { limitedSince = 0, held = [], claims = [], releases = [], borrower, narrowedHolders, expected = new Map(), overrides = [], announcements = new Map(), promotions = [], estimates = [], reservations = [], short = new Map(), combined: known = {}, budgets: some = {} }: Around = {}): Standing & Pick<Stands, "narrowedHolders"> => {
  const labelOf = (session: string): { readonly owner: string | null; readonly type: string | null } => {
    const [owner, type] = session.split("#")[0]!.split(":");
    return { owner: owner === "none" ? null : owner!, type: type ?? null };
  };
  const threads = [...new Set([...pools.flatMap(({ state }) => state?.present?.charges ?? []).map(({ session }) => session!), ...held.map(({ thread }) => thread)])];
  const history = new History(threads.flatMap((thread) => {
    const { owner, type } = labelOf(thread);
    const said = { kind: "said", workspace: "box", thread, at: 0 } as const;
    return [...(owner === null ? [] : [{ ...said, part: "owner", value: owner } as const]), ...(type === null ? [] : [{ ...said, part: "work-type", value: type } as const])];
  }));
  const weekly = independent(pools.map((pool) => pool.limit));
  const capacity = weekly.length === 0 ? null : 100 * weekly.length;
  const spent = new Map<string, number>();
  for (const { limit: one, state } of pools) {
    if (!weekly.includes(one)) continue;
    for (const { session, percent, paid = 0 } of state?.present?.charges ?? []) {
      const { owner, type } = labelOf(session!);
      const id = idOf(budgetFor(division, { owner, "work-type": type }));
      spent.set(id, (spent.get(id) ?? 0) + percent - paid);
    }
  }
  const combined: Combined = {
    ...NOT_COMBINED,
    capacity,
    rates: new Map(pools.map(({ id }) => [id, 1])),
    reserve: reserveOn(division, null),
    budgets: new Map(inOrder(division).map((path) => {
      const [id, used] = [idOf(path), spent.get(idOf(path)) ?? 0];
      return [id, { id, name: path === UNASSIGNED ? "Unassigned" : division.budgets.get(path)!.name, kind: path === UNASSIGNED ? "system" : path.includes("/") ? "epic" : "ongoing", share: sliceOn(division, path, null), lends: !division.keeps.has(path), borrows: !division.neverBorrows.has(path), spent: used, real: used, waiting: 0, heldBack: 0, lent: 0, returned: 0, opensAt: null, ...some[path] }] as const;
    })),
    used: [...spent.values()].reduce((sum, usd) => sum + usd, 0),
    borrower: borrower === undefined ? null : { budget: borrower, since: 0, usedAt: null, passed: [] },
    expected,
    paths: new Map(inOrder(division).map((path) => [path, idOf(path)])),
    ...known,
  };
  const weeks = new Map(pools.flatMap(({ id, state }) => (state?.present == null ? [] : [[id, state.present.start] as const])));
  const built = standingOf({
    measured: { at: MONDAY, through: MONDAY, pools, models: [], accountsLeftOut: [], unread: [] },
    limitedSince, division, history,
    whoseOf: ({ session }) => ({ workspace: "box", thread: session }),
    held: held.map((one) => ({ ...one, label: one.label ?? history.present(one) })),
    expected: () => expected,
    announcements, promotions, estimates,
    corrections: [],
    decided: {
      combined, claims, overrides, reservations, short, overridePaid: new Map(), released: new Map(),
      releases: openReleases(byBudget(releases, combined.paths), new Map(), MONDAY, { weeks, isActive: (id) => combined.budgets.has(id) }),
    },
  });
  return narrowedHolders === undefined ? built : { ...built, narrowedHolders };
};
export const asked = (budget: string | null, rest: Partial<Asked> = {}): Asked => ({ budget: budget === null ? UNASSIGNED_BUDGET : idOf(budget), "work-type": null, provider: "claude", model: "claude-opus-5-6", isHeld: true, ...rest });
/** What a run of a budget has set aside, in US dollars. */
export const claim = (budget: string, usd: number | null, rest: Partial<Claim> = {}): Claim & { readonly isRunning: boolean } => ({ workspace: "box", thread: `${budget}-thread`, run: "1", after: null, at: MONDAY, endedAt: null, budget: idOf(budget), usd, isRunning: true, ...rest });
/** An override that a person granted a thread an hour ago. */
export const override = (thread: string, left = 5, rest: Partial<ActiveOverride> = {}): ActiveOverride => ({ number: 1, id: "override-1", changeId: "press-1", workspace: "box", thread, amount: 5, at: MONDAY - 3600, granted: 5, left, until: MONDAY + WEEK, ...rest });
/** A time so many seconds after the moment that everything here is about. */
export const at = (seconds: Seconds): string => new Date((MONDAY + seconds) * 1000).toISOString().replace(".000Z", "Z");
