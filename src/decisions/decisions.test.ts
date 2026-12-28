import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED, withBudget, withShare, UNDIVIDED, type Divided, type Division, type OutOfBounds } from "../budgets/division.ts";
import type { ShareTarget } from "../interface/http-api.generated.ts";
import { History } from "../labels/labels.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { Pool } from "../pools/pools.ts";
import { DAY, HOUR, poolId, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { decide, gateOf, type Asked } from "./decisions.ts";
import { pastResets, standingOf, type Standing } from "./standing.ts";

const limit = (provider: Limit["provider"], window: string, length: Seconds | null = WEEK): Limit => ({ provider, account: `${provider}-1`, window, length });
const CLAUDE = limit("claude", "7d");
const FABLE = limit("claude", "7d-fable");
const HOURS = limit("claude", "5h", 5 * HOUR);
const CODEX = limit("codex", "7d");
const OTHERS = limit("antigravity", "3p-weekly");

const done = (outcome: Divided | OutOfBounds): Division => ("code" in outcome ? assert.fail(JSON.stringify(outcome)) : outcome.division);
const divided = (shares: Record<string, number>, caps: Record<string, number> = {}): Division => {
  const budgets = Object.entries(shares).reduce((division, [id, share]) => done(withBudget(division, id, id.split("/").at(-1)!.replace(/^./u, (first) => first.toUpperCase()), share)), UNDIVIDED);
  return Object.entries(caps).reduce((division, [type, share]) => done(withShare(division, { kind: "type-cap", "work-type": type }, null, share)), budgets);
};

interface Used {
  /** Percent that each owner used, `none` without one, or an owner with a work type after a colon. */
  readonly by?: Record<string, number>;
  /** What the pool used in all. Without it, what the owners did. */
  readonly used?: number | null;
  readonly resetsIn?: Seconds;
  readonly hasBegun?: boolean;
}
/** A pool in the middle of its period in which each owner has a session of its own. */
function poolOf(one: Limit, { by = {}, used, resetsIn = 3 * DAY, hasBegun = true }: Used): Pool {
  const charges = Object.entries(by).map(([session, percent]): Charge => ({ interval: MONDAY, workspace: "box", client: "box", session, model: null, work: percent, percent }));
  const sum = charges.reduce((total, { percent }) => total + percent, 0);
  const whole = used === undefined ? sum : used;
  const length = one.length ?? WEEK;
  const present: MeasuredPeriod = { start: MONDAY + resetsIn - length, end: null, resetsAt: MONDAY + resetsIn, from: MONDAY + resetsIn - length, to: MONDAY, divided: whole ?? 0, before: 0, outside: Math.max(0, (whole ?? 0) - sum), charges, workPerPercent: 1 };
  return { id: poolId(one), limit: one, latest: null, previous: null, endedAt: null, firstReadAt: null, state: { status: hasBegun ? "begun" : "not-begun", used: whole, estimated: false, readAt: MONDAY, notDivided: 0, present: hasBegun ? present : null } };
}
const standing = (division: Division, pools: readonly Pool[], limitedSince: Seconds | null = 0): Standing =>
  standingOf({
    measured: { at: MONDAY, pools, models: [], accountsLeftOut: [] },
    limitedSince,
    division,
    // Each session is a thread that says what it is for.
    history: new History(pools.flatMap(({ state }) => state?.present?.charges ?? []).flatMap(({ session }) => {
      const [owner, type] = session!.split(":");
      const said = { kind: "said", workspace: "box", thread: session!, at: 0 } as const;
      return [...(owner === "none" ? [] : [{ ...said, part: "owner", value: owner! } as const]), ...(type === undefined ? [] : [{ ...said, part: "work-type", value: type } as const])];
    })),
    whoseOf: ({ session }) => ({ workspace: "box", thread: session }),
  });
const asked = (owner: string | null, rest: Partial<Asked> = {}): Asked => ({ owner, "work-type": null, provider: "claude", model: "claude-opus-5-6", isHeld: true, ...rest });
const says = (stands: Standing, work: Asked): unknown => decide(stands, work, []).reasons.map(({ kind, text }) => [kind, text]);
const at = (seconds: Seconds): string => new Date((MONDAY + seconds) * 1000).toISOString().replace(".000Z", "Z");

suite("what blocks a start or a turn", () => {
  const week = divided({ storefront: 50, "storefront/checkout": 40, billing: 15 }, { review: 20 });

  test("nothing blocks anything until a person has set a limit, nor in a workspace that is only measured", () => {
    const full = [poolOf(CLAUDE, { by: { "storefront/checkout": 100 } })];
    assert.deepEqual(says(standing(week, full, null), asked("storefront/checkout")), []);
    assert.deepEqual(says(standing(week, full), asked("storefront/checkout", { isHeld: false })), []);
    assert.equal(decide(standing(week, full), asked("storefront/checkout"), []).reasons.length, 3);
  });

  test("a budget blocks its own work once it has used its share, and nobody else's", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/checkout": 40, billing: 14.9 } })]);
    assert.deepEqual(says(stands, asked("storefront/checkout")), [["budget", "Checkout has used its 40% of Claude's week"]]);
    assert.deepEqual(says(stands, asked("billing")), []);
    assert.deepEqual(says(stands, asked("storefront")), []);
    assert.deepEqual(says(stands, asked(null)), []);
    assert.deepEqual(decide(stands, asked("storefront/checkout"), []).reopens, { at: at(3 * DAY), about: false });
  });

  test("an epic without a budget fills its product's slice, and the epics with one go on", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/search": 10, "storefront/checkout": 20 } })]);
    assert.deepEqual(says(stands, asked("storefront/search")), [["budget", "Storefront has used its 10% of Claude's week beside its epics"]]);
    assert.deepEqual(says(stands, asked("storefront")), [["budget", "Storefront has used its 10% of Claude's week beside its epics"]]);
    assert.deepEqual(says(stands, asked("storefront/checkout")), []);
  });

  test("work without an owner, and of an owner without a budget, meets Unassigned, also when that has nothing left", () => {
    const stands = standing(divided({ storefront: 90 }), [poolOf(CLAUDE, { by: { storefront: 1 } })]);
    for (const owner of [null, "docs", "docs/site", UNASSIGNED]) assert.deepEqual(says(stands, asked(owner)), [["budget", "Unassigned has no share of Claude's week"]]);
  });

  test("a type cap adds up every budget, and blocks only its own work type", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/checkout:review": 11, "billing:review": 4, "none:review": 5 } })]);
    assert.deepEqual(says(stands, asked("billing", { "work-type": "review" })), [["type-cap", "Review has used its 20% of Claude's week"]]);
    assert.deepEqual(says(stands, asked("billing", { "work-type": "building" })), []);
    assert.deepEqual(says(stands, asked("billing")), []);
  });

  test("the reserve is kept from everybody, and nothing passes the provider's own limit", () => {
    const outside = (used: number): Standing => standing(week, [poolOf(CLAUDE, { by: { billing: 1 }, used })]);
    assert.deepEqual(says(outside(89.9), asked("billing")), []);
    assert.deepEqual(says(outside(90), asked("billing")), [["reserve", "Claude is down to its reserve, 10%"]]);
    assert.deepEqual(says(outside(97), asked("billing")), [["reserve", "Claude is down to its reserve, 10%"]]);
    assert.deepEqual(says(outside(100), asked("billing")), [["provider-limit", "Claude's own limit is reached"], ["reserve", "Claude's reserve of 10% is used up"]]);
    const without = done(withShare(week, { kind: "reserve" }, null, 0));
    assert.deepEqual(says(standing(without, [poolOf(CLAUDE, { used: 99 })]), asked("billing")), []);
  });

  test("a short pool blocks from 95% on, so that turns in progress can end", () => {
    const short = (used: number): Standing => standing(week, [poolOf(HOURS, { used, resetsIn: HOUR }), poolOf(CLAUDE, { by: { billing: 1 } })]);
    assert.deepEqual(says(short(94), asked("billing")), []);
    assert.deepEqual(says(short(95), asked("billing")), [["short-pool", "Claude's 5-hour limit is nearly full, at 95%"]]);
    assert.deepEqual(says(short(100), asked("billing")), [["provider-limit", "Claude's own 5-hour limit is reached"], ["short-pool", "Claude's 5-hour limit is full"]]);
    assert.deepEqual(decide(short(95), asked("billing"), []).reopens, { at: at(HOUR), about: false });
  });

  test("every reason on every pool is listed, and the last of them to clear says when", () => {
    const stands = standing(week, [poolOf(HOURS, { used: 96, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 }, used: 91, resetsIn: DAY }), poolOf(FABLE, { by: { billing: 15 }, resetsIn: 5 * DAY }), poolOf(CODEX, { by: { billing: 15 }, resetsIn: 6 * DAY })]);
    const { reasons, reopens } = decide(stands, asked("billing", { "work-type": "review", model: "claude-fable-5-2" }), []);
    assert.deepEqual(reasons.map(({ kind, pool }) => [kind, pool]), [["short-pool", "claude/5h"], ["reserve", "claude/7d"], ["budget", "claude/7d"], ["type-cap", "claude/7d"], ["budget", "claude/7d-fable"]]);
    assert.deepEqual(reopens, { at: at(5 * DAY), about: false });
    // Another model draws on fewer pools, and another provider on its own.
    assert.deepEqual(decide(stands, asked("billing"), []).reopens, { at: at(DAY), about: false });
    assert.deepEqual(says(stands, asked("billing", { provider: "codex", model: "gpt-6.2-sol" })), [["budget", "Billing has used its 15% of Codex's week"]]);
  });

  test("a pool that has not begun, that was never read, or that is neither a week nor short blocks nothing", () => {
    const month = limit("claude", "30d", 30 * DAY);
    const stands = standing(divided({ storefront: 90 }), [poolOf(CLAUDE, { used: 0, hasBegun: false }), poolOf(FABLE, { used: null, hasBegun: false }), poolOf(month, { used: 100 })]);
    assert.deepEqual(says(stands, asked(null, { model: "claude-fable-5-2" })), []);
    assert.equal(gateOf(stands, UNASSIGNED, "claude/7d").state, "open");
  });

  test("a model that draws on no pool is never blocked", () => {
    assert.deepEqual(says(standing(week, [poolOf(FABLE, { by: { billing: 15 } })]), asked("billing", { model: "claude-haiku-5-5" })), []);
  });

  test("the room of an admitted start is set aside for it, so its budget does not block its run, and everything else does", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "billing:review": 20 } })]);
    const run = asked("billing", { "work-type": "review", isReserved: true });
    assert.deepEqual(decide(stands, run, []).reasons.map(({ kind }) => kind), ["type-cap"]);
  });

  test("a gate is what blocks a budget on one pool, without type caps and short pools", () => {
    const stands = standing(week, [poolOf(HOURS, { used: 99, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 } }), poolOf(CODEX, { by: { billing: 3 } })]);
    assert.deepEqual(gateOf(stands, "billing", "claude/7d"), { budget: "billing", pool: "claude/7d", state: "closed", reasons: [{ kind: "budget", text: "Billing has used its 15% of Claude's week", pool: "claude/7d" }], reopens: { at: at(3 * DAY), about: false } });
    assert.deepEqual(gateOf(stands, "billing", "codex/7d"), { budget: "billing", pool: "codex/7d", state: "open", reasons: [], reopens: null });
    assert.equal(gateOf(stands, "storefront", "claude/7d").state, "open");
  });

  test("a budget with another share on one pool is judged by that share there", () => {
    const only = done(withShare(week, { kind: "budget", budget: "billing" } satisfies ShareTarget, "codex/7d", 5));
    const stands = standing(only, [poolOf(CLAUDE, { by: { billing: 6 } }), poolOf(CODEX, { by: { billing: 6 } })]);
    assert.deepEqual([gateOf(stands, "billing", "claude/7d").state, gateOf(stands, "billing", "codex/7d").state], ["open", "closed"]);
  });

  test("a limit for one family of models is named with the models", () => {
    const stands = standing(week, [poolOf(OTHERS, { by: { billing: 15 }, used: 90 })]);
    assert.deepEqual(says(stands, asked("billing", { provider: "antigravity", model: "gpt-6.2-sol" })), [["reserve", "Antigravity for other models is down to its reserve, 10%"], ["budget", "Billing has used its 15% of Antigravity's week for other models"]]);
  });
});

suite("where everything stands", () => {
  test("once a reset has come, nothing of that pool blocks, and the others do as before", () => {
    const stands = standing(divided({ billing: 15 }, { review: 5 }), [poolOf(HOURS, { used: 99, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 }, used: 95, resetsIn: DAY }), poolOf(FABLE, { by: { billing: 15 }, resetsIn: 2 * DAY })]);
    const work = asked("billing", { "work-type": "review", model: "claude-fable-5-2" });
    const at = (seconds: Seconds): unknown => {
      // As a copy without what it was worked out from.
      const { measured: _, workOf: __, ...copy } = stands;
      const { reasons, reopens } = decide({ ...stands, ...pastResets(copy, MONDAY + seconds) }, work, []);
      return [reasons.map(({ kind, pool }) => `${kind} ${pool}`), reopens === null ? null : Date.parse(reopens.at) / 1000 - MONDAY];
    };
    assert.deepEqual(at(HOUR - 1), [["short-pool claude/5h", "reserve claude/7d", "budget claude/7d", "type-cap claude/7d", "budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(HOUR), [["reserve claude/7d", "budget claude/7d", "type-cap claude/7d", "budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(DAY), [["budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(2 * DAY), [[], null]);
    assert.equal(pastResets(stands, MONDAY + DAY).measured.pools[1]!.state!.present, null);
  });

  test("a budget's forecast ends at its share, and everything's at the reserve", () => {
    const by = { storefront: 40, billing: 10, none: 10 };
    // Four of seven days have passed, so at their own pace they would come to 70, 17.5 and 17.5.
    const { forecast } = standing(divided({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by })]).pools.get("claude/7d")!;
    assert.deepEqual([...forecast!.budgets].map(([id, { heading, forecast: lands }]) => [id, Math.round(heading * 10) / 10, Math.round(lands * 10) / 10]), [["storefront", 70, 50], ["billing", 17.5, 17.5], [UNASSIGNED, 17.5, 17.5]]);
    const free = standing(divided({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by })], null).pools.get("claude/7d")!;
    assert.equal(Math.round(free.forecast!.pool.forecast), 105);
    const down = standing(divided({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by, used: 90 })]).pools.get("claude/7d")!;
    assert.deepEqual([...down.forecast!.budgets.values()].map((course) => course.forecast), [40, 10, 10]);
  });
});
