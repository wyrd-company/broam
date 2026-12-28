import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { asked, CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { decide, gateOf } from "../decisions/decisions.ts";
import { standingOf, type Standing } from "../decisions/standing.ts";
import { History } from "../labels/labels.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { KnownAt } from "../pools/pools.ts";
import { HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { Store, type PaidBack } from "../store/store.ts";
import { Budgets, withLending, withNewBudget, withoutOne, withShares, type Budgeting, type There } from "./budgets.ts";
import { Counting, withPaid, type OpenWeek } from "./counting.ts";
import { UNASSIGNED } from "./division.ts";
import type { HeldFor } from "./waiting.ts";

const POOL = "claude/7d";
const THERE: There = { pools: new Map([[POOL, "Claude"]]), sources: new Set() };
const rounded = (parts: ReadonlyMap<string, number>): Record<string, number> => Object.fromEntries([...parts].map(([id, part]) => [id, Math.round(part * 100) / 100]));

suite("each interval of a week is counted once", () => {
  let store: Store;
  let budgets: Budgets;
  let counting: Counting;
  /** What each owner used in each interval, and what was used from outside by then. */
  let used: { readonly interval: Seconds; readonly owner: string; readonly percent: number; readonly outside?: number }[];
  let held: readonly HeldFor[];
  let now: Seconds;
  let changes: number;
  /** What an override paid. Nobody can give one yet. */
  let overridden: readonly PaidBack[];
  /** Whom a session's work was for, as far as was known at a time. */
  let ownerAt: (session: string | null, time: Seconds) => string | null;

  let knownAt: KnownAt;

  beforeEach(() => {
    [store, used, held, now, changes, overridden] = [new Store(null), [], [], MONDAY, 0, []];
    budgets = new Budgets(store);
    ownerAt = (session) => session;
    knownAt = (time) => ({ whoseOf: ({ session }) => ({ workspace: "box", thread: session }), apart: () => "", purposeOf: ({ session }) => ({ owner: ownerAt(session, time), "work-type": null, operator: null }) });
    counting = new Counting(store, { budgets, held: () => held });
  });
  const change = (made: (before: Budgeting) => Parameters<Budgets["settingsFor"]>[0]): void => {
    const id = `change-${++changes}`;
    store.changeSettings(budgets.settingsFor(made(budgets.now())), id);
    store.addChange({ id, action: "", at: now, by: { issuer: "", subject: "", name: null }, setsLimit: true, answer: {}, replaced: null });
  };
  const budget = (owner: string, share: number): void => change((before) => withNewBudget(before, { name: owner, owner, product: null, share, covers: [] }, THERE));
  const share = (owner: string, percent: number): void => change((before) => withShares(before, [{ target: { kind: "budget", budget: owner }, pool: null, share: percent }], THERE));

  /** The week as it stood at a time. */
  const period = (to: Seconds, start = MONDAY): MeasuredPeriod => {
    const charges = used.filter(({ interval, percent }) => interval >= start && interval < to && percent > 0).map(({ interval, owner, percent }): Charge => ({ interval, workspace: "box", client: "box", session: owner, model: null, work: percent, percent }));
    const outside = Math.max(0, ...used.filter(({ interval }) => interval >= start && interval < to).map((one) => one.outside ?? 0));
    return { start, end: null, resetsAt: start + WEEK, from: start, to, divided: charges.reduce((sum, { percent }) => sum + percent, outside), before: 0, outside, charges, workPerPercent: 1 };
  };
  const week = (start = MONDAY, end: Seconds | null = null): OpenWeek => ({ start, from: start, end, asOf: (to) => ({ period: period(to, start), used: period(to, start).divided, limits: [CLAUDE] }), before: () => [] });
  /** Threads of a budget that are held. Each is expected to use half a percent. */
  const waits = (owner: string, count: number): HeldFor[] => Array.from({ length: count }, (_, index) => ({ workspace: "box", thread: `${owner}-${index}`, provider: "claude", model: null, goesOn: true, label: { owner: { value: owner, from: "thread" }, "work-type": { value: null, from: null }, operator: { value: null, from: null } } }));
  /** Has everything counted until a time. */
  const count = (to: Seconds, weeks: readonly OpenWeek[] = [week()]): void => counting.counter(CLAUDE, knownAt, [])?.count(weeks, to);
  /** Has owners bring their use to some figures in the interval that ends at a time. */
  const use = (to: Seconds, figures: Record<string, number>, outside?: number): void => {
    for (const [owner, percent] of Object.entries(figures)) used.push({ interval: to - INTERVAL, owner, percent: percent - used.reduce((sum, one) => (one.owner === owner ? sum + one.percent : sum), 0), ...(outside === undefined ? {} : { outside }) });
  };
  const parts = (): Record<string, number> => rounded(counting.noted(CLAUDE, period(now)).parts);
  /** Where everything stands at a time. */
  const stands = (to: Seconds): Standing => {
    const present = period(to);
    const noted = counting.noted(CLAUDE, present);
    const charges = withPaid(present.charges, [...noted.paid, ...overridden]);
    const pool = { id: POOL, limit: CLAUDE, latest: null, previous: null, endedAt: null, firstReadAt: null, charges, noted, before: () => [], state: { status: "begun", used: present.divided, estimated: false, readAt: to, notDivided: 0, present: { ...present, charges } } } as const;
    return standingOf({ measured: { at: to, through: to, pools: [pool], models: [], accountsLeftOut: [] }, limitedSince: budgets.limitedSince(), division: budgets.now().division, history: new History([...new Set(used.map(({ owner }) => owner))].map((owner) => ({ kind: "said", workspace: "box", thread: owner, part: "owner", value: owner, at: 0 }))), whoseOf: ({ session }) => ({ workspace: "box", thread: session }), going: { held: [], claims: [] }, expected: () => new Map(), borrowers: new Map(), corrections: [] });
  };
  const lends = (stand: Standing): number => stand.pools.get(POOL)!.lending!.can;
  const slice = (stand: Standing, id: string) => stand.pools.get(POOL)!.slices.get(id)!;

  test("the worked week of the design, step by step", () => {
    change((before) => withNewBudget(before, { name: "Storefront", owner: "storefront", product: null, share: 50, covers: [] }, THERE));
    change((before) => withNewBudget(before, { name: "Checkout", owner: "storefront/checkout", product: null, share: 30, covers: [] }, THERE));
    budget("billing", 20);
    const [checkout, own, billing] = ["storefront/checkout", "storefront", "billing"];
    const gate = (stand: Standing, id: string): string => gateOf(stand, id, POOL).state;

    // 1. Half the week has passed. Storefront lends 2, Billing 2 and Unassigned 1, and Checkout opens.
    const half = MONDAY + 84 * HOUR;
    use(half, { [checkout]: 30, [own]: 6, [billing]: 6, [UNASSIGNED]: 8 });
    let stand = stands(half);
    close(lends(stand), 5);
    assert.deepEqual([gate(stand, checkout), decide(stand, asked(checkout), []).loans], ["open", { [POOL]: 0.5 }]);
    // When it has borrowed that, it closes, and reopens about 92 hours into the week.
    now = half;
    use(now, { [checkout]: 35 });
    count(now);
    assert.deepEqual(parts(), { [own]: 2, [billing]: 2, [UNASSIGNED]: 1 });
    stand = stands(now);
    const { reopens } = gateOf(stand, checkout, POOL);
    assert.deepEqual([gate(stand, checkout), reopens!.about], ["closed", true]);
    close((Date.parse(reopens!.at) / 1000 - MONDAY) / HOUR, 92, 0.2);

    // 2. Three quarters have passed. Billing works faster and lends less, and 2.5 more can be borrowed.
    now = MONDAY + 126 * HOUR;
    use(now, { [own]: 9, [billing]: 14, [UNASSIGNED]: 12 });
    stand = stands(now);
    close(lends(stand), 2.5);
    assert.equal(gate(stand, checkout), "open");
    use(now, { [checkout]: 37.5 });
    count(now);
    assert.deepEqual(parts(), { [own]: 3.5, [billing]: 2.25, [UNASSIGNED]: 1.75 });

    // 3. Nine tenths have passed, and with 3 from outside the pool is down to its reserve. Billing lent 2.25, and that is its allowance.
    now = MONDAY + 151 * HOUR + 10 * MINUTE;
    use(now, { [own]: 15, [billing]: 17.5, [UNASSIGNED]: 17 }, 3);
    count(now);
    stand = stands(now);
    assert.deepEqual([checkout, own, billing, UNASSIGNED].map((id) => gate(stand, id)), ["closed", "open", "open", "open"]);
    close(slice(stand, billing).back, 2.25);
    now += INTERVAL;
    use(now, { [billing]: 19.75 });
    count(now);
    stand = stands(now);
    const pool = stand.pools.get(POOL)!;
    close(pool.used!, 92.25);
    close(pool.reserveLeft!, 7.75);
    close(slice(stand, billing).used, 19.75);
    close(slice(stand, billing).ordinary, 17.5);
    assert.deepEqual([gate(stand, billing), slice(stand, billing).shown.used, slice(stand, billing).shown.lent], ["closed", 19.8, 2.3]);

    // 4. An override pays 3 of Checkout's. It is no ordinary use, so the loan stays what it was.
    use((now += INTERVAL), { [checkout]: 40.5 });
    overridden = [{ interval: now - INTERVAL, client: "box", session: checkout, model: null, budget: checkout, kind: "override", allowance: "override-1", percent: 3 }];
    stand = stands(now);
    close(stand.pools.get(POOL)!.used!, 95.25);
    close(stand.pools.get(POOL)!.reserveLeft!, 4.75);
    assert.deepEqual([slice(stand, checkout).shown.used, slice(stand, checkout).ordinary, slice(stand, checkout).shown.borrowed], [40.5, 37.5, 7.5]);

    // 5. A person raises Checkout to 35%, out of Storefront's own slice. The loan is 2.5 now, and Billing has had back more than its part of that.
    share(checkout, 35);
    stand = stands(now);
    const lent = slice(stand, checkout).shown;
    assert.deepEqual([lent.borrowed, lent.from.map((one) => [one.budget, one.lent])], [2.5, [[own, 1.2], [billing, 0.7], [UNASSIGNED, 0.6]]]);
    assert.equal(slice(stand, billing).back, 0);
  });

  test("what the loans grow by is lent by those that can lend at that moment, and by nobody when none can", () => {
    budget("a", 20);
    budget("b", 20);
    use(MONDAY + HOUR, { a: 5, b: 1 });
    // On the first day nobody can lend, and A goes past its share.
    use(MONDAY + 20 * HOUR, { a: 23 });
    now = MONDAY + 48 * HOUR;
    count(now);
    assert.deepEqual(parts(), {});
    held = waits("b", 60);
    use(now + INTERVAL, { a: 24 });
    count((now += INTERVAL));
    assert.deepEqual(parts(), { [UNASSIGNED]: 1 }, "all that B has left is waited for");
    held = [];
    use(now + INTERVAL, { a: 25, [UNASSIGNED]: 45 });
    count((now += INTERVAL));
    assert.deepEqual(parts(), { [UNASSIGNED]: 1, b: 1 }, "Unassigned's pace takes it past its own share by now");
    change((before) => withLending(before, "b", false));
    use(now + INTERVAL, { a: 26 });
    count((now += INTERVAL));
    assert.deepEqual(parts(), { [UNASSIGNED]: 1, b: 1 });
    // A shorter share makes the loan grow as well, at the next interval.
    change((before) => withLending(before, "b", true));
    share("a", 19);
    assert.deepEqual(parts(), { [UNASSIGNED]: 1, b: 1 });
    count((now += INTERVAL));
    assert.deepEqual(parts(), { [UNASSIGNED]: 1, b: 2 });
    // The use of a budget that is gone is its product's or Unassigned's, and so is what it lent.
    change((before) => withoutOne(before, "b"));
    assert.deepEqual(slice(stands(now), "a").shown.from.map((one) => one.budget), [UNASSIGNED]);
  });

  test("counting begins once somebody has set a limit, and ends when that is put back", () => {
    use(MONDAY + 48 * HOUR, { a: 25 });
    count(MONDAY + 50 * HOUR);
    assert.deepEqual(store.counted(CLAUDE), []);
    now = MONDAY + 50 * HOUR + MINUTE;
    budget("a", 20);
    count(MONDAY + 50 * HOUR + 2 * INTERVAL);
    // What was borrowed by then was lent by whoever could lend when the share was set.
    assert.deepEqual(store.counted(CLAUDE).map(({ interval, loans }) => [interval - MONDAY, loans]), [[50 * HOUR, 5], [50 * HOUR + INTERVAL, 5]]);
    now += 2 * INTERVAL;
    assert.deepEqual(parts(), { [UNASSIGNED]: 5 });
    store.putBack({ ...store.change("change-1")!, replaced: [] }, "undo");
    count(now + INTERVAL);
    assert.deepEqual(store.counted(CLAUDE), []);
  });

  test("what an allowance paid stays paid when the charge is less later, and moves with the charge", () => {
    const rows = [{ interval: MONDAY, client: "box", session: "s", model: null, budget: "b", kind: "returning", allowance: null, percent: 2 }] as const;
    const charge = { interval: MONDAY, workspace: "box", client: "box", session: "s", model: null, work: 1, percent: 1.5 };
    assert.deepEqual(withPaid([charge, { ...charge, interval: MONDAY + INTERVAL }, { ...charge, session: "other" }], rows).map((one: Charge) => one.paid), [1.5, undefined, undefined]);
  });

  test("two lenders that come back in one interval get no more than is left of the reserve, each in proportion", () => {
    budget("a", 30);
    budget("b", 20);
    budget("c", 20);
    now = MONDAY + 100 * HOUR;
    use(now, { a: 30, b: 2, c: 2 });
    count(now);
    use(now + INTERVAL, { a: 38 }, 57);
    count((now += INTERVAL));
    // 1 is left of the reserve when both of them come back at once, with 2 and 1 points.
    use(now + INTERVAL, { b: 4, c: 3 });
    count((now += INTERVAL));
    const back = rounded(counting.noted(CLAUDE, period(now)).back);
    assert.deepEqual(back, { b: 0.67, c: 0.33 });
    close(slice(stands(now), "b").ordinary, 4 - 2 / 3);
  });

  test("a lender that comes back with more than it lent pays the rest from its share, and only what is past that is a loan", () => {
    budget("a", 30);
    budget("b", 20);
    now = MONDAY + 100 * HOUR;
    use(now, { a: 30, b: 2 });
    count(now);
    use(now + INTERVAL, { a: 31, b: 10 }, 49);
    count((now += INTERVAL));
    const lent = counting.noted(CLAUDE, period(now)).parts.get("b")!;
    // It has 10 left, and uses 12.
    use(now + INTERVAL, { b: 22 });
    count((now += INTERVAL));
    close(counting.noted(CLAUDE, period(now)).back.get("b")!, lent);
    close(store.counted(CLAUDE).at(-1)!.loans, 1 + 2 - lent);
  });

  test("what was said of a thread after a week's end changes nothing about that week", () => {
    budget("a", 20);
    budget("b", 20);
    use(MONDAY + 40 * HOUR, { a: 21, b: 1 });
    const end = MONDAY + 41 * HOUR;
    ownerAt = (session, time) => (time <= end ? session : "b");
    count(MONDAY + 42 * HOUR, [week(MONDAY, end)]);
    assert.deepEqual(store.counted(CLAUDE).at(-1)!.loans, 1);
    ownerAt = () => "b";
    store.uncountFrom(CLAUDE, 0);
    count(MONDAY + 42 * HOUR, [week(MONDAY, end)]);
    assert.deepEqual(store.counted(CLAUDE).at(-1)!.loans, 2, "only what was known by the end of each interval counts");
  });

  suite("whenever that happens", () => {
    /** Some days in which a budget borrows in many small steps, with a lender that comes back at the end. */
    const story = (): void => {
      budget("a", 20);
      budget("b", 25);
      budget("c", 15);
      let state = 5;
      const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
      const level: Record<string, number> = { a: 12, b: 2, c: 2 };
      for (let to = MONDAY + 30 * HOUR; to <= MONDAY + 36 * HOUR; to += INTERVAL) {
        level["a"]! += random() * 0.4;
        level["b"]! += random() * 0.1;
        level["c"]! += random() * 0.2;
        use(to, { ...level }, to > MONDAY + 34 * HOUR ? 56 : 0);
      }
    };
    const all = (): unknown => [store.counted(CLAUDE).map(({ lent, ...one }) => ({ ...one, lent: [...lent] })), store.paidBack(CLAUDE)];

    test("one at a time, many at once and repeated give the same", () => {
      story();
      for (let to = MONDAY + 24 * HOUR; to <= MONDAY + 36 * HOUR; to += INTERVAL) {
        count(to);
        count(to);
      }
      const steady = all();
      assert.ok(store.paidBack(CLAUDE).length > 0 && store.counted(CLAUDE).some(({ lent }) => lent.size > 1), "somebody lent and somebody came back");
      store.uncountFrom(CLAUDE, 0);
      for (let to = MONDAY + 24 * HOUR; to <= MONDAY + 36 * HOUR; to += 7 * INTERVAL) count(to);
      count(MONDAY + 36 * HOUR);
      assert.deepEqual(all(), steady);
    });

    test("intervals that turn out to be another week's are counted again there, as if it had been known from the first", () => {
      const first = MONDAY - 3 * 24 * HOUR;
      now = first;
      story();
      // For six hours nobody could read that a new week had begun on Monday.
      const known = [week(first, MONDAY), week()];
      count(MONDAY + 36 * HOUR, [week(first)]);
      assert.ok(store.counted(CLAUDE).every(({ start }) => start === first));
      assert.deepEqual(counting.noted(CLAUDE, { start: MONDAY, from: MONDAY }).parts, new Map(), "nothing of the old week counts in the new one before that");
      count(MONDAY + 36 * HOUR, known);
      const moved = all();
      store.uncountFrom(CLAUDE, 0);
      for (let to = first + 24 * HOUR; to <= MONDAY + 36 * HOUR; to += INTERVAL) count(to, to <= MONDAY ? [week(first)] : known);
      assert.deepEqual(all(), moved);
      assert.deepEqual([...new Set(store.counted(CLAUDE).map(({ start }) => start))], [first, MONDAY]);
      // The week before keeps its own.
      assert.equal(counting.noted(CLAUDE, { start: first, from: first }).parts.size, 0);
      assert.ok(counting.noted(CLAUDE, { start: MONDAY, from: MONDAY }).parts.size > 0);
    });
  });
});

test("what was written down for the intervals of a week goes when the week is settled, and what came after it stays", () => {
  const store = new Store(null);
  const paid = { client: null, session: "s", model: null, budget: "a", kind: "returning" as const, allowance: null, percent: 1 };
  for (const [interval, start] of [[MONDAY - HOUR, MONDAY - WEEK], [MONDAY, MONDAY]] as const) store.keepCounted(CLAUDE, { interval, start, from: start, used: 1, loans: 1, lent: new Map([["a", 1]]) }, [{ interval, ...paid }]);
  store.settle(CLAUDE, { isConfirmed: true, next: null, learned: null, period: { start: MONDAY - WEEK, end: MONDAY, resetsAt: MONDAY, from: MONDAY - WEEK, to: MONDAY, divided: 5, before: 0, outside: 0, workPerPercent: 1, charges: [] } }, () => ({ owner: null, "work-type": null, operator: null }));
  assert.deepEqual([store.counted(CLAUDE), store.paidBack(CLAUDE)], [[{ interval: MONDAY, start: MONDAY, from: MONDAY, used: 1, loans: 1, lent: new Map([["a", 1]]) }], [{ interval: MONDAY, ...paid }]]);
});
