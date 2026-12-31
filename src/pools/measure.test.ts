import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY, told, used, type Told } from "../../tests/told.ts";
import { coursesOf, forecastOf, poolReaches, reaches, sumsOf, type Courses, type Forecast } from "./forecast.ts";
import { measure, summed, type MeasuredPeriod, type PoolState } from "./measure.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Promotion, type Reading, type Seconds, type Usage } from "./types.ts";

const WEEKLY = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;
/** A pool with the periods that ended before the present one. */
type Seen = PoolState & { readonly past: readonly MeasuredPeriod[] };

/** What was told by a time, worked out at once. */
function at(told: Told, now: Seconds): Seen {
  const through = Math.floor(now / INTERVAL) * INTERVAL;
  const usage = told.intervals.filter(({ start }) => start + INTERVAL <= now).flatMap(({ start, usage }) => usage.filter(({ provider }) => provider === WEEKLY.provider).map((one) => ({ interval: start, ...one })));
  const { ended, state } = measure(WEEKLY, [WEEKLY], [], { beginning: null, learned: null, readings: told.readings.filter((one) => one.at <= now), usage, through, promotions: told.promotions ?? [] }, now);
  return { ...state, past: ended.map(({ period }) => period) };
}
/** Where the pool lands, with the last period that ended for its first day. */
const landing = (state: Seen, budgetOf = everything, promotions: readonly Promotion[] = []): Forecast | null => {
  const courses = coursesOf(state, sumsOf(state.present?.charges ?? [], budgetOf), state.past.at(-1) ?? null, budgetOf, promotions);
  return courses === null ? null : forecastOf(courses);
};
/** Each session as a budget, without a period before. */
const bySession = (state: Seen): Courses => coursesOf(state, sumsOf(present(state).charges, ({ session }) => session!), null, ({ session }) => session!)!;
const present = (state: PoolState): MeasuredPeriod => state.present ?? assert.fail(`the pool is ${state.status}`);
const chargedTo = (period: MeasuredPeriod, session: string): number => period.charges.reduce((sum, one) => (one.session === session ? sum + one.percent : sum), 0);
const total = (period: MeasuredPeriod): number => period.before + (period.outside ?? 0) + period.charges.reduce((sum, { percent }) => sum + percent, 0);
const close = (actual: number, expected: number, within = 0.001): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not within ${within} of ${expected}`);
const everything = (_charge: { readonly session: string | null }): string => "unassigned";

/** One percent an hour, $10 each, by one session. */
const steady = (session: string, dollars = 10 / 12) => (): Usage[] => [used(session, dollars)];
const between = (from: Seconds, to: Seconds, work: () => Usage[]) => (start: Seconds): Usage[] => (start >= from && start < to ? work() : []);

suite("a pool's charges", () => {
  test("divide what the pool rose by what each session worked", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + 20 * HOUR, weeks: [{ start: MONDAY }], work: () => [used("a", 1), used("b", 4)] });
    const state = at(recorded, MONDAY + 20 * HOUR);
    const period = present(state);
    assert.equal(state.used, 100);
    close(chargedTo(period, "a"), 20);
    close(chargedTo(period, "b"), 80);
    assert.equal(period.outside, 0);
    assert.equal(period.before, 0);
  });

  test("add up to the provider's own figure in every interval, whatever happens", () => {
    // A small generator of its own, so that a failure can be repeated.
    let seed = 7;
    const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 12; round++) {
      const early = MONDAY + Math.floor(random() * 5 * DAY);
      const lost = MONDAY + random() * 6 * DAY;
      const doubled = MONDAY + random() * 7 * DAY;
      const weeks = [{ start: MONDAY }, { start: early }, { start: early + WEEK }];
      const recorded = told({
        from: MONDAY + Math.floor(random() * 3) * DAY,
        to: MONDAY + 10 * DAY,
        weeks,
        work: () => (random() < 0.4 ? [used("a", random()), used("b", random() * 2, random() < 0.2 ? { price: 0, unpricedTokens: 900 } : {})] : []),
        outside: () => (random() < 0.05 ? random() : 0),
        takes: (time) => (time < doubled ? 10 : 20),
        isRead: (time) => time < lost || time > lost + 3 * HOUR,
      });
      for (let now = recorded.intervals[0]!.start + INTERVAL; now <= MONDAY + 10 * DAY; now += 19 * HOUR) {
        const state = at(recorded, now);
        if (state.present === null) continue;
        close(total(state.present) + state.notDivided, state.used ?? 0);
        assert.ok(state.present.charges.every(({ percent }) => percent >= 0) && (state.present.outside ?? 0) >= 0 && state.notDivided >= 0);
        for (const period of state.past) close(total(period), period.divided);
      }
    }
  });

  test("count a model without a price at the average price of its provider's other tokens, and say nothing about another provider's", () => {
    const work = (): Usage[] => [used("a", 1), used("b", 0, { tokens: 3000, unpricedTokens: 3000, model: "claude-new-1" }), used("c", 5, { provider: "codex", model: "gpt-6.2-sol" })];
    const period = present(at(told({ from: MONDAY, to: MONDAY + 2 * HOUR, weeks: [{ start: MONDAY }], work, takes: () => 10 }), MONDAY + 2 * HOUR));
    close(chargedTo(period, "b"), 3 * chargedTo(period, "a"));
    assert.equal(chargedTo(period, "c"), 0);
  });

  test("count every token the same where nothing has a price, and say nothing then of what was used outside", () => {
    const work = (): Usage[] => [used("a", 0, { tokens: 1000, unpricedTokens: 1000 }), used("b", 0, { tokens: 3000, unpricedTokens: 3000 })];
    const recorded = told({ from: MONDAY, to: MONDAY + 3 * HOUR, weeks: [{ start: MONDAY }], work, outside: () => 1 / 3 });
    const state = at(recorded, MONDAY + 3 * HOUR);
    const period = present(state);
    assert.equal(state.used, 12);
    close(chargedTo(period, "a"), 3);
    close(chargedTo(period, "b"), 9);
    assert.deepEqual([period.outside, period.workPerPercent, landing(state)], [null, null, null]);
  });

  test("do not mix tokens without a price into what a percent is known to take", () => {
    const reset = MONDAY + 2 * DAY;
    const work = (start: Seconds): Usage[] => (start < reset ? steady("a")() : [used("b", 0, { tokens: 1000, unpricedTokens: 1000 })]);
    const recorded = told({ from: MONDAY, to: reset + 2 * DAY, weeks: [{ start: reset - WEEK }, { start: reset }], work, outside: (start) => (start < reset ? 0 : 1 / 12) });
    const state = at(recorded, reset + 2 * DAY);
    close(chargedTo(present(state), "b"), 48, 1);
    assert.equal(present(state).outside, null);
    close(state.past[0]!.workPerPercent!, 10, 0.5);
  });

  test("show the rise since the last interval as not divided yet", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + HOUR, weeks: [{ start: MONDAY }], work: () => [used("a", 10)] });
    const state = at({ ...recorded, readings: [...recorded.readings, { at: MONDAY + HOUR + 2 * MINUTE, used: 14, resetsAt: MONDAY + WEEK }] }, MONDAY + HOUR + 3 * MINUTE);
    assert.equal(state.used, 14);
    assert.equal(state.notDivided, 2);
    // Its first reading said 1%, which was used before Broam measured it.
    close(present(state).before + chargedTo(present(state), "a"), 12);
  });
});

suite("outside use", () => {
  const work = steady("a", 10 / 12);

  test("is what measured work does not explain, less one point", () => {
    const outside = (start: Seconds): number => (start === MONDAY + 30 * HOUR ? 4 : 0);
    const recorded = told({ from: MONDAY, to: MONDAY + 32 * HOUR, weeks: [{ start: MONDAY }], work, outside });
    assert.equal(present(at(recorded, MONDAY + 29 * HOUR)).outside, 0);
    const period = present(at(recorded, MONDAY + 32 * HOUR));
    close(period.outside ?? 0, 3, 0.1);
    close(chargedTo(period, "a"), 33, 0.1);
  });

  test("is not taken for a smaller allowance, which looks the same at first", () => {
    const outside = (start: Seconds): number => (start >= MONDAY + 30 * HOUR && start < MONDAY + 32 * HOUR ? 6 / 24 : 0);
    const period = present(at(told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work, outside }), MONDAY + 2 * DAY));
    close(period.outside ?? 0, 5, 0.2);
    close(period.workPerPercent!, 10, 0.5);
  });

  test("is not known before the first five points of rise, and the rise is then divided in full", () => {
    const state = at(told({ from: MONDAY, to: MONDAY + 4 * HOUR, weeks: [{ start: MONDAY }], work }), MONDAY + 4 * HOUR);
    assert.equal(present(state).outside, null);
    assert.equal(present(state).workPerPercent, null);
    close(chargedTo(present(state), "a"), 4);
    assert.equal(landing(state), null);
  });

  test("is all of the rise of a period with no work yet", () => {
    const period = present(at(told({ from: MONDAY, to: MONDAY + 4 * HOUR, weeks: [{ start: MONDAY }], outside: () => 0.1 }), MONDAY + 4 * HOUR));
    assert.equal(period.outside, 4);
    assert.deepEqual(period.charges, []);
  });

  test("is never found in a rounded reading on an even pace", () => {
    const even = 100 / (WEEK / INTERVAL);
    const recorded = told({ from: MONDAY, to: MONDAY + WEEK - HOUR, weeks: [{ start: MONDAY }], work: () => [used("a", even * 10)] });
    for (let now = MONDAY + DAY + HOUR; now < MONDAY + WEEK - HOUR; now += 5 * HOUR + INTERVAL) {
      const state = at(recorded, now);
      assert.equal(present(state).outside, 0);
      const forecast = landing(state) ?? assert.fail("there is no forecast");
      close(forecast.pool.forecast, 100, 1.2);
      assert.ok(forecast.budgets.get("unassigned")!.forecast < 101, "a rounded reading must not show that the week runs out");
    }
  });
});

suite("the periods of a pool", () => {
  test("give an interval that crosses a reset to the period that is ending", () => {
    const reset = MONDAY + 3 * DAY + 2 * MINUTE;
    const work = (start: Seconds): Usage[] => [used(start < reset ? "a" : "b", 1), ...(start === reset - 2 * MINUTE ? [used("crossing", 30)] : [])];
    const weeks = [{ start: reset - WEEK }, { start: reset }];
    const recorded = told({ from: reset - 2 * MINUTE - DAY, to: reset + DAY, weeks, work, takes: () => 40 });
    const state = at(recorded, reset + DAY - 2 * MINUTE);
    const before = state.past[0]!;
    assert.equal(before.end, reset);
    assert.ok(before.charges.some(({ session }) => session === "crossing"));
    const lastReading = recorded.readings.findLast(({ at: time }) => time < reset)!.used;
    close(total(before), lastReading);
    const period = present(state);
    assert.equal(period.start, reset);
    assert.ok(!period.charges.some(({ session }) => session === "crossing"));
    // The provider counted that work after the reset, so it shows as outside use there.
    close(chargedTo(period, "b") + (period.outside ?? 0), state.used!);
    assert.equal(chargedTo(period, "a"), 0);
  });

  test("begin when a pool resets early, a week before the reset that the lower reading names", () => {
    const early = MONDAY + 2 * DAY + 17 * MINUTE;
    const recorded = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY }, { start: early }], work: steady("a") });
    const state = at(recorded, MONDAY + 3 * DAY);
    assert.equal(state.past.length, 1);
    const period = present(state);
    assert.equal(period.start, early);
    assert.equal(period.resetsAt, early + WEEK);
    close(state.past[0]!.divided, 48);
    close(chargedTo(period, "a"), 23, 1);
  });

  test("end at their last reading, also when the provider could not be read before the reset", () => {
    const reset = MONDAY + 2 * DAY + 2 * MINUTE;
    const work = (start: Seconds): Usage[] => [used(start + INTERVAL > reset && start < reset ? "crossing" : "a", 10 / 12)];
    const recorded = told({ from: MONDAY, to: reset + 2 * HOUR, weeks: [{ start: reset - WEEK }, { start: reset }], work, isRead: (time) => time < reset - 3 * HOUR || time > reset + HOUR });
    const lastRead = recorded.readings.findLast(({ at: time }) => time < reset)!.used;
    for (const now of [reset + 10 * MINUTE, reset + 2 * HOUR]) {
      const [ended] = at(recorded, now).past;
      assert.equal(ended!.divided, lastRead, "what is carried forward is for a pool that is still open");
      close(total(ended!), lastRead);
      assert.ok(chargedTo(ended!, "crossing") > 0, "its last interval has its part of that");
    }
  });

  test("do not end when a reading falls by one point, which can be rounding", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + DAY, weeks: [{ start: MONDAY }], work: steady("a") });
    const readings = recorded.readings.map((reading, index) => (index % 40 === 39 ? { ...reading, used: Math.max(0, reading.used - 1) } : reading));
    const state = at({ ...recorded, readings }, MONDAY + DAY);
    assert.equal(state.past.length, 0);
    close(chargedTo(present(state), "a"), 24);
  });

  test("do not change with a stale reading after a reset, and begin once", () => {
    const reset = MONDAY + WEEK;
    const recorded = told({ from: reset - DAY, to: reset + 6 * HOUR, weeks: [{ start: MONDAY, used: 60 }, { start: reset }], work: steady("a") });
    // The provider names one reset a little differently each time, so the old one can seem to be ahead.
    const stale: Reading[] = [{ at: reset + 20, used: 84, resetsAt: reset + 150 }, { at: reset + MINUTE, used: 84, resetsAt: reset }, { at: reset + 2 * MINUTE, used: 84, resetsAt: reset + 40 }];
    const readings = [...recorded.readings, ...stale].toSorted((one, other) => one.at - other.at);
    const now = reset + 6 * HOUR;
    assert.deepEqual(at({ ...recorded, readings }, now), at(recorded, now));
    assert.deepEqual(at(recorded, now).past.length, 1);
    assert.equal(present(at(recorded, now)).start, reset);
  });

  test("do not change with a reading that names the reset of the period before, after an early one", () => {
    const early = MONDAY + 2 * DAY;
    const recorded = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY }, { start: early }], work: steady("a") });
    const readings = [...recorded.readings, { at: early + HOUR, used: 48, resetsAt: MONDAY + WEEK }].toSorted((one, other) => one.at - other.at);
    assert.deepEqual(at({ ...recorded, readings }, MONDAY + 3 * DAY), at(recorded, MONDAY + 3 * DAY));
  });

  test("take a reset that is named a little differently each time for the same one", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + DAY, weeks: [{ start: MONDAY }], work: steady("a") });
    const readings = recorded.readings.map((reading, index) => ({ ...reading, resetsAt: reading.resetsAt! + ((index * 37) % 160) }));
    const state = at({ ...recorded, readings }, MONDAY + DAY);
    assert.equal(state.past.length, 0);
    close(chargedTo(present(state), "a"), 24);
  });

  test("start at the reset when work was measured since, whatever reset is named later", () => {
    const reset = MONDAY + DAY;
    const recorded = told({ from: MONDAY, to: reset + 4 * HOUR, weeks: [{ start: reset - WEEK }, { start: reset }], work: (start) => (start === reset || start >= reset + HOUR ? [used("a", 1)] : []) });
    // The provider still says zero after the first work, and names a week that began ten minutes after the reset.
    const readings = recorded.readings.filter(({ at: time }) => time < reset).concat([{ at: reset + 14 * MINUTE, used: 0, resetsAt: reset + WEEK + 10 * MINUTE }]);
    for (const now of [reset + 12 * MINUTE, reset + 16 * MINUTE]) {
      const period = present(at({ ...recorded, readings }, now));
      assert.equal(period.start, reset);
      assert.deepEqual(period.charges.map(({ interval }) => interval), [reset]);
    }
  });

  test("keep work that was measured since the last one when the readings between them name no reset", () => {
    // 20%, then a reset without a new date, work for a minute, and at last a week that began a quarter of an hour after that.
    const since = MONDAY + 2 * DAY;
    const readings: Reading[] = [{ at: since, used: 20, resetsAt: MONDAY + WEEK }, { at: since + 540, used: 0, resetsAt: null }, { at: since + 2700, used: 10, resetsAt: since + 1500 + WEEK }];
    const usage = [{ interval: since + 600, ...used("early", 5) }, { interval: since + 1800, ...used("late", 5) }];
    const period = present(at({ readings, between: [], intervals: usage.map(({ interval, ...one }) => ({ start: interval, usage: [one] })) }, since + HOUR));
    assert.equal(period.start, since + 540);
    assert.deepEqual([chargedTo(period, "early"), chargedTo(period, "late")], [5, 5]);
  });

  test("are divided where another reset was named, also when no reading shows less than before", () => {
    // The pool resets early while the provider cannot be read, and is used more after that than it was before.
    const early = MONDAY + 2 * DAY;
    const recorded = told({ from: MONDAY, to: early + 2 * DAY, weeks: [{ start: MONDAY }, { start: early }], work: (start) => (start < early ? steady("a", 1 / 12)() : steady("b")()), isRead: (time) => time < early - HOUR || time > early + 20 * HOUR });
    const state = at(recorded, early + 2 * DAY);
    const [last] = state.past;
    const period = present(state);
    assert.deepEqual([last!.end, last!.divided, last!.charges.every(({ session }) => session === "a")], [early, 4, true]);
    assert.deepEqual([period.start, state.used, period.charges.every(({ session }) => session === "b")], [early, 48, true]);
    close(chargedTo(period, "b"), 48);
  });

  test("begin ahead of the advertised reset when the first reading after it says so", () => {
    // 20% at 07:57 with a reset at 08:02, and 8% at 08:03 of a week that began at 07:58.
    const eight = MONDAY + DAY - HOUR;
    const readings: Reading[] = [{ at: eight - 3 * MINUTE, used: 20, resetsAt: eight + 2 * MINUTE }, { at: eight + 3 * MINUTE, used: 8, resetsAt: eight - 2 * MINUTE + WEEK }];
    const recorded: Told = { readings, between: [], intervals: [eight - INTERVAL, eight].map((start) => ({ start, usage: [used(start < eight ? "old" : "new", 5)] })) };
    const waiting = at(recorded, eight + 2 * MINUTE);
    assert.deepEqual([waiting.past.map(({ end }) => end), waiting.status], [[eight + 2 * MINUTE], "not-begun"], "it is over at its reset at once");
    const { past, ...state } = at(recorded, eight + INTERVAL);
    assert.deepEqual(past.map(({ end, divided }) => [end, divided]), [[eight - 2 * MINUTE, 20]]);
    assert.equal(chargedTo(past[0]!, "new"), 0);
    assert.deepEqual([state.present!.start, state.used, chargedTo(state.present!, "new")], [eight - 2 * MINUTE, 8, 8]);
  });

  test("are not taken for one when another reset implies a start ahead of a reading that showed use", () => {
    const readings: Reading[] = [{ at: MONDAY, used: 0, resetsAt: MONDAY + 4 * DAY }, { at: MONDAY + 5 * HOUR, used: 12, resetsAt: MONDAY + 4 * DAY }, { at: MONDAY + 8 * HOUR, used: 26, resetsAt: MONDAY + WEEK + 5 * HOUR - 2 * MINUTE }];
    const recorded: Told = { readings, between: [], intervals: [{ start: MONDAY + 5 * HOUR - INTERVAL, usage: [used("old", 120)] }, { start: MONDAY + 7 * HOUR, usage: [used("between", 260)] }] };
    const { past, ...state } = at(recorded, MONDAY + 8 * HOUR);
    assert.deepEqual(past.map(({ end, divided }) => [end, divided]), [[MONDAY + 8 * HOUR, 12]]);
    assert.deepEqual([state.present!.start, state.used], [MONDAY + 8 * HOUR, 26]);
  });

  test("keep the work of one whose reset is named anew, when the reading was still zero", () => {
    const start = MONDAY + DAY;
    const readings: Reading[] = [{ at: start + 4 * MINUTE, used: 0, resetsAt: start + WEEK }, { at: start + 24 * MINUTE, used: 0, resetsAt: start + 20 * MINUTE + WEEK }];
    const recorded: Told = { readings, between: [], intervals: [{ start: start + INTERVAL, usage: [used("a", 1)] }] };
    const { past, ...state } = at(recorded, start + HOUR);
    assert.deepEqual(past.map(({ start: began, end, charges }) => [began, end, charges.map(({ session }) => session)]), [[start, start + 20 * MINUTE, ["a"]]]);
    assert.deepEqual([state.present!.start, state.present!.charges], [start + 20 * MINUTE, []]);
  });

  test("are not added or reopened when the provider names the reset before again, four seconds from the present one", () => {
    const [first, second] = [MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4];
    const readings: Reading[] = [
      { at: MONDAY + DAY, used: 20, resetsAt: MONDAY + WEEK },
      { at: first + MINUTE, used: 12, resetsAt: first + WEEK },
      { at: first + 6 * MINUTE, used: 1, resetsAt: second + WEEK },
      { at: first + 11 * MINUTE, used: 12, resetsAt: first + WEEK },
      { at: first + 16 * MINUTE, used: 2, resetsAt: second + WEEK },
    ];
    for (const now of [first + 7 * MINUTE, first + 12 * MINUTE, first + HOUR]) {
      const { past, ...state } = at({ readings, between: [], intervals: [] }, now);
      assert.deepEqual(past.map(({ end, divided }) => [end, divided]), [[first, 20], [first + 6 * MINUTE, 12]]);
      assert.deepEqual([state.present!.start, state.used], [first + 6 * MINUTE, now === first + HOUR ? 2 : 1]);
    }
  });

  test("keep the first request of a week that began with it, also when the reset is named a little late", () => {
    const reset = MONDAY + DAY;
    const firstUse = reset + 2 * DAY;
    const recorded = told({ from: MONDAY, to: firstUse + 2 * HOUR, weeks: [{ start: reset - WEEK }, { start: reset }], work: (start) => (start >= firstUse ? [used("a", 10 / 12)] : []) });
    // The request came in the first two minutes of its interval, and the week is said to have begun up to 160 seconds later.
    for (const late of [2 * MINUTE, 7 * MINUTE]) {
      const readings = recorded.readings.filter(({ at: time }) => time < reset || time > firstUse).map((reading) => (reading.at < reset ? reading : { ...reading, resetsAt: firstUse + late + WEEK }));
      const period = present(at({ ...recorded, readings }, firstUse + 2 * HOUR));
      assert.equal(period.start, firstUse + late);
      assert.equal(period.charges[0]!.interval, firstUse);
      assert.equal(period.charges.length, 24);
    }
  });

  test("start with the first use when nobody uses the pool for two days after its reset", () => {
    const reset = MONDAY + WEEK;
    const firstUse = reset + 2 * DAY;
    // Until someone uses it, the provider names a reset one week from now each time.
    const idle = (time: Seconds): Reading => ({ at: time, used: 0, resetsAt: time + WEEK });
    const used = told({ from: MONDAY, to: firstUse + DAY + HOUR, weeks: [{ start: MONDAY }, { start: firstUse }], work: (start) => (start < MONDAY + 2 * DAY || start >= firstUse ? steady("a")() : []) });
    const readings = used.readings.map((reading) => (reading.at >= reset && reading.at < firstUse ? idle(reading.at) : reading));
    const recorded = { ...used, readings };

    const waiting = at(recorded, reset + INTERVAL / 2);
    assert.equal(waiting.status, "not-begun");
    assert.equal(waiting.used, 0);
    const state = at(recorded, firstUse + DAY + HOUR);
    const period = present(state);
    close(period.start, firstUse, INTERVAL);
    assert.equal(period.resetsAt, firstUse + WEEK);
    // One percent an hour for the whole week, and not for a week that began two days earlier.
    close(landing(state)!.pool.pace * HOUR, 1, 0.05);
    assert.equal(state.past.length, 1, "each reading of an unused week names another reset, which begins no period");
  });
});

suite("readings that fail", () => {
  test("carry the use forward from measured work, as an estimate, until the next one", () => {
    const lost = MONDAY + 30 * HOUR;
    const back = MONDAY + 36 * HOUR;
    const recorded = told({ from: MONDAY, to: MONDAY + 40 * HOUR, weeks: [{ start: MONDAY }], work: steady("a"), isRead: (time) => time < lost || time >= back });
    const during = at(recorded, MONDAY + 35 * HOUR);
    assert.equal(during.estimated, true);
    assert.equal(during.readAt, lost - MINUTE);
    close(during.used!, 35, 1);
    close(chargedTo(present(during), "a"), during.used!);
    assert.equal(at(recorded, lost + 5 * MINUTE).estimated, false, "one missed reading is not a lost one");
    const after = at(recorded, MONDAY + 40 * HOUR);
    assert.equal(after.estimated, false);
    assert.equal(after.used, 40);
  });

  test("count work that came after the last reading in its interval", () => {
    const lost = MONDAY + 30 * HOUR;
    // All of this comes in the five minutes of the last reading, which is taken twelve seconds after they begin.
    const recorded = told({ from: MONDAY, to: lost + 30 * MINUTE, weeks: [{ start: MONDAY }], work: (start) => (start < lost ? steady("a")() : start === lost ? [used("a", 40)] : []), isRead: (time) => time < lost });
    const readings = [...recorded.readings, { ...recorded.readings.at(-1)!, at: lost + 12 }];
    const state = at({ ...recorded, readings }, lost + 30 * MINUTE);
    assert.equal(state.estimated, true);
    close(state.used!, 34, 1);
  });

  test("leave the use after a reset to measured work, from zero", () => {
    const reset = MONDAY + 2 * DAY;
    const recorded = told({ from: MONDAY, to: reset + 5 * HOUR, weeks: [{ start: reset - WEEK, used: 20 }, { start: reset }], work: steady("a"), isRead: (time) => time < reset });
    const state = at(recorded, reset + 5 * HOUR);
    assert.equal(state.estimated, true);
    close(state.used!, 5, 0.3);
    assert.equal(present(state).start, reset);
    assert.equal(present(state).resetsAt, reset + WEEK);
  });

  test("say that the use is unknown, and not zero, when nothing tells what one percent takes", () => {
    assert.deepEqual(at({ readings: [], between: [], intervals: [] }, MONDAY), { status: "unread", used: null, estimated: false, readAt: null, notDivided: 0, present: null, past: [] });
    const reset = MONDAY + HOUR;
    const recorded = told({ from: MONDAY, to: reset + HOUR, weeks: [{ start: reset - WEEK, used: 20 }, { start: reset }], work: steady("a"), isRead: (time) => time < reset });
    assert.equal(at(recorded, reset + HOUR).used, null);
  });
});

suite("a changed allowance", () => {
  test("keeps the rate of the work before it, and moves the forecast at once", () => {
    const change = MONDAY + 2 * DAY;
    const takes = (time: Seconds): number => (time < change ? 10 : 20);
    const recorded = told({ from: MONDAY, to: MONDAY + 4 * DAY, weeks: [{ start: MONDAY }], work: (start) => steady(start < change ? "a" : "b")(), takes });
    const before = at(recorded, change);
    close(present(before).workPerPercent!, 10, 0.5);
    const state = at(recorded, MONDAY + 4 * DAY);
    const period = present(state);
    close(period.workPerPercent!, 20, 1);
    // The same work, so half the percent.
    close(chargedTo(period, "a"), 48, 1);
    close(chargedTo(period, "b"), 24, 1);
    assert.equal(period.outside, 0);
    // One percent took $10 for two days and takes $20 now, at $10 an hour.
    close(landing(state)!.pool.forecast, 72 + 0.5 * 72, 2);
  });

  test("is found within fifteen points when the provider takes it back", () => {
    const change = MONDAY + 2 * DAY;
    const recorded = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY }], work: (start) => steady(start < change ? "a" : "b")(), takes: (time) => (time < change ? 20 : 10) });
    const soon = present(at(recorded, change + 9 * HOUR));
    close(soon.workPerPercent!, 20, 1);
    assert.ok(soon.outside! > 2, "until then, what the work does not explain is outside use");
    const later = present(at(recorded, MONDAY + 3 * DAY));
    close(later.workPerPercent!, 10, 1);
    assert.equal(later.outside, 0);
    close(chargedTo(later, "a"), 24, 1);
    close(chargedTo(later, "b"), 24, 1);
  });

  test("is found within five points when a person recorded that it ends", () => {
    const change = MONDAY + 2 * DAY;
    const recorded = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY }], work: steady("a"), takes: (time) => (time < change ? 20 : 10) });
    const withEnd = { ...recorded, promotions: [{ factor: 2, until: change }] };
    const now = change + 7 * HOUR;
    close(present(at(recorded, now)).workPerPercent!, 20, 1);
    close(present(at(withEnd, now)).workPerPercent!, 10, 2);
    close(present(at(withEnd, MONDAY + 3 * DAY)).workPerPercent!, 10, 1);
  });

  test("is not found when a stretch used only from outside stands between those that say so", () => {
    // Five points of rise in each of these hours, on this much work.
    const story = [50, 50, 25, 0, 25, 25];
    const recorded = told({ from: MONDAY, to: MONDAY + story.length * HOUR, weeks: [{ start: MONDAY }], work: (start) => { const work = story[(start - MONDAY) / HOUR]; return work ? [used("a", work)] : []; }, takes: () => 1e9, outside: (start) => (Number.isInteger((start - MONDAY) / HOUR) ? 5 : 0) });
    const period = present(at(recorded, MONDAY + story.length * HOUR));
    assert.equal(period.workPerPercent, 10);
    const confirmed = present(at(told({ from: MONDAY, to: MONDAY + 5 * HOUR, weeks: [{ start: MONDAY }], work: (start) => { const work = [50, 50, 25, 25, 25][(start - MONDAY) / HOUR]; return work ? [used("a", work)] : []; }, takes: () => 1e9, outside: (start) => (Number.isInteger((start - MONDAY) / HOUR) ? 5 : 0) }), MONDAY + 5 * HOUR));
    assert.equal(confirmed.workPerPercent, 5);
  });

  test("is not learned from work without a price: a stretch with much of it says nothing, and one with little says what its other work says", () => {
    const until = MONDAY + 40 * HOUR;
    /** What one percent takes after a day at $10 each, when some work without a price comes on top of the same readings and the same other work. */
    const taken = (part: number, from: Seconds = MONDAY): number | null => {
      const tokens = Math.round(((10 / 12) * 1000 * part) / (1 - part));
      const work = (start: Seconds): Usage[] => [...steady("a")(), ...(tokens > 0 && start >= from ? [used("new", 0, { model: "claude-new-1", tokens, unpricedTokens: tokens })] : [])];
      return present(at(told({ from: MONDAY, to: until, weeks: [{ start: MONDAY }], work }), until)).workPerPercent;
    };
    const alone = taken(0)!;
    close(alone, 10, 0.2);
    assert.equal(taken(0.09), alone);
    assert.equal(taken(0.11), null);
    assert.equal(taken(0.5), null);
    close(taken(0.5, MONDAY + 20 * HOUR)!, alone, 0.05);
  });

  test("is still found when a stretch with much work without a price stands between those that say so", () => {
    const less = MONDAY + 20 * HOUR;
    const strange = less + 6 * HOUR;
    const work = (start: Seconds): Usage[] => [...steady("a")(), ...(start === strange ? [used("new", 0, { model: "claude-new-1", tokens: 90_000, unpricedTokens: 90_000 })] : [])];
    const recorded = told({ from: MONDAY, to: less + 14 * HOUR, weeks: [{ start: MONDAY }], work, takes: (time) => (time < less ? 10 : 5) });
    // Two stretches of two and a half hours say so, the third says nothing, and the fourth is the third that does.
    close(present(at(recorded, less + 9 * HOUR)).workPerPercent!, 10, 0.3);
    close(present(at(recorded, less + 11 * HOUR)).workPerPercent!, 5, 0.3);
  });

  test("is not found in a stretch that differs by less than a quarter", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: steady("a"), takes: (time) => (Math.floor((time - MONDAY) / (7 * HOUR)) % 2 === 0 ? 10 : 11.5) });
    close(present(at(recorded, MONDAY + 2 * DAY)).workPerPercent!, 10.7, 0.8);
  });
});

suite("a pool that Broam meets late", () => {
  test("keeps a first reading of 50% apart from what it divides", () => {
    const recorded = told({ from: MONDAY + 3 * DAY, to: MONDAY + 4 * DAY + INTERVAL, weeks: [{ start: MONDAY, used: 50 }], work: between(MONDAY + 3 * DAY + INTERVAL, Infinity, steady("a")) });
    assert.equal(landing(at(recorded, MONDAY + 4 * DAY)), null, "a few hours say nothing, however much of the week has passed");
    const state = at(recorded, MONDAY + 4 * DAY + INTERVAL);
    const period = present(state);
    assert.equal(period.start, MONDAY);
    assert.equal(period.before, 50);
    close(chargedTo(period, "a"), 23, 1);
    // Its pace is that of the day it was measured, and not of the four days since the week began.
    close(landing(state)!.budgets.get("unassigned")!.pace * HOUR, 1, 0.1);
  });

  test("has not begun while its readings name no reset, and is charged from its start once one does", () => {
    const begins = MONDAY + 5 * HOUR;
    const recorded = told({ from: MONDAY, to: MONDAY + 12 * HOUR, weeks: [{ start: MONDAY }, { start: begins }], work: between(begins, Infinity, steady("a")) });
    const readings = recorded.readings.map((reading) => (reading.at < begins + HOUR ? { ...reading, resetsAt: null } : reading));
    const waiting = at({ ...recorded, readings }, begins - HOUR);
    assert.deepEqual({ status: waiting.status, used: waiting.used, present: waiting.present }, { status: "not-begun", used: 0, present: null });
    assert.equal(landing(waiting), null);
    const period = present(at({ ...recorded, readings }, MONDAY + 12 * HOUR));
    assert.equal(period.start, begins);
    assert.equal(period.before, 0);
    close(chargedTo(period, "a"), 7, 1);
  });
});

suite("a pool whose account is gone", () => {
  /** The periods that are over once it is gone at a time. */
  function endedAt({ readings, intervals }: Told, now: Seconds): readonly MeasuredPeriod[] {
    const usage = intervals.filter(({ start }) => start < now).flatMap(({ start, usage: all }) => all.map((one) => ({ interval: start, ...one })));
    const { ended, state } = measure(WEEKLY, [WEEKLY], [], { beginning: null, learned: null, readings, usage, through: now, isOver: true }, now);
    assert.equal(state.present, null);
    return ended.map(({ period }) => period);
  }

  test("ends with it, at its last reading and with all of its work", () => {
    const goes = MONDAY + WEEK + 5 * HOUR;
    const periods = endedAt(told({ from: MONDAY, to: goes + DAY, weeks: [{ start: MONDAY }, { start: MONDAY + WEEK }], work: steady("a", 5 / 12) }), goes);
    assert.deepEqual(periods.map(({ start, end, divided }) => [start, end, divided]), [[MONDAY, MONDAY + WEEK, 84], [MONDAY + WEEK, goes, 2]]);
    for (const period of periods) close(total(period), period.divided);
    close(periods[1]!.charges.reduce((sum, { work }) => sum + work, 0), (5 / 12) * 60);
  });

  test("adds no period when nobody has used it since its last one", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + WEEK, weeks: [{ start: MONDAY }], work: steady("a", 5 / 12) });
    for (const later of [0, HOUR]) assert.deepEqual(endedAt(recorded, MONDAY + WEEK + later).map(({ end }) => end), [MONDAY + WEEK]);
  });
});

suite("a forecast", () => {
  const twoWeeks = told({
    from: MONDAY,
    to: MONDAY + WEEK + 30 * HOUR,
    weeks: [{ start: MONDAY }, { start: MONDAY + WEEK }],
    // Half a percent an hour in the first week, and nothing at first in the second.
    work: (start) => (start < MONDAY + WEEK ? [used("a", 5 / 12)] : start < MONDAY + WEEK + 20 * HOUR ? [] : [used("b", 20 / 12)]),
  });

  test("takes the paces of the period before during the first day, and its own after that", () => {
    const early = landing(at(twoWeeks, MONDAY + WEEK + 10 * HOUR))!;
    close(early.pool.forecast, (0.5 * (WEEK - 10 * HOUR)) / HOUR, 1);
    const later = landing(at(twoWeeks, MONDAY + WEEK + 30 * HOUR))!;
    close(later.pool.pace * HOUR, 20 / 30, 0.05);
    const alone = (hours: number): Courses | null => ((state) => coursesOf(state, sumsOf(present(state).charges, everything), null, everything))(at(twoWeeks, MONDAY + WEEK + hours * HOUR));
    assert.deepEqual([alone(23), alone(24)!.budgets.size], [null, 1], "without a week before there is none until a day was measured");
  });

  test("adds up the budgets and outside use, each at its own pace", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 10 / 12), used("b", 5 / 12)], outside: (start) => (start === MONDAY + 40 * HOUR ? 4 : 0) });
    const state = at(recorded, MONDAY + 2 * DAY);
    const forecast = landing(state, ({ session }) => session ?? "none")!;
    const outside = present(state).outside!;
    close(forecast.pool.forecast, forecast.budgets.get("a")!.forecast + forecast.budgets.get("b")!.forecast + (outside * WEEK) / (2 * DAY), 0.1);
    close(forecast.budgets.get("a")!.forecast, 2 * forecast.budgets.get("b")!.forecast);
    close(forecast.pool.used, state.used!);
  });

  test("a budget that is closed until the reset grows no further, and its own pace still says when that is", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 10 / 12), used("b", 5 / 12)] });
    const state = at(recorded, MONDAY + 2 * DAY);
    const forecast = forecastOf(bySession(state), (budget) => (budget === "a" ? 60 : 10));
    const [a, b] = [forecast.budgets.get("a")!, forecast.budgets.get("b")!];
    close(a.heading, 3.5 * a.used, 0.1);
    assert.equal(a.forecast, 60);
    assert.equal(b.forecast, b.used, "it has used more than its share already");
    close(forecast.pool.forecast, 60 + b.used + forecast.pool.used - a.used - b.used, 1);
    close(reaches(a, 60, forecast)!, MONDAY + 60 * HOUR, INTERVAL);
  });

  test("a pool reaches a level later when one of its budgets closes on the way, or never", () => {
    const recorded = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: () => [used("a", 10 / 12), used("b", 5 / 12)] });
    const state = at(recorded, MONDAY + 2 * DAY); // "a" uses a percent an hour, and "b" half of one
    const reached = (closes: (budget: string) => number, level = 90): number | null => {
      const found = poolReaches(forecastOf(bySession(state), closes), level);
      return found === null ? null : (found - MONDAY) / HOUR;
    };
    close(reached(() => Infinity)!, 60, 1);
    close(reached((budget) => (budget === "a" ? 50 : Infinity))!, 80, 1);
    assert.equal(reached((budget) => (budget === "a" ? 50 : 30)), null);
    assert.equal(reached(() => Infinity, 70), null, "it has happened");
  });

  test("says when a course reaches a level, and only when that is ahead and before the reset", () => {
    const window = { from: MONDAY, resetsAt: MONDAY + WEEK, promotion: null };
    const course = { used: 40, pace: 1 / HOUR };
    assert.equal(reaches(course, 90, window), MONDAY + 50 * HOUR);
    assert.equal(reaches(course, 40, window), null);
    assert.equal(reaches({ ...course, pace: 0.1 / HOUR }, 90, window), null);
    assert.equal(reaches(course, 90, { ...window, promotion: { factor: 2, until: MONDAY + 30 * HOUR } }), MONDAY + 40 * HOUR);
  });

  test("expects the drop back when a promotion ends before the reset", () => {
    const promotion = { factor: 2, until: MONDAY + 4 * DAY };
    const recorded = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], work: steady("a"), takes: () => 20 });
    const forecast = landing(at(recorded, MONDAY + 2 * DAY), everything, [promotion])!;
    close(forecast.pool.forecast, 24 + 24 + 72, 2);
  });
});
