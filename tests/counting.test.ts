import assert from "node:assert/strict";
import { test } from "node:test";

import { change } from "../src/budgets/catalog.ts";
import { Reporting, weekOf } from "../src/budgets/reporting.ts";
import { attribute } from "../src/labels/declaring.ts";
import { DAY, HOUR, WEEK, type Limit, type Seconds } from "../src/pools/types.ts";
import { Store } from "../src/store/store.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

// What whole passes count of combined capacity, as the service makes them: every hour, and with most of them left out.

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
/** US dollars that one percent takes. */
const TAKES = 14;

/** Two Broams with the same budgets on what the same Xolotl says. One covers what has no thread of its own. */
function twoOf(story: Told, now: () => Seconds, isThere?: (account: string, at: Seconds) => boolean): readonly [Wired, Wired] {
  const source = asXolotl(new Map([[LIMIT, story]]), now, isThere);
  return [0, 1].map(() => {
    const broam = wired(new Store(null), source, now);
    broam.store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now());
    const shopId = change(broam.store, now(), (edit) => {
      const s = edit.create({ kind: "ongoing", name: "shop", share: 40 });
      edit.create({ kind: "ongoing", name: "tools", share: 30, rules: { "work-types": [], "thread-groups": [], repos: [], projects: [], workspaces: ["box"], operator: null } });
      return s;
    });
    broam.store.saveThreads([{ workspace: "box", id: "shop", project: "p", title: "Shop", parent: null, group: null, latestRun: "run", latestRunAt: now() }]);
    broam.store.saveSessions("box", "shop", "run", ["shop"], now());
    attribute(broam.store, [{ workspace: "box", thread: "shop" }], shopId, "cs_init", now());
    return broam;
  }) as unknown as readonly [Wired, Wired];
}
const pass = async ({ pools }: Wired): Promise<void> => {
  await pools.read();
  pools.pass();
};
/** What each budget used in the last seven days, in US dollars. */
function spent({ standings }: Wired): Record<string, number> {
  standings.refresh();
  const { budgets } = standings.now.combined;
  return Object.fromEntries([...budgets.values()].map(({ name, real }) => [name, Math.round(real * 100) / 100]));
}

test("what a pass finds after a day without one is counted as if there had been one each hour", async () => {
  let now = MONDAY;
  const story = told({ from: MONDAY, to: MONDAY + 3 * DAY, weeks: [{ start: MONDAY }], takes: () => TAKES, work: (at) => [used("shop", 0.5 + (at % HOUR) / HOUR), used("loose", 0.3)] });
  const [steady, rare] = twoOf(story, () => now);
  for (now += HOUR; now <= MONDAY + 3 * DAY; now += HOUR) {
    await pass(steady);
    if (now === MONDAY + HOUR || (now - MONDAY) % DAY === 0) await pass(rare);
  }
  now = MONDAY + 3 * DAY;
  assert.deepEqual(spent(rare), spent(steady));
  close(spent(steady)["tools"]!, 0.3 * 12 * 72, 0.1);
});

test("what was used with a key counts as the workspace's from when it is known to have it, also what it used before", async () => {
  let now = MONDAY;
  const story = told({ from: MONDAY, to: MONDAY + 2 * DAY, weeks: [{ start: MONDAY }], takes: () => TAKES, work: () => [used("shop", 0.5), used("stray", 0.2, { client: "agents/new" })] });
  const [steady, rare] = twoOf(story, () => now);
  const stray = 0.2 * 12;
  for (now += HOUR; now <= MONDAY + 2 * DAY; now += HOUR) {
    await pass(steady);
    if (now === MONDAY + DAY) {
      close(spent(steady)["Unassigned"]!, stray * 24, 0.1);
      for (const { store } of [steady, rare]) {
        store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box", "agents/new"], token: "t2", session: "{}" }, now);
        store.workspaceOf("t2", now);
      }
    }
  }
  now = MONDAY + 2 * DAY;
  await pass(rare);
  assert.deepEqual(spent(rare), spent(steady));
  close(spent(steady)["tools"]! + spent(steady)["Unassigned"]!, stray * 48, 0.1);
  assert.ok(spent(steady)["tools"]! >= stray * 24 - 0.1, JSON.stringify(spent(steady)));
});

test("an account that is gone takes nothing out of the weeks that are over, and out of the present one what it used", async () => {
  // The weeks of the report begin on Mondays at midnight, nine hours before this story's own.
  const [from, goes] = [MONDAY, MONDAY + 7.5 * DAY];
  let now = from;
  const story = told({ from, to: goes + DAY, weeks: [{ start: MONDAY }, { start: MONDAY + WEEK }], takes: () => TAKES, work: () => [used("shop", 0.5)] });
  const [steady, rare] = twoOf(story, () => now, (_account, at) => at < goes);
  const reportOf = ({ store, combining }: Wired) => {
    return new Reporting(store, combining.capacities).report({ from: weekOf(MONDAY), to: weekOf(MONDAY) + 2 * WEEK, now }).weeks.at(-1);
  };
  for (now += HOUR; now < goes; now += HOUR) {
    await pass(steady);
    if (now <= MONDAY + 2 * HOUR || now + HOUR >= goes) await pass(rare);
  }
  const before = JSON.stringify(reportOf(steady));
  assert.match(before, /shop/iu);
  now = goes + HOUR;
  for (const broam of [steady, rare]) await pass(broam);
  assert.equal(reportOf(steady)!.frozen, true);
  assert.equal(JSON.stringify({ ...reportOf(steady), frozen: false }), before);
  assert.deepEqual([spent(steady)["shop"], steady.standings.now.combined.capacity], [0, null], "nobody can use a subscription that is gone");
  assert.deepEqual(spent(rare), spent(steady));
});
