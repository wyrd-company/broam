import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY, used } from "../../tests/told.ts";
import { measure, type Recorded } from "./measure.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Limit, type Promotion, type Reading, type UsageIn } from "./types.ts";

// Weeks in which somebody uses the account outside the gateway as well, or the provider lowers its allowance, or both.
// Early works at full pace from Monday, and Late does most from Thursday on, ten hours a day. Each stops at a share of
// 45, and both at the reserve of 10, by what `measure` says at that time.

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
const SHARE = 45;
type Who = "early" | "late";

interface Case {
  /** The part of all use that is elsewhere from Wednesday on, a tenth of it at night. */
  readonly outside?: number;
  /** None of it at night. */
  readonly isOnlyBeside?: boolean;
  /** By how much the provider lowers its allowance on Wednesday, for good. */
  readonly cut?: number;
  /** A promotion that raises the allowance, to twice as much where nothing else is said, until a day of the first week, and whether a person recorded it, with the factor that they said when that is another. */
  readonly promotion?: { readonly until: number; readonly isRecorded: boolean; readonly factor?: number; readonly said?: number };
  /** How many weeks are played after a first one in which nothing happens, and whether use from elsewhere stops after one of them. */
  readonly weeks?: number;
  readonly stops?: boolean;
  /** Nobody can read the provider from an hour and a half before work ends until two hours after it. */
  readonly isReadLate?: boolean;
  /** Every third reading is a point too low. */
  readonly isRounded?: boolean;
  /** From when until when nobody reads the provider in the first week, in days. */
  readonly unread?: readonly [from: number, to: number];
}
interface Week {
  /** What was used really, and what the page says of it, in percent. */
  readonly elsewhere: { real: number; page: number };
  readonly early: { real: number; page: number };
  readonly late: { real: number; page: number };
}

const newWeek = (): Week => ({ elsewhere: { real: 0, page: 0 }, early: { real: 0, page: 0 }, late: { real: 0, page: 0 } });
/** Plays the weeks, and gives what each was at its end. */
function play({ outside = 0, isOnlyBeside = false, cut = 0, promotion, weeks = 1, stops = false, isReadLate = false, isRounded = false, unread: [unreadFrom, unreadTo] = [0, 0] }: Case): Week[] {
  const promotions: Promotion[] = promotion?.isRecorded === true ? [{ factor: promotion.said ?? promotion.factor ?? 2, until: MONDAY + promotion.until * DAY }] : [];
  let [usage, readings]: [UsageIn[], Reading[]] = [[], []];
  let settled: Pick<Recorded, "beginning" | "learned"> = { beginning: null, learned: null };
  const played: Week[] = [];
  let [level, week] = [0, newWeek()];
  for (let start = MONDAY - WEEK; start < MONDAY + weeks * WEEK; start += INTERVAL) {
    const since = (start - MONDAY + WEEK) % WEEK;
    const [number, day, hour] = [Math.floor((start - MONDAY) / WEEK), since / DAY, (since % DAY) / HOUR];
    if (since === 0) [level, week] = [0, newWeek()];
    const works = hour < 10;
    const isChanged = start >= MONDAY + 2 * DAY;
    /** What one dollar takes of the pool. */
    const takes = (isChanged ? 1 / (1 - cut) : 1) / (promotion !== undefined && start < MONDAY + promotion.until * DAY ? (promotion.factor ?? 2) : 1);
    let rise = 0;
    for (const [who, pace] of [["early", 0.075], ["late", day < 3 ? 0.03 : 0.105]] as const) {
      if (!works || level >= 90 || (number >= 0 && week[who].page >= SHARE)) continue;
      week[who].real += pace * takes;
      rise += pace * takes;
      usage.push({ ...used(who, pace), interval: start });
    }
    if (outside > 0 && isChanged && (number === 0 || !stops)) {
      const beside = (0.15 * outside) / (1 - outside);
      const more = Math.max(0, Math.min(100 - level - rise, beside * (works ? (isOnlyBeside ? 1 : 0.9) : isOnlyBeside ? 0 : 0.1 * (10 / 14))));
      week.elsewhere.real += more;
      rise += more;
    }
    level = Math.min(100, level + rise);
    const now = start + INTERVAL;
    const isUnread = number === 0 && since / DAY >= unreadFrom && since / DAY < unreadTo;
    if (!isUnread && (!isReadLate || hour < 8.5 || hour >= 12)) readings.push({ at: now - 5, used: Math.max(0, Math.round(level) - (isRounded && Math.floor(start / (5 * INTERVAL)) % 3 === 0 ? 1 : 0)), resetsAt: MONDAY + (number + 1) * WEEK });
    if (now % HOUR !== 0 && now % WEEK !== MONDAY % WEEK) continue;
    // As Broam does it: a week that is over is settled, and the next goes on from what was learned.
    const { ended, state } = measure(LIMIT, [LIMIT], [], { ...settled, readings, usage, through: now, promotions }, now);
    const measured = since + INTERVAL === WEEK ? ended.at(-1)!.period : state.present;
    if (measured !== null) {
      for (const who of ["early", "late"] satisfies Who[]) week[who].page = measured.charges.reduce((sum, { session, percent }) => (session === who ? sum + percent : sum), 0);
      week.elsewhere.page = measured.outside ?? 0;
    }
    if (since + INTERVAL === WEEK) played.push(week);
    const last = ended.findLast(({ isConfirmed }) => isConfirmed);
    if (last === undefined) continue;
    settled = { beginning: last.next, learned: last.learned };
    [usage, readings] = [usage.filter(({ interval }) => interval >= last.next!.at), readings.filter(({ at }) => at >= last.next!.at)];
  }
  return played.slice(1);
}
const said = (week: Week): string => Object.entries(week).map(([name, { real, page }]) => `${name} ${real.toFixed(1)}, and the page says ${page.toFixed(1)}`).join("; ");
/** Holds every figure of the last week to what it was really. */
function isRight(one: Case, within: number): Week {
  const week = play(one).at(-1)!;
  for (const { real, page } of Object.values(week)) assert.ok(Math.abs(real - page) <= within, said(week));
  return week;
}

suite("use from elsewhere", () => {
  for (const outside of [0.1, 0.2, 0.3, 0.5]) {
    test(`is found when it is ${outside * 100}% of all use, in the week in which it begins and in the one after, and is gone when it stops`, () => {
      assert.ok(isRight({ outside }, 2).elsewhere.real > 9);
      isRight({ outside, weeks: 2 }, 2);
      assert.ok(isRight({ outside, weeks: 2, stops: true }, 2).elsewhere.page < 1);
    });
  }
  test("is found by what comes once the budgets are used up, when there is none at night", () => {
    isRight({ outside: 0.3, isOnlyBeside: true }, 2);
    isRight({ outside: 0.3, isOnlyBeside: true, weeks: 2 }, 2);
  });

  for (const cut of [0.2, 0.5]) {
    test(`is never seen in an allowance that is cut by ${cut * 100}%, also with readings that come late or are rounded down`, () => {
      for (const readings of [{}, { isReadLate: true }, { isRounded: true }]) {
        for (const weeks of [1, 2]) assert.ok(isRight({ cut, weeks, ...readings }, 3).elsewhere.page < 1, JSON.stringify({ weeks, ...readings }));
      }
    });
  }

  // Nobody can tell the two apart when both are there. A little use from elsewhere is not to hide a cut for long, and
  // whoever works is charged too little then and never too much.
  test("does not hide a cut for longer than a week when it is little, and has nobody charged too much when it is not", () => {
    for (const outside of [0.02, 0.03, 0.05]) for (const cut of [0.3, 0.5]) isRight({ outside, cut, weeks: 2 }, 6);
    for (const [outside, cut] of [[0.1, 0.3], [0.1, 0.5], [0.3, 0.5]] as const) {
      for (const week of play({ outside, cut, weeks: 4 })) for (const { real, page } of [week.early, week.late]) assert.ok(page <= real + 5, said(week));
    }
  });

  test("goes by what a person recorded of a promotion when that ends, once and whatever its size", () => {
    for (const factor of [1.25, 1.5, 2]) {
      for (const outside of [0, 0.3, 0.5]) for (const until of [3, 4]) for (const weeks of [1, 2]) isRight({ outside, promotion: { until, factor, isRecorded: true }, weeks }, 2);
    }
  });
  test("counts that end once, too, when nobody read the provider around it and one reading covers both sides", () => {
    for (const [factor, outside] of [[1.25, 0], [1.5, 0], [2, 0], [1.25, 0.1], [1.5, 0.1], [2, 0.3], [3, 0.3]] as const) {
      for (const [until, before, after] of [[3.35, 0.3, 0.1], [4, 0.9, 0.9], [4.2, 0.7, 0.3]] as const) {
        for (const weeks of [1, 2]) isRight({ outside, promotion: { until, factor, isRecorded: true }, unread: [until - before, until + after], weeks }, 2);
      }
    }
  });
  test("finds by what follows what a person recorded wrongly of a promotion, or not at all", () => {
    // It ends with another factor, or without any change.
    for (const [factor, said] of [[2, 1.5], [1.5, 2], [1, 2], [1, 1.25]] as const) isRight({ promotion: { until: 3, factor, said, isRecorded: true } }, 4);
    isRight({ promotion: { until: 4, isRecorded: false } }, 2);
    isRight({ outside: 0.1, promotion: { until: 2, isRecorded: false }, weeks: 2 }, 7);
  });
});
