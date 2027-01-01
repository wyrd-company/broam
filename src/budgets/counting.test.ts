import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { asked, CLAUDE } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Release } from "../allowances/releases.ts";
import { decide, gateOf } from "../decisions/decisions.ts";
import { standingOf, type Standing } from "../decisions/standing.ts";
import type { Amount } from "../interface/http-api.generated.ts";
import { History } from "../labels/labels.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { KnownAt } from "../pools/pools.ts";
import { HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { EXPECTED_RESET, Store } from "../store/store.ts";
import type { StoredRunSpan } from "../turns/types.ts";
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
  let runSpans: StoredRunSpan[];
  let releases: Release[];
  let now: Seconds;
  let changes: number;
  /** Whom a session's work was for, as far as was known at a time. */
  let ownerAt: (session: string | null, time: Seconds) => string | null;
  let parents: Map<string, string>;

  let knownAt: KnownAt;

  beforeEach(() => {
    [store, used, held, runSpans, now, changes, parents] = [new Store(null), [], [], [], MONDAY, 0, new Map()];
    budgets = new Budgets(store);
    ownerAt = (session) => session;
    knownAt = (time) => ({
      whoseOf: ({ session }) => ({ workspace: "box", thread: session }),
      apart: () => "",
      purposeOf: ({ session }) => ({ owner: ownerAt(session, time), "work-type": null, operator: null }),
      ancestorsOf: (_workspace, thread) => {
        const chain = [thread];
        for (let id = parents.get(thread); id !== undefined && !chain.includes(id); id = parents.get(id)) chain.push(id);
        return chain;
      },
    });
    releases = [];
    counting = new Counting(store, { budgets, held: () => held, runSpans: () => runSpans, releases: () => releases });
  });
  const grant = (thread: string, amount: Amount, at = now, start = MONDAY): string =>
    store.addOverride({
      changeId: `press-${++changes}`, workspace: "box", thread, provider: "claude", model: "claude-opus-5-6", amount, at,
      by: { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" },
      pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: start, until: start + WEEK }],
    }).id;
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
  const week = (start = MONDAY, end: Seconds | null = null, prevEnd: Seconds = 0): OpenWeek => ({ start, from: start, end, prevEnd, resetsAt: start + WEEK, asOf: (to) => ({ period: period(to, start), used: period(to, start).divided, limits: [CLAUDE] }), outerEndAt: () => 0, before: () => [] });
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
    const charges = withPaid(present.charges, noted.paid);
    const pool = { id: POOL, limit: CLAUDE, latest: null, previous: null, endedAt: null, prevEnd: 0, firstReadAt: null, charges, noted, before: () => [], state: { status: "begun", used: present.divided, estimated: false, readAt: to, notDivided: 0, present: { ...present, charges } } } as const;
    return standingOf({ measured: { at: to, through: to, pools: [pool], models: [], accountsLeftOut: [], unread: [] }, limitedSince: budgets.limitedSince(), division: budgets.now().division, history: new History([...new Set(used.map(({ owner }) => owner))].map((owner) => ({ kind: "said", workspace: "box", thread: owner, part: "owner", value: owner, at: 0 }))), whoseOf: ({ session }) => ({ workspace: "box", thread: session }), going: { held: [], claims: [] }, expected: () => new Map(), borrowers: new Map(), announcements: store.expectedResets(), overrides: store.overrides(), corrections: [] });
  };
  const lends = (stand: Standing): number => stand.pools.get(POOL)!.lending!.can;
  const slice = (stand: Standing, id: string) => stand.pools.get(POOL)!.slices.get(id)!;

  test("a lender can reclaim its remaining share after an announced reset never comes", () => {
    budget("a", 40);
    budget("b", 30);
    now = MONDAY + 96 * HOUR;
    use(now, { a: 40, b: 19, [UNASSIGNED]: 13 });
    count(now);
    assert.equal(lends(stands(now)), 0);
    const entry = { account: CLAUDE.account, week: MONDAY, expectedAt: now + HOUR, by: "Ana", missedAt: null };
    store.changeSettings(new Map([[EXPECTED_RESET(POOL), entry]]), "enter", now);
    close(lends(stands(now)), 17.3, 0.05);
    assert.deepEqual(decide(stands(now), asked("a"), []).loans, { [POOL]: 0.5 });
    now += INTERVAL;
    use(now, { a: 50 });
    count(now);
    const lent = parts();
    assert.deepEqual(lent, { b: 6.11, [UNASSIGNED]: 3.89 });
    assert.equal(stands(now).pools.get(POOL)!.reserveLeft, 10);

    // The announcement is removed at the boundary, then restored, then missed. A delayed count must agree.
    store.changeSettings(new Map([[EXPECTED_RESET(POOL), null]]), "remove", now);
    store.changeSettings(new Map([[EXPECTED_RESET(POOL), entry]]), "restore", now + INTERVAL);
    now = entry.expectedAt + 2 * HOUR;
    store.resolveExpectedReset(POOL, { ...entry, missedAt: now });
    use(now, { b: 27 });
    count(now);
    assert.deepEqual(parts(), lent);
    const reached = stands(now);
    assert.equal(reached.pools.get(POOL)!.reserveLeft, 10);
    assert.equal(slice(reached, "b").back, 3);
    assert.deepEqual(decide(reached, asked("b"), []).reasons, []);
    now += INTERVAL;
    use(now, { b: 30 });
    count(now);
    assert.equal(counting.noted(CLAUDE, period(now)).back.get("b"), 3);
    assert.equal(stands(now).pools.get(POOL)!.reserveLeft, 7);
    assert.equal(slice(stands(now), "b").back, 0);
    const paid = store.paidBack(CLAUDE);
    store.uncountFrom(CLAUDE, entry.expectedAt - HOUR);
    counting = new Counting(store, { budgets, held: () => [] });
    count(now);
    assert.deepEqual(parts(), lent);
    assert.deepEqual(store.paidBack(CLAUDE), paid);
  });

  test("a late count uses only the entry in force in that week before each interval ended", () => {
    budget("a", 40);
    budget("b", 30);
    const start = MONDAY + HOUR;
    const first = start + 96 * HOUR;
    const entry = { account: CLAUDE.account, week: start, expectedAt: first + HOUR, by: "Ana", missedAt: null };
    const record = (at: Seconds, value: typeof entry | null) => store.changeSettings(new Map([[EXPECTED_RESET(POOL), value]]), "edit", at);
    record(MONDAY, { ...entry, week: MONDAY });
    use(first, { a: 41, b: 19, [UNASSIGNED]: 13 });
    record(first, entry);
    use(first + INTERVAL, { a: 42 });
    record(first + INTERVAL, null);
    use(first + 2 * INTERVAL, { a: 43 });
    record(first + 2 * INTERVAL, entry);
    use(entry.expectedAt, { a: 44 });
    use(entry.expectedAt + 2 * HOUR, { a: 45 });
    now = entry.expectedAt + 3 * HOUR;
    count(now, [week(start, null, start)]);
    const loans = store.counted(CLAUDE).filter(({ interval }) => used.some((one) => one.interval === interval));
    assert.deepEqual(loans.map(({ loans, lent }) => [loans, lent.has("b")]), [[1, false], [2, true], [3, false], [4, true], [5, false]]);
  });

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
    grant(checkout, 3, now);
    use((now += INTERVAL), { [checkout]: 40.5 });
    count(now);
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
      const known = [week(first, MONDAY, 0), week(MONDAY, null, MONDAY)];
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

  test("an override and a returning lender in one interval: override draws first, lender gets what reserve is left, rest from its share", () => {
    budget("a", 30);
    budget("b", 60);
    now = MONDAY + 100 * HOUR;
    use(now, { a: 30, b: 10 });
    count(now);
    // Unassigned has 0% share, so b lends all 8% that a borrows; outside use puts the pool at 90% (down to its 10% reserve).
    use((now += INTERVAL), { a: 38 }, 42);
    count(now);
    const id = grant("a", 8, now);
    // In the same interval, a uses 8 under its override and b (a returning lender) uses 3.
    use((now += INTERVAL), { a: 46, b: 13 });
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.overrideUsed.get(id)!, 8);
    // Reserve was 10; override drew 8, leaving 2 for b's returning lender allowance; b's 3rd point comes from its share.
    close(noted.back.get("b")!, 2);
    close(noted.drawn, 10);
    const stand = stands(now);
    close(stand.pools.get(POOL)!.reserveLeft!, 0);
    close(slice(stand, "b").ordinary, 11);
    close(slice(stand, "b").used, 13);
  });

  const release = (id: string, to: Release["to"], amount: number, at: Seconds, endedAt: Seconds | null = null): Release => ({ id, item: "ready-1", to, limit: CLAUDE, amount, at, endedAt, idleSince: null, hasRun: true, launch: "launch-1" });
  const paidBy = (): [string, string | null, number][] => store.paidBack(CLAUDE).map(({ kind, allowance, percent }) => [kind, allowance, Math.round(percent * 100) / 100]);

  test("a ready release beside an override: the override pays first, then the release, and only then the share, and the reserve is not touched by it", () => {
    budget("a", 20);
    const at = MONDAY + 30 * HOUR;
    use(at, { a: 20 });
    count(at);
    now = at;
    grant("a", 1);
    releases = [release("release-1", { owner: "a" }, 2, at), release("release-2", { owner: "b" }, 2, at)];
    use(at + INTERVAL, { a: 22.5 });
    count(at + INTERVAL);
    assert.deepEqual(paidBy(), [["override", "override-1", 1], ["release", "release-1", 1.5]]);
    assert.equal(counting.noted(CLAUDE, period(at + INTERVAL)).drawn, 1);
    // It has half a point left, and the rest is a loan.
    use(at + 2 * INTERVAL, { a: 24 });
    count(at + 2 * INTERVAL);
    assert.deepEqual(paidBy().at(-1), ["release", "release-1", 0.5]);
    const { used: all, ordinary } = slice(stands(at + 2 * INTERVAL), "a");
    close(all, 24);
    close(ordinary, 21);
  });

  test("a release pays for its work alone, from the interval in which it was made to the one in which it ended, whenever that is counted", () => {
    budget("a", 20);
    const at = MONDAY + 30 * HOUR;
    parents.set("child", "root");
    const story = (): void => {
      releases = [
        release("one", { owner: "a" }, 9, at + INTERVAL + 60, at + 2 * INTERVAL + 60),
        release("two", { roots: [{ workspace: "box", thread: "root", since: at + INTERVAL }] }, 9, at),
      ];
    };
    for (let step = 1; step <= 4; step++) use(at + step * INTERVAL, { a: step, child: step });
    story();
    for (let step = 0; step <= 4; step++) count(at + step * INTERVAL);
    // The first is made in the second interval and ends in the third. The second is for the thread that began in the second, and those that it started.
    assert.deepEqual(paidBy(), [["release", "one", 1], ["release", "two", 1], ["release", "one", 1], ["release", "two", 1], ["release", "two", 1]]);
    const steady = paidBy();
    store.uncountFrom(CLAUDE, 0);
    count(at + 4 * INTERVAL);
    assert.deepEqual(paidBy(), steady);
  });

  test("an override larger than the reserve pays in full and leaves 0 of the reserve", () => {
    budget("a", 30);
    now = MONDAY + 2 * HOUR;
    use(now, { a: 30 });
    count(now);
    const id = grant("a", 15, now);
    use((now += INTERVAL), { a: 42 }, 50);
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.overrideUsed.get(id)!, 12);
    close(noted.drawn, 12);
    const stand = stands(now);
    close(stand.pools.get(POOL)!.reserveLeft!, 0);
    close(slice(stand, "a").ordinary, 30);
    close(slice(stand, "a").used, 42);
    // 3% of the 15% override still remains.
    close(stand.overrides[0]!.pools.get(POOL)!.left, 3);
  });

  test("an ended override stays ended when its threads are charged less in a later interval, and its budget gets the difference back", () => {
    budget("a", 20);
    now = MONDAY + 2 * HOUR;
    use(now, { a: 20 });
    count(now);
    const id = grant("a", 2, now);
    // In interval 1, thread "a" is charged 2% — exhausting the 2% override.
    const i1 = now;
    used.push({ interval: i1, owner: "a", percent: 2 });
    now += INTERVAL;
    count(now);
    close(counting.noted(CLAUDE, period(now)).overrideUsed.get(id)!, 2);
    assert.equal(stands(now).overrides.length, 0, "override is used up");

    // In interval 2, the period's division changes so interval 1's charge is now only 1.5%, and interval 2 charges 1%.
    used[used.length - 1] = { interval: i1, owner: "a", percent: 1.5 };
    used.push({ interval: now, owner: "a", percent: 1 });
    now += INTERVAL;
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.overrideUsed.get(id)!, 2);
    close(noted.drawn, 2);
    const stand = stands(now);
    assert.equal(stand.overrides.length, 0, "an override that has ended stays ended");
    // Interval 1 had 1.5% charged (all paid by override), interval 2 had 1% charged (not paid by override).
    close(slice(stand, "a").used, 22.5);
    close(slice(stand, "a").ordinary, 21);
  });

  test("an override covers a thread and its descendants, stacks with a second grant, and ends when withdrawn", () => {
    budget("a", 20);
    now = MONDAY + 2 * HOUR;
    parents.set("child", "a");
    parents.set("grandchild", "child");
    ownerAt = () => "a";
    use(now, { a: 20 });
    count(now);
    const first = grant("a", 1, now);
    const second = grant("a", 3, now + 1);
    used.push({ interval: now, owner: "child", percent: 1.5 }, { interval: now, owner: "grandchild", percent: 1 });
    now += INTERVAL;
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.overrideUsed.get(first)!, 1);
    close(noted.overrideUsed.get(second)!, 1.5);
    assert.equal(stands(now).overrides.length, 1);
    close(stands(now).overrides[0]!.pools.get(POOL)!.left, 1.5);

    // Withdraw the second override mid-interval: what ran in the interval before withdrawal is paid, nothing after.
    store.withdrawOverride(second, now + 60);
    used.push({ interval: now, owner: "child", percent: 0.5 });
    now += INTERVAL;
    used.push({ interval: now, owner: "child", percent: 2 });
    now += INTERVAL;
    count(now);
    close(counting.noted(CLAUDE, period(now)).overrideUsed.get(second)!, 2);
    assert.equal(stands(now).overrides.length, 0);
  });

  test("a pass that catches up late counts each interval by the overrides known by its end: later grants do not back-pay, and withdrawn or used-up ones still pay while active", () => {
    budget("a", 20);
    budget("b", 20);
    budget("c", 20);
    now = MONDAY + 26 * HOUR;
    use(now, { a: 20, b: 20, c: 20 });
    count(now);
    const t0 = now;
    // b and c have overrides active before 14:00; b is withdrawn at 14:07, c runs out in 14:05..14:10.
    // a is granted only at 14:07, so it must not pay for 14:00..14:05 when counted late at 14:20.
    const ob = grant("b", 5, t0 - 10 * MINUTE);
    const oc = grant("c", 1.5, t0 - 10 * MINUTE);
    const oa = grant("a", 3, t0 + 7 * MINUTE);
    store.withdrawOverride(ob, t0 + 7 * MINUTE);
    for (let step = 0; step < 4; step++) {
      const iv = t0 + step * INTERVAL;
      if (step < 3) used.push({ interval: iv, owner: "a", percent: 1 }, { interval: iv, owner: "c", percent: 1 });
      used.push({ interval: iv, owner: "b", percent: 1 });
    }
    // Catch up all four intervals at once at 14:20.
    count(t0 + 4 * INTERVAL);
    const byAllowance = (id: string): { interval: Seconds; percent: number }[] =>
      store.paidBack(CLAUDE).filter((row) => row.kind === "override" && row.allowance === id).map(({ interval, percent }) => ({ interval, percent }));
    assert.deepEqual(byAllowance(oa), [{ interval: t0 + INTERVAL, percent: 1 }, { interval: t0 + 2 * INTERVAL, percent: 1 }], "grant at 14:07 does not pay for 14:00..14:05");
    assert.deepEqual(byAllowance(ob), [{ interval: t0, percent: 1 }, { interval: t0 + INTERVAL, percent: 1 }], "withdrawn override still pays for intervals while active, and nothing after");
    assert.deepEqual(byAllowance(oc), [{ interval: t0, percent: 1 }, { interval: t0 + INTERVAL, percent: 0.5 }], "used-up override pays until exhausted, and nothing after");
  });

  test("one charge paid by two overrides and a returning lender's allowance adds all payments when computing stored loans and lending parts", () => {
    budget("a", 30);
    budget("b", 60);
    now = MONDAY + 100 * HOUR;
    // b starts low so it is a lender; a borrows 4 from b (Unassigned has 0% share, so b lends all 4).
    use(now, { a: 30, b: 10 });
    count(now);
    use((now += INTERVAL), { a: 34 });
    count(now);
    // b comes back up to 56 (4 left in its 60 share), putting the pool at 90% (down to its 10% reserve).
    use((now += INTERVAL), { b: 56 });
    count(now);
    const before = store.counted(CLAUDE).at(-1)!;
    close(before.loans, 4);
    assert.deepEqual(parts(), { b: 4 });

    // Grant two stacked overrides (1% + 2% = 3%) on thread "b", then b incurs a single 12% charge.
    // The two overrides pay 3% first (leaving 7% of reserve and 9% remaining charge).
    // b's returning lender allowance pays all 4% it lent (leaving 5% ordinary charge).
    // b's ordinary use becomes 56 + 5 = 61 (1% over its 60% share), so loans grow from 4 to 5 — NOT 8 (which happens if the returning allowance overwrites the override payment).
    const first = grant("b", 1, now);
    const second = grant("b", 2, now + 1);
    use((now += INTERVAL), { b: 68 });
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.overrideUsed.get(first)!, 1);
    close(noted.overrideUsed.get(second)!, 2);
    close(noted.back.get("b")!, 4);
    close(noted.drawn, 7);
    const after = store.counted(CLAUDE).at(-1)!;
    close(after.loans, 5, 1e-6);
    assert.deepEqual(parts(), { b: 4 });
    const stand = stands(now);
    close(slice(stand, "b").used, 68);
    close(slice(stand, "b").ordinary, 61);
    // withPaid refuses charges that already carry a paid part so partial lists can never overwrite each other.
    const raw: Charge = { interval: now, workspace: "box", client: "box", session: "b", model: null, work: 12, percent: 12 };
    const oncePaid = withPaid([raw], [{ interval: now, client: "box", session: "b", model: null, budget: "b", kind: "override", allowance: first, percent: 1 }]);
    assert.throws(() => withPaid(oncePaid, [{ interval: now, client: "box", session: "b", model: null, budget: "b", kind: "returning", allowance: null, percent: 4 }]));
  });

  test("what a need question used is paid from the reserve by its run_span alone, keeping ordinary use unchanged even without worker history", () => {
    store.join({ workspace: "box", name: "box", address: "http://box", clients: ["box"], token: "tok", session: "sess" }, MONDAY);
    budget("a", 20);
    now = MONDAY + 2 * HOUR;
    use(now, { a: 20 });
    count(now);
    const need = store.addNeed({
      changeId: "ask-1", workspace: "box", thread: "a", heldRun: "r1", messageId: "m1",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: now, by: { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" },
    })!;
    // Only the hook-admitted run_span (carrying needNumber and needAdmittedAt) is present — markNeedRun/recordNeedAnswer have NOT run yet.
    runSpans.push({ workspace: "box", thread: "a", run: "ask-run-1", provider: "claude", kind: "asked", needNumber: need.number, needAdmittedAt: now + 5, beganAt: now + 5, endedAt: now + 15, beganMs: (now + 5) * 1000, endedMs: (now + 15) * 1000 });
    // An un-admitted question span on another thread (needAdmittedAt: null) must pay 0 from the reserve.
    runSpans.push({ workspace: "box", thread: "b", run: "ask-unadmitted", provider: "claude", kind: "asked", needNumber: need.number, needAdmittedAt: null, beganAt: now + 5, endedAt: now + 15, beganMs: (now + 5) * 1000, endedMs: (now + 15) * 1000 });
    // In this interval thread "a" uses 0.5% to answer the question (1 request).
    used.push({ interval: now, owner: "a", percent: 0.5 });
    now += INTERVAL;
    count(now);
    const noted = counting.noted(CLAUDE, period(now));
    close(noted.drawn, 0.5);
    const stand = stands(now);
    close(slice(stand, "a").used, 20.5);
    close(slice(stand, "a").ordinary, 20);
    close(stand.pools.get(POOL)!.reserveLeft!, 9.5);
  });
});

test("what was written down for the intervals of a week goes when the week is settled, and what came after it stays", () => {
  const store = new Store(null);
  const paid = { client: null, session: "s", model: null, budget: "a", kind: "returning" as const, allowance: null, percent: 1 };
  for (const [interval, start] of [[MONDAY - HOUR, MONDAY - WEEK], [MONDAY, MONDAY]] as const) store.keepCounted(CLAUDE, { interval, start, from: start, used: 1, loans: 1, lent: new Map([["a", 1]]) }, [{ interval, ...paid }]);
  store.settle(CLAUDE, { isConfirmed: true, next: null, learned: null, period: { start: MONDAY - WEEK, end: MONDAY, resetsAt: MONDAY, from: MONDAY - WEEK, to: MONDAY, divided: 5, before: 0, outside: 0, workPerPercent: 1, charges: [] } }, () => ({ owner: null, "work-type": null, operator: null }));
  assert.deepEqual([store.counted(CLAUDE), store.paidBack(CLAUDE)], [[{ interval: MONDAY, start: MONDAY, from: MONDAY, used: 1, loans: 1, lent: new Map([["a", 1]]) }], [{ interval: MONDAY, ...paid }]]);
});
