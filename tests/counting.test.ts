import assert from "node:assert/strict";
import { test } from "node:test";

import { withNewBudget, type There } from "../src/budgets/budgets.ts";
import { UNASSIGNED } from "../src/budgets/division.ts";
import type { Going } from "../src/decisions/standing.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import { PROMOTION, Store, type Person } from "../src/store/store.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
const THERE: There = { pools: new Map([["claude/7d", "Claude"]]), sources: new Set([JSON.stringify(["workspace", "box"])]) };
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
/** US dollars that one percent takes. */
const TAKES = 14;
/** The share of each budget, and what it uses in an interval. */
const BUDGETS = { shop: [40, 0.01], "shop/one": [25, 0.05], docs: [20, 0.005], tools: [10, 0.007] } as const;
const OWNERS = [...Object.keys(BUDGETS), UNASSIGNED];
/** Threads that reviewed something for Docs on the first day of a week, each with what it used of the week, so that more of the kind are expected to use as much as the ones in the middle. */
const REVIEWS = { "review-1": 0.02, "review-2": 0.04, "review-3": 0.06, "review-4": 0.1, "review-5": 0.11, "review-6": 0.12 } as const;
const WAITS = Array.from({ length: 12 }, (_, index) => `wait-${index}`);
/** What waits all the time: reviews of Docs, which so lends less than it leaves, and something that nobody knows anything of. */
const GOING: Going = { held: [...WAITS.map((thread) => ({ workspace: "box", thread, provider: "claude", model: "claude-opus-5-6", goesOn: false }) as const), { workspace: "box", thread: "tools", provider: "claude", model: "claude-new-1", goesOn: true }], claims: [] };

/** Budgets on a store, with the label of each of their threads. Some conversations are taken for those of a child of the thread at first, and one budget can cover the whole workspace. */
function dividedFor(broam: Wired, now: Seconds, late: readonly string[] = [], covers: string | null = null): void {
  broam.store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
  for (const owner of OWNERS) {
    broam.store.saveThreads([{ workspace: "box", id: owner, project: "p", title: owner, parent: null, group: null, latestRun: "run", latestRunAt: now }]);
    broam.store.saveSessions("box", owner, "run", [owner], now);
    broam.labels.say("box", owner, { owner }, PERSON);
  }
  for (const review of [...Object.keys(REVIEWS), ...WAITS]) {
    broam.store.saveThreads([{ workspace: "box", id: review, project: "p", title: review, parent: null, group: null, latestRun: "run", latestRunAt: now }]);
    broam.labels.say("box", review, { owner: "docs", "work-type": "review" }, PERSON);
    const child = `${review}-child`;
    if (late.includes(review)) {
      broam.store.saveThreads([{ workspace: "box", id: child, project: "p", title: child, parent: review, group: null, latestRun: "run", latestRunAt: now }]);
      broam.labels.say("box", child, { owner: "docs", "work-type": "tests" }, PERSON);
    }
    broam.store.saveSessions("box", late.includes(review) ? child : review, "run", [review], now);
  }
  for (const [owner, [share]] of Object.entries(BUDGETS)) broam.changes.make(owner, "", PERSON, () => ({ settings: broam.budgets.settingsFor(withNewBudget(broam.budgets.now(), { name: owner, owner, product: null, share, covers: owner === covers ? [{ kind: "workspace", workspace: "box" }] : [] }, THERE)), setsLimit: true }));
}

/** Six days of one account whose provider resets ahead of its date, while nobody can read it for half a day. In both weeks the pool comes down to its reserve, and budgets that lent go on. */
const RESET = MONDAY + 3 * DAY + 77;
const END = RESET + 3 * DAY;
const STORY = ((): Told => {
  const isRead = (at: Seconds): boolean => !(at > RESET - 2 * INTERVAL && at < RESET + DAY / 2) && at % (5 * INTERVAL) > INTERVAL;
  const paces: Record<string, number> = { ...Object.fromEntries(Object.entries(BUDGETS).map(([owner, [, pace]]) => [owner, pace])), [UNASSIGNED]: 0.0044 };
  return told({
    from: MONDAY, to: END, weeks: [{ start: MONDAY }, { start: RESET }], takes: () => TAKES, isRead,
    work: (start) => [
      ...OWNERS.map((owner, index) => used(owner, paces[owner]! * TAKES * (1 + ((start / INTERVAL + index * 7) % 5) / 4))),
      ...([MONDAY, RESET].some((week) => start >= week + HOUR && start < week + 2 * HOUR) ? Object.entries(REVIEWS).map(([session, percent]) => used(session, (percent / 12) * TAKES)) : []),
    ],
  });
})();
const pass = async ({ pools }: Wired): Promise<void> => {
  await pools.read();
  pools.pass();
};
const rows = (store: Store): unknown => [store.counted(LIMIT).map(({ lent, ...one }) => ({ ...one, lent: [...lent] })), store.paidBack(LIMIT), store.periodsOf(LIMIT)];
/** What allowances paid in the weeks that are settled. */
const paidIn = (store: Store): number => store.periodsOf(LIMIT).flatMap(({ charges }) => charges).reduce((sum, { paid = 0 }) => sum + paid, 0);

test("what is written down for each interval is the same however it came in, with work that waits, also when a week turns out to have ended hours before", async () => {
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, STORY]]), () => now);
  const [often, seldom, restarted] = [new Store(null), new Store(null), new Store(null)];
  const steady = wired(often, source, () => now, () => GOING);
  const rare = wired(seldom, source, () => now, () => GOING);
  for (const broam of [steady, rare, wired(restarted, source, () => now, () => GOING)]) dividedFor(broam, now);
  const starts = new Set<Seconds>();
  let cameBack = 0;
  const back = (): number => often.paidBack(LIMIT).reduce((sum, { percent }) => sum + percent, 0);
  while (now < END) {
    // This one looks at every interval around the reset, and takes it for a part of the old week until it is read. The second one never saw it so.
    now += Math.abs(now - RESET) < 13 * HOUR || now > RESET + 2.6 * DAY ? INTERVAL : HOUR;
    await pass(steady);
    if (now % (5 * HOUR) < INTERVAL) await pass(wired(restarted, source, () => now, () => GOING));
    for (const { start } of often.counted(LIMIT).slice(-1)) starts.add(start);
    if (now < RESET) cameBack = back();
    // What came back is no ordinary use of its budgets, and everything else is.
    if (now % (2 * HOUR) < INTERVAL) {
      steady.standings.refresh();
      close([...steady.standings.now.pools.get("claude/7d")!.slices.values()].reduce((sum, slice) => sum + slice.used - slice.ordinary, 0), steady.standings.now.pools.get("claude/7d")!.resetsAt === null ? 0 : back(), 0.2);
    }
    // Its first look finds the pool with two days in it, and the first one in the new week finds that with half a day.
    if ((now % DAY < INTERVAL && now > MONDAY + 1.7 * DAY) || now >= END || (now > RESET + DAY / 2 && now <= RESET + DAY / 2 + 2 * INTERVAL)) {
      await pass(rare);
      await pass(wired(restarted, source, () => now, () => GOING));
      assert.deepEqual(rows(seldom), rows(often), `at ${(now - MONDAY) / DAY}`);
      assert.deepEqual(rows(restarted), rows(often), `with restarts, at ${(now - MONDAY) / DAY}`);
    }
  }
  assert.deepEqual([...starts], [MONDAY, RESET]);
  // Without what waits, Docs would have lent more.
  const counted = often.counted(LIMIT).findLast(({ interval, lent }) => lent.has("docs") && interval < END - DAY / 2)!;
  const without = new Store(null);
  now = MONDAY;
  const nothing = wired(without, source, () => now);
  dividedFor(nothing, now);
  for (now = MONDAY + HOUR; now <= END; now += now < END ? END - now : 1) await pass(nothing);
  now = END;
  const partOf = (store: Store): number => {
    const { lent } = store.counted(LIMIT).find(({ interval }) => interval === counted.interval)!;
    return lent.get("docs")! / [...lent.values()].reduce((sum, part) => sum + part, 0);
  };
  assert.ok(partOf(without) > partOf(often) + 0.005, `${partOf(without)} and ${partOf(often)}`);
  assert.ok(cameBack > 0.5 && back() > 0.5, `lenders came back in both weeks, with ${cameBack} and ${back()}`);
  close(paidIn(often), cameBack, 0.2);
  assert.ok(often.periodsOf(LIMIT).length > 0 && often.counted(LIMIT).every(({ start }) => start === RESET), "the week before is settled, and what was written down for it is gone");
});

test("one pass that finds a week over and more than a day of the next one gone expects of what waits what the week before showed", async () => {
  // The reviews that say what those that wait will take were all done in the first week.
  const [reset, end] = [MONDAY + 2.5 * DAY, MONDAY + 4 * DAY];
  const paces = { shop: 0.09, "shop/one": 0.03, docs: 0.003, tools: 0.002, [UNASSIGNED]: 0.004 };
  const story = told({
    from: MONDAY, to: end, weeks: [{ start: MONDAY }, { start: reset }], takes: () => TAKES,
    work: (start) => [...Object.entries(paces).map(([owner, pace]) => used(owner, pace * TAKES)), ...(start >= MONDAY + HOUR && start < MONDAY + 2 * HOUR ? Object.entries(REVIEWS).map(([session, percent]) => used(session, (percent / 12) * TAKES)) : [])],
  });
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, story]]), () => now);
  const [often, seldom] = [new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now, () => GOING), wired(seldom, source, () => now, () => GOING)];
  for (const broam of [steady, rare]) dividedFor(broam, now);
  for (now = MONDAY + HOUR; now <= end; now += HOUR) {
    await pass(steady);
    if (now === reset - HOUR || now === end) await pass(rare);
  }
  assert.deepEqual([often.periodsOf(LIMIT).length, often.counted(LIMIT)[0]!.start], [1, reset]);
  assert.ok(often.counted(LIMIT).at(-1)!.loans > 1);
  assert.deepEqual(rows(seldom), rows(often));
});

test("while nobody can read a new week for a day, it is counted by itself and by the week before as that was known then", async () => {
  const reset = MONDAY + 1.5 * DAY;
  const paces = { shop: 0.09, "shop/one": 0.03, docs: 0.003, tools: 0.002, [UNASSIGNED]: 0.004 };
  const story = told({
    from: MONDAY, to: reset + 1.5 * DAY, weeks: [{ start: reset - WEEK }, { start: reset }], takes: () => TAKES, isRead: (at) => at < reset || at > reset + DAY + 3 * HOUR,
    work: (start) => [...Object.entries(paces).map(([owner, pace]) => used(owner, pace * TAKES)), ...(start >= MONDAY + HOUR && start < MONDAY + 2 * HOUR ? Object.entries(REVIEWS).map(([session, percent]) => used(session, (percent / 12) * TAKES)) : [])],
  });
  // Without two of the reviews there are too few to say what those that wait will take.
  const lent = await Promise.all([[], ["review-3", "review-4"]].map(async (late) => {
    let now = MONDAY;
    const source = asXolotl(new Map([[LIMIT, story]]), () => now);
    const [often, seldom] = [new Store(null), new Store(null)];
    const [steady, rare] = [wired(often, source, () => now, () => GOING), wired(seldom, source, () => now, () => GOING)];
    for (const broam of [steady, rare]) dividedFor(broam, now, late);
    for (now = MONDAY + 2 * HOUR; now < reset + DAY; now += HOUR) await pass(steady);
    now = reset - HOUR;
    await pass(rare);
    // Whose they were becomes known right after the first intervals of the new week were counted, and before the rare one looks again.
    now = reset + DAY + 60;
    await pass(steady);
    for (const { store } of [steady, rare]) for (const review of late) store.saveSessions("box", review, "run", [review], now);
    now = reset + DAY + HOUR;
    for (const broam of [steady, rare]) await pass(broam);
    assert.deepEqual(rows(seldom), rows(often));
    // The last interval of the first day is the first in which something can be lent. The week before is settled right after it.
    const last = often.counted(LIMIT).find(({ interval }) => interval === reset + DAY - INTERVAL)!;
    assert.deepEqual([often.periodsOf(LIMIT).length, last.start], [1, reset]);
    close(last.used, 0.129 * 288, 0.5);
    return last.lent.get("docs")! / [...last.lent.values()].reduce((sum, part) => sum + part, 0);
  }));
  assert.ok(lent[0]! > lent[1]! + 0.05, `${lent}`);
});

test("what was used with a key counts as the workspace's from when it is known to have it", async () => {
  const [joins, end] = [MONDAY + 1.6 * DAY, MONDAY + 2.4 * DAY];
  const story = told({ from: MONDAY, to: end, weeks: [{ start: MONDAY }], takes: () => TAKES, work: () => [used("shop", 0.03 * TAKES), used("stray", 0.06 * TAKES, { client: "agents/new" })] });
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, story]]), () => now);
  const [often, seldom] = [new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now), wired(seldom, source, () => now)];
  for (const broam of [steady, rare]) dividedFor(broam, now, [], "tools");
  for (now = MONDAY + HOUR; now <= end; now += HOUR) {
    if (now > joins && now <= joins + HOUR) for (const { store } of [steady, rare]) {
      store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box", "agents/new"], token: "t2", session: "{}" }, now);
      store.workspaceOf("t2", now);
    }
    await pass(steady);
    if (now === MONDAY + 26 * HOUR || now + HOUR > end) await pass(rare);
  }
  assert.deepEqual(rows(seldom), rows(often));
  // It was nobody's, and so Unassigned's, and then what the workspace's budget borrows.
  const loans = often.counted(LIMIT).map((one) => one.loans);
  assert.ok(Math.max(...loans.slice(0, 100)) < 10 && loans.at(-1)! > 25, `${loans.at(0)} and ${loans.at(-1)}`);
});

test("an account that is gone has everything counted before its week is settled", async () => {
  const goes = MONDAY + 2.95 * DAY;
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, STORY]]), () => now, (_account, at) => at < goes);
  const [often, seldom] = [new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now, () => GOING), wired(seldom, source, () => now, () => GOING)];
  now += 4 * INTERVAL;
  for (const broam of [steady, rare]) {
    dividedFor(broam, now);
    await pass(broam);
  }
  for (now = MONDAY + 2.6 * DAY; now < goes; now += HOUR) await pass(steady);
  now = goes + HOUR;
  // The last hours were not looked at by anybody when Xolotl says that the account is gone.
  for (const broam of [steady, rare]) await pass(broam);
  assert.ok(paidIn(often) > 0.3, `${paidIn(often)}`);
  assert.deepEqual(seldom.periodsOf(LIMIT), often.periodsOf(LIMIT));
  assert.deepEqual([often.counted(LIMIT), often.paidBack(LIMIT)], [[], []]);
});

test("a promotion that is taken back before its end and put back after it counts the same, whether Broam looked in between or not", async () => {
  // The provider halves the limit when the promotion ends, and six points are used in the next five minutes.
  const change = MONDAY + 36 * HOUR;
  const story = told({ from: MONDAY, to: change + 2 * HOUR, weeks: [{ start: MONDAY }], takes: (at) => (at < change ? 20 : 10), work: (start) => [used("shop", start === change ? 60 : 2)] });
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, story]]), () => now);
  const [often, seldom] = [wired(new Store(null), source, () => now), wired(new Store(null), source, () => now)];
  const both = [often, seldom];
  for (const { store, labels, changes, budgets } of both) {
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    store.saveThreads([{ workspace: "box", id: "shop", project: "p", title: "shop", parent: null, group: null, latestRun: "run", latestRunAt: now }]);
    store.saveSessions("box", "shop", "run", ["shop"], now);
    labels.say("box", "shop", { owner: "shop" }, PERSON);
    changes.make("shop", "", PERSON, () => ({ settings: budgets.settingsFor(withNewBudget(budgets.now(), { name: "Shop", owner: "shop", product: null, share: 20, covers: [] }, THERE)), setsLimit: true }));
    changes.make("save", "promotion.save", PERSON, () => ({ settings: new Map([[PROMOTION("claude/7d"), { factor: 2, until: change, account: "claude-1" }]]) }));
  }
  now = change - 2 * MINUTE;
  for (const { changes } of both) changes.make("remove", "promotion.remove", PERSON, () => ({ settings: new Map([[PROMOTION("claude/7d"), null]]) }));
  for (const broam of both) await pass(broam);
  now = change + INTERVAL + 20;
  await pass(often);
  now = change + 6 * MINUTE;
  for (const { changes } of both) changes.undo("back", "remove", PERSON);
  for (; now <= change + HOUR; now += INTERVAL) for (const broam of both) await pass(broam);
  assert.ok(often.store.counted(LIMIT).at(-1)!.loans > 5);
  assert.deepEqual(rows(seldom.store), rows(often.store));
});

test("once a pool rose while nobody worked, the open week is worked out anew, what was settled and paid stays, and it is the same however it came in", async () => {
  // Ten hours of work a day. From the second day of the second week on, somebody uses the account elsewhere, at night too.
  const [second, end] = [MONDAY + 2 * DAY, MONDAY + 6 * DAY];
  const [begins, resumes] = [second + DAY, second + 2 * DAY];
  const works = (start: Seconds): boolean => (start - MONDAY) % DAY < 10 * HOUR;
  const story = told({
    from: MONDAY, to: end, weeks: [{ start: MONDAY }, { start: second }], takes: () => TAKES,
    work: (start) => (works(start) ? [used("shop", 0.17 * TAKES), used("docs", 0.03 * TAKES)] : []),
    outside: (start) => (start < begins ? 0 : works(start) ? 0.09 : 0.02),
  });
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, story]]), () => now);
  const [often, seldom, restarted] = [new Store(null), new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now), wired(seldom, source, () => now)];
  for (const broam of [steady, rare, wired(restarted, source, () => now)]) dividedFor(broam, now);
  now += INTERVAL;
  for (const broam of [steady, rare, wired(restarted, source, () => now)]) await pass(broam);
  /** What the page says of the open week, and what is written down. */
  const look = async (at: Seconds) => {
    for (; now < at; now += INTERVAL) {
      await pass(steady);
      if ((now - MONDAY) % (7 * HOUR) === 0) await pass(wired(restarted, source, () => now));
    }
    await pass(steady);
    await pass(rare);
    await pass(wired(restarted, source, () => now));
    assert.deepEqual(rows(seldom), rows(often), `with passes left out, at ${(now - MONDAY) / DAY}`);
    assert.deepEqual(rows(restarted), rows(often), `with restarts, at ${(now - MONDAY) / DAY}`);
    const { start, outside, charges, divided } = steady.pools.latest.pools[0]!.state!.present!;
    assert.equal(start, second);
    const of = (name: string): number => charges.reduce((sum, { session, percent }) => (session === name ? sum + percent : sum), 0);
    return { outside: outside!, shop: of("shop"), docs: of("docs"), divided, settled: often.periodsOf(LIMIT), paid: often.paidBack(LIMIT), counted: often.counted(LIMIT) };
  };
  await look(begins + HOUR);
  for (const { changes, store } of [steady, rare, wired(restarted, source, () => now)]) {
    changes.make("grant", "override.grant", PERSON, () => ({ answer: { id: store.addOverride({ changeId: "grant", workspace: "box", thread: "shop", provider: "claude", model: "claude-opus-5-6", amount: 3, at: now, by: PERSON, pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: second, until: second + WEEK }] }).id } }));
  }
  const evening = await look(begins + 10 * HOUR);
  const morning = await look(resumes);
  // The day's work took less for each percent, and only the night shows that this was no smaller allowance.
  assert.ok(evening.outside < 9 && morning.outside > 11, `${evening.outside} and ${morning.outside}`);
  assert.ok(morning.shop < evening.shop - 1 && morning.docs < evening.docs, "what every budget is charged in the open week goes down, by nobody's change");
  close(morning.shop + morning.docs + morning.outside, morning.divided, 1);
  assert.deepEqual(morning.settled, evening.settled, "the week before stays");
  assert.ok(evening.counted.length > 0 && evening.counted.every((one) => morning.counted.some((other) => other.interval === one.interval && other.loans === one.loans)), "and so does what was written down for each interval");
  close(evening.paid.reduce((sum, { percent }) => sum + percent, 0), 3, 0.01);
  assert.deepEqual(morning.paid.filter(({ interval }) => interval < begins + 10 * HOUR), evening.paid);
  await look(end);
});

test("what a pool rose at rest is the same whether the week before was settled already, also when its reset fell in the interval of the last work", async () => {
  // The pool resets two minutes into an interval in which there was work. Nobody works after that, and somebody uses the account elsewhere.
  const reset = MONDAY + 3 * DAY + 2 * MINUTE;
  const crossed = MONDAY + 3 * DAY;
  const resumes = crossed + 3 * HOUR;
  const end = resumes + 12 * HOUR;
  const story = told({
    from: MONDAY, to: end, weeks: [{ start: MONDAY }, { start: reset }], takes: () => TAKES,
    work: (start) => (start <= crossed || start >= resumes ? [used("shop", 0.1 * TAKES), used("docs", 0.02 * TAKES)] : []),
    // All that it rises by at rest comes after a reading that is half an hour after the reset, and less than that after the interval.
    outside: (start) => (start === crossed + 7 * INTERVAL ? 2 : start >= resumes ? 0.05 : 0),
  });
  // Its readings come three minutes into an interval.
  const readings = story.readings.map((one) => (one.at > reset ? { ...one, at: one.at - MINUTE } : one));
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, { ...story, readings }]]), () => now);
  const [often, seldom] = [new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now), wired(seldom, source, () => now)];
  for (const broam of [steady, rare]) dividedFor(broam, now);
  now += INTERVAL;
  for (const broam of [steady, rare]) await pass(broam);
  for (; now < resumes; now += INTERVAL) await pass(steady);
  for (const { changes, store } of [steady, rare]) {
    await pass(steady);
    changes.make("grant", "override.grant", PERSON, () => ({ answer: { id: store.addOverride({ changeId: "grant", workspace: "box", thread: "shop", provider: "claude", model: "claude-opus-5-6", amount: 5, at: now, by: PERSON, pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: reset, until: reset + WEEK }] }).id } }));
  }
  for (; now < end; now += INTERVAL) await pass(steady);
  for (const broam of [steady, rare]) await pass(broam);
  assert.equal(often.periodsOf(LIMIT).length, 1);
  assert.deepEqual(rows(seldom), rows(often));
  assert.deepEqual(rare.pools.latest.pools[0]!.state, steady.pools.latest.pools[0]!.state);
});
