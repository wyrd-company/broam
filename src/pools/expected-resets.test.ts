import assert from "node:assert/strict";
import { test } from "node:test";

import { asXolotl, running, workedOut } from "../../tests/running.ts";
import { CLAUDE, limit } from "../../tests/standing.ts";
import { MONDAY, told, used } from "../../tests/told.ts";
import { wired } from "../../tests/wired.ts";
import { withNewBudget } from "../budgets/budgets.ts";
import { EXPECTED_RESET, Store } from "../store/store.ts";
import { afterReadings, expectation, type Announcement } from "./expected-resets.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Reading } from "./types.ts";

const pool = "claude/7d";
const expectedAt = MONDAY + 4 * DAY;
const entry: Announcement = { account: CLAUDE.account, week: MONDAY, expectedAt, by: "Ana", missedAt: null };
const cutoff = expectedAt + 2 * HOUR;

test("the clock alone cannot say a reset was missed, and the first reading settles an unused week once", () => {
  const state = (at: number) => expectation(pool, entry, at).state;
  assert.deepEqual([state(expectedAt - 1), state(expectedAt), state(cutoff - 1), state(cutoff)], ["expected", "due", "due", "unknown"]);
  const read = (at: number, used: number): Reading => ({ at, used, resetsAt: MONDAY + WEEK });
  assert.equal(afterReadings(entry, 0, [read(cutoff - 1, 1)]), entry);
  assert.equal(afterReadings(entry, 0, [read(cutoff, 0), read(cutoff + INTERVAL, 1)]), null);
  const missed = afterReadings(entry, 0, [read(cutoff, 1)])!;
  assert.equal(expectation(pool, missed, cutoff).state, "missed");
  assert.equal(afterReadings(missed, 0, [read(cutoff + HOUR, 0)]), missed);
  assert.equal(afterReadings(missed, cutoff + HOUR, []), null);
});

for (const delay of [-3 * DAY, -2 * DAY, -5 * HOUR, 0, 40 * MINUTE, 70 * MINUTE, 3 * HOUR, 2 * DAY, 3 * DAY]) {
  test(`a reset ${delay / MINUTE} minutes from its announcement ends only the measured week, including after a restart`, async () => {
    const reset = expectedAt + delay;
    const outage = delay === 2 * DAY;
    const story = told({ from: MONDAY, to: reset + HOUR, weeks: [{ start: MONDAY }, { start: reset }], work: () => [used("a", 0.4)], isRead: (at) => !outage || at < expectedAt || at > reset + INTERVAL });
    let now = MONDAY + HOUR;
    const source = asXolotl(new Map([[CLAUDE, story]]), () => now);
    const control = running(source, () => now);
    let planned = running(source, () => now);
    await planned.look();
    const { store } = planned;
    store.changeSettings(new Map([[EXPECTED_RESET(pool), entry]]), "person", now);
    for (now of [...new Set([Math.min(expectedAt, reset), Math.min(cutoff + INTERVAL, reset), reset, reset + HOUR])]) {
      planned = running(source, () => now, store);
      await Promise.all([control.look(), planned.look()]);
      assert.deepEqual(workedOut(planned), workedOut(control));
      assert.deepEqual(store.periodsOf(CLAUDE), control.store.periodsOf(CLAUDE));
      const one = store.expectedResets().get(pool);
      if (now > reset || now >= MONDAY + WEEK) assert.equal(one, undefined);
      else assert.equal(expectation(pool, one!, now).state, now < expectedAt ? "expected" : now < cutoff ? "due" : outage ? "unknown" : "missed");
    }
    assert.equal(store.periodsOf(CLAUDE)[0]!.end, reset);
    store.close();
    control.store.close();
  });
}

test("a late pass credits Fable's lender only until readings show the whole week ended", async () => {
  const fable = limit("claude", "7d-fable");
  const entered = MONDAY + 4 * DAY;
  const reset = entered + INTERVAL;
  const to = reset + 2 * INTERVAL;
  const model = "claude-fable-5-2";
  const work = (at: number) => {
    if (at === entered - 2 * INTERVAL) return [used("a", 400, { model }), used("b", 300, { model })];
    if (at === entered || at === reset + INTERVAL) return [used("a", 50, { model })];
    return [];
  };
  const story = { from: MONDAY, to, work };
  let now = MONDAY;
  const source = asXolotl(new Map([[CLAUDE, told({ ...story, weeks: [{ start: MONDAY }, { start: reset }] })], [fable, told({ ...story, weeks: [{ start: MONDAY }] })]]), () => now);
  const store = new Store(null);
  try {
    const { changes, budgets, labels, pools } = wired(store, source, () => now);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    const person = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    changes.make("add", "budget.add", person, () => ({ settings: budgets.settingsFor(withNewBudget(budgets.now(), { name: "B", owner: "b", product: null, share: 50, covers: [] }, { pools: new Map([[pool, "Claude"]]), sources: new Set() })), setsLimit: true }));
    store.saveThreads([{ workspace: "box", id: "b", project: "p", title: "B", parent: null, group: null, latestRun: "run", latestRunAt: now }]);
    store.saveSessions("box", "b", "run", ["b"], now);
    labels.say("box", "b", { owner: "b" }, person);
    now = entered;
    await pools.read();
    pools.pass();
    store.changeSettings(new Map([[EXPECTED_RESET(pool), { ...entry, expectedAt: entered + HOUR }]]), "enter", now);
    now = to;
    const after = wired(store, source, () => now);
    await after.pools.read();
    after.pools.pass();
    assert.equal(store.expectedResets().size, 0);
    assert.deepEqual(store.counted(fable).slice(-3).map(({ loans, lent }) => [loans, lent.get("b") ?? 0]), [[5, 5], [5, 0], [10, 0]]);
  } finally {
    store.close();
  }
});
