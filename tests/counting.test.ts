import assert from "node:assert/strict";
import { test } from "node:test";

import { withNewBudget, type There } from "../src/budgets/budgets.ts";
import { UNASSIGNED } from "../src/budgets/division.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import { Store, type Person } from "../src/store/store.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
const THERE: There = { pools: new Map([["claude/7d", "Claude"]]), sources: new Set() };
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
/** US dollars that one percent takes. */
const TAKES = 14;
/** The share of each budget, and what it uses in an interval. */
const BUDGETS = { shop: [40, 0.01], "shop/one": [25, 0.05], docs: [20, 0.005], tools: [10, 0.007] } as const;
const OWNERS = [...Object.keys(BUDGETS), UNASSIGNED];

/** Budgets on a store, with the label of each of their threads. */
function dividedFor(broam: Wired, now: Seconds): void {
  broam.store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
  for (const owner of OWNERS) {
    broam.store.saveThreads([{ workspace: "box", id: owner, project: "p", title: owner, parent: null, group: null, latestRun: "run", latestRunAt: now }]);
    broam.store.saveSessions("box", owner, "run", [owner]);
    broam.labels.say("box", owner, { owner }, PERSON);
  }
  for (const [owner, [share]] of Object.entries(BUDGETS)) broam.changes.make(owner, "", PERSON, () => ({ settings: broam.budgets.settingsFor(withNewBudget(broam.budgets.now(), { name: owner, owner, product: null, share, covers: [] }, THERE)), setsLimit: true }));
}

/** Six days of one account whose provider resets ahead of its date, while nobody can read it for half a day. In both weeks the pool comes down to its reserve, and budgets that lent go on. */
const RESET = MONDAY + 3 * DAY + 77;
const END = RESET + 3 * DAY;
const STORY = ((): Told => {
  const isRead = (at: Seconds): boolean => !(at > RESET - 2 * INTERVAL && at < RESET + DAY / 2) && at % (5 * INTERVAL) > INTERVAL;
  const paces: Record<string, number> = { ...Object.fromEntries(Object.entries(BUDGETS).map(([owner, [, pace]]) => [owner, pace])), [UNASSIGNED]: 0.0044 };
  return told({
    from: MONDAY, to: END, weeks: [{ start: MONDAY }, { start: RESET }], takes: () => TAKES, isRead,
    work: (start) => OWNERS.map((owner, index) => used(owner, paces[owner]! * TAKES * (1 + ((start / INTERVAL + index * 7) % 5) / 4))),
  });
})();
const pass = async ({ pools }: Wired): Promise<void> => {
  await pools.read();
  pools.pass();
};
/** What allowances paid in the weeks that are settled. */
const paidIn = (store: Store): number => store.periodsOf(LIMIT).flatMap(({ charges }) => charges).reduce((sum, { paid = 0 }) => sum + paid, 0);

test("what is written down for each interval is the same however it came in, also when a week turns out to have ended hours before", async () => {
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, STORY]]), () => now);
  const [often, seldom, restarted] = [new Store(null), new Store(null), new Store(null)];
  const steady = wired(often, source, () => now);
  const rare = wired(seldom, source, () => now);
  for (const broam of [steady, rare, wired(restarted, source, () => now)]) dividedFor(broam, now);
  const rows = (store: Store): unknown => [store.counted(LIMIT).map(({ lent, ...one }) => ({ ...one, lent: [...lent] })), store.paidBack(LIMIT), store.periodsOf(LIMIT)];
  const starts = new Set<Seconds>();
  let cameBack = 0;
  const back = (): number => often.paidBack(LIMIT).reduce((sum, { percent }) => sum + percent, 0);
  while (now < END) {
    // This one looks at every interval around the reset, and takes it for a part of the old week until it is read. The second one never saw it so.
    now += Math.abs(now - RESET) < 13 * HOUR || now > RESET + 2.6 * DAY ? INTERVAL : HOUR;
    await pass(steady);
    if (now % (5 * HOUR) < INTERVAL) await pass(wired(restarted, source, () => now));
    for (const { start } of often.counted(LIMIT).slice(-1)) starts.add(start);
    if (now < RESET) cameBack = back();
    // What came back is no ordinary use of its budgets, and everything else is.
    if (now % (2 * HOUR) < INTERVAL) {
      steady.standings.refresh();
      close([...steady.standings.now.pools.get("claude/7d")!.slices.values()].reduce((sum, slice) => sum + slice.used - slice.ordinary, 0), steady.standings.now.pools.get("claude/7d")!.resetsAt === null ? 0 : back(), 0.2);
    }
    if (now % DAY < INTERVAL || now >= END || (now > RESET + DAY / 2 && now <= RESET + DAY / 2 + 2 * INTERVAL)) {
      await pass(rare);
      await pass(wired(restarted, source, () => now));
      assert.deepEqual(rows(seldom), rows(often), `at ${(now - MONDAY) / DAY}`);
      assert.deepEqual(rows(restarted), rows(often), `with restarts, at ${(now - MONDAY) / DAY}`);
    }
  }
  assert.deepEqual([...starts], [MONDAY, RESET]);
  assert.ok(cameBack > 0.5 && back() > 0.5, `lenders came back in both weeks, with ${cameBack} and ${back()}`);
  close(paidIn(often), cameBack, 0.2);
  assert.ok(often.periodsOf(LIMIT).length > 0 && often.counted(LIMIT).every(({ start }) => start === RESET), "the week before is settled, and what was written down for it is gone");
});

test("an account that is gone has everything counted before its week is settled", async () => {
  const goes = MONDAY + 2.95 * DAY;
  let now = MONDAY;
  const source = asXolotl(new Map([[LIMIT, STORY]]), () => now, (_account, at) => at < goes);
  const [often, seldom] = [new Store(null), new Store(null)];
  const [steady, rare] = [wired(often, source, () => now), wired(seldom, source, () => now)];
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
