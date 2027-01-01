import assert from "node:assert/strict";
import { test } from "node:test";

import { asked, at, CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { resetEvents } from "../events/resets.ts";
import { DAY, HOUR, WEEK } from "../pools/types.ts";
import { behindLine, decide, gateOf } from "./decisions.ts";
import { asTimePasses, nextPlanChange, nextReset } from "./standing.ts";

const main = "claude/7d";
const inner = "claude/7d-fable";
const fable = limit("claude", "7d-fable");
const announcement = (inSeconds: number, missedAt: number | null = null) => ({ account: CLAUDE.account, week: MONDAY - 4 * DAY, expectedAt: MONDAY + inSeconds, by: "Ana", missedAt });
const announced = (inSeconds: number) => new Map([[main, announcement(inSeconds)]]);
const week = divided({ a: 40, b: 30 });

test("more can be borrowed, a narrowed gate widens and the line moves without moving the week or its reserve", () => {
  const pools = [poolOf(CLAUDE, { by: { a: 30, b: 18, none: 5 }, used: 60.5, resetsIn: 3.5 * DAY })];
  const before = standing(week, pools);
  const after = standing(week, pools, { announcements: announced(HOUR) });
  assert.deepEqual([gateOf(before, "a", main).state, gateOf(after, "a", main).state], ["narrowed", "open"]);
  const a = before.pools.get(main)!;
  const b = after.pools.get(main)!;
  assert.deepEqual([a.beganAt, a.resetsAt, a.used, a.reserveLeft, a.charged], [b.beganAt, b.resetsAt, b.used, b.reserveLeft, b.charged]);
  assert.ok(b.lending!.can > a.lending!.can);
  assert.ok(b.forecast!.pool.forecast < a.forecast!.pool.forecast);
  const gap = (s: typeof before) => behindLine(s, "a", "claude", null, []);
  assert.ok(gap(after) > gap(before));
});

test("only the plan wakes at the announced time and two hours later", () => {
  for (const [offset, wake] of [[HOUR, HOUR], [0, 2 * HOUR], [-2 * HOUR, Infinity]] as const) {
    const now = standing(week, [poolOf(CLAUDE, {})], { announcements: announced(offset) });
    assert.equal(nextPlanChange(now), MONDAY + wake);
    assert.equal(nextReset(now), MONDAY + 3 * DAY);
  }
});

test("the reserve still holds, and an expected reopening never goes into the past", () => {
  const pools = [poolOf(CLAUDE, { by: { a: 90 } })];
  const early = standing(week, pools, { announcements: announced(HOUR) });
  const held = decide(early, asked("a"), []);
  assert.deepEqual(held.reopens, { at: at(HOUR), about: true, expected: true });
  assert.match(held.reasons.find(({ kind }) => kind === "reserve")!.text, /and a reset is expected before its own$/u);
  for (const now of [asTimePasses(early, MONDAY + HOUR), standing(week, pools, { announcements: announced(-HOUR) })]) {
    assert.deepEqual(decide(now, asked("a"), []).reopens, { at: at(3 * DAY), about: false });
    assert.equal(now.pools.get(main)!.lending!.can, 0);
    assert.equal(now.pools.get(main)!.reserveLeft, 10);
  }
});

test("the first day needs a previous week and never lends, a due plan has no growth, and after two hours the ordinary forecast returns", () => {
  const pool = (inSeconds: number, resetsIn = 3 * DAY) => standing(week, [poolOf(CLAUDE, { by: { b: 12 }, resetsIn })], { announcements: announced(inSeconds) }).pools.get(main)!;
  const early = pool(HOUR, WEEK - HOUR);
  assert.deepEqual([early.forecast, early.lending!.can], [null, 0]);
  const due = pool(-HOUR);
  assert.deepEqual([due.forecast!.pool.forecast, due.lending!.can], [12, 78]);
  const unknown = pool(-2 * HOUR);
  assert.deepEqual([unknown.expectedReset!.state, unknown.planUntil, unknown.forecast!.pool.forecast], ["unknown", MONDAY + 3 * DAY, 21]);
});

test("a promotion changes growth only if it ends before the announcement", () => {
  const forecast = (until: number) => standing(week, [poolOf(CLAUDE, { by: { a: 20 } })], { announcements: announced(2 * DAY), promotions: [{ of: main, account: CLAUDE.account, factor: 2, at: MONDAY, until: MONDAY + until, goneAt: null }] }).pools.get(main)!.forecast!.pool.forecast;
  assert.deepEqual([forecast(DAY), forecast(2 * DAY), forecast(2.5 * DAY)], [35, 30, 30]);
});

test("an outer announcement covers Fable, the earliest live entry wins, and a missed entry cannot hide it", () => {
  const view = (whole: number, family?: number) => {
    const announcements = new Map([[main, announcement(whole, whole < 0 ? MONDAY : null)]]);
    if (family !== undefined) announcements.set(inner, announcement(family, family < 0 ? MONDAY : null));
    const on = standing(week, [poolOf(CLAUDE, {}), poolOf(fable, { resetsIn: DAY })], { announcements }).pools.get(inner)!;
    return [on.planUntil! - MONDAY, on.expectedReset?.pool];
  };
  assert.deepEqual(view(HOUR), [HOUR, main]);
  assert.deepEqual(view(2 * DAY), [DAY, main]);
  assert.deepEqual(view(2 * HOUR, HOUR), [HOUR, inner]);
  assert.deepEqual(view(-3 * HOUR, HOUR), [HOUR, inner]);
  assert.deepEqual(view(HOUR, -3 * HOUR), [HOUR, main]);
  assert.deepEqual(view(-3 * HOUR, -4 * HOUR), [DAY, inner]);
});

test("held resets are still listed but only uncovered weeks or short limits give a reason for a claim", () => {
  const due = (on: string, when: number, refills: string[] | null, expires = 4 * DAY) => {
    const stands = standing(week, [poolOf(CLAUDE, { used: 90 }), poolOf(fable, { used: 90 })], { announcements: new Map([[on, announcement(when)]]) });
    return resetEvents([{ provider: "claude", refills, count: 1, expiresAt: MONDAY + expires }], stands.pools.values(), MONDAY).map(({ because, pool }) => [because, pool]);
  };
  for (const when of [HOUR, -HOUR]) {
    for (const refills of [null, ["7d-fable"], ["7d", "7d-fable"]]) assert.deepEqual(due(main, when, refills, HOUR), []);
    assert.deepEqual(due(main, when, ["5h"], HOUR), [["expires", null]]);
    assert.deepEqual(due(inner, when, ["7d", "7d-fable"]), [["runs-out", main]]);
    assert.deepEqual(due(inner, when, null, HOUR), [["expires", null]]);
    assert.deepEqual(due(inner, when, ["7d-fable"]), []);
  }
  assert.deepEqual(due(main, -2 * HOUR, ["7d-fable"]), [["runs-out", inner]]);
});
