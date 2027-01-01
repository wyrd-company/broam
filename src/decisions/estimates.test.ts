import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { CLAUDE, divided, poolOf, standing, type Around } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import type { Estimate } from "../budgets/estimates.ts";
import { DAY, HOUR, WEEK } from "../pools/types.ts";
import { gateOf, openNow } from "./decisions.ts";
import type { Standing } from "./standing.ts";

const POOL = "claude/7d";
const SHARES = { shop: 30, "shop/one": 30, docs: 40 };
/** An epic that takes so much of the week in all. One percent takes one US dollar here. */
const takes = (percent: number, finished = 0): Estimate => ({ of: "shop/one", name: null, tasks: null, finishedTasks: 0, work: [{ provider: "claude", model: null, type: "building", usd: percent, finished }] });
/** A whole week before in which nobody worked, for the paces of the first day. */
const IDLE = poolOf(CLAUDE, { resetsIn: 0 }).state!.present!;
const at = (hour: number, by: Record<string, number>, { keeps = [], ...around }: Around & { readonly keeps?: readonly string[] } = {}): Standing => standing(divided(SHARES, {}, keeps), [{ ...poolOf(CLAUDE, { by, resetsIn: WEEK - hour * HOUR }), previous: IDLE }], { borrowers: { [POOL]: { budget: "docs", since: 0, usedAt: null, passed: [] } }, ...around });
const forecast = (stand: Standing) => stand.pools.get(POOL)!.forecast!;
const lends = (stand: Standing): number => stand.pools.get(POOL)!.lending!.can;

suite("an epic with an estimate", () => {
  test("lands where its estimate says and not where its pace does, and lends what neither takes", () => {
    // Half the week has passed. At its pace it comes to 20, and by its estimate to 14.
    const used = { "shop/one": 10 };
    const [plain, one] = [at(84, used), at(84, used, { estimates: [takes(30, 26)] })];
    assert.deepEqual([plain, one].map((stand) => Math.round(forecast(stand).budgets.get("shop/one")!.forecast)), [20, 14]);
    assert.equal(lends(plain), lends(one), "it goes on lending by the larger of the two");
    // At its pace it would come to 20, and with what is left to 24.
    const more = at(84, used, { estimates: [takes(30, 16)] });
    close(forecast(more).budgets.get("shop/one")!.forecast, 24);
    close(lends(plain) - lends(more), 4 / 4);
  });

  test("keeps all that it asks for until a day was measured, and nothing worth naming in the last hour", () => {
    const early = at(12, { "shop/one": 0.5 }, { estimates: [takes(500)] });
    close(forecast(early).budgets.get("shop/one")!.forecast, 30);
    assert.equal(lends(early), 0);
    const [plain, late] = [at(167, { "shop/one": 10 }), at(167, { "shop/one": 10 }, { estimates: [takes(500)] })];
    assert.ok(lends(plain) - lends(late) < 0.2 && lends(plain) - lends(late) > 0);
  });

  test("the estimate falls toward the epic's pace as the announcement approaches", () => {
    const withReset = (inHours: number) => at(84, { "shop/one": 10 }, { estimates: [takes(500)], announcements: new Map([[POOL, { account: CLAUDE.account, week: MONDAY - 84 * HOUR, expectedAt: MONDAY + inHours * HOUR, by: "Ana", missedAt: null }]]) });
    const before = withReset(42);
    const soon = withReset(1);
    const given = (stand: Standing) => forecast(stand).budgets.get("shop/one")!.forecast;
    assert.ok(given(before) > given(soon));
    assert.ok(lends(soon) > lends(before));
    assert.equal(given(withReset(0)), 10);
  });

  test("on the first day with a measured previous week a due reset leaves no growth even for an estimate", () => {
    const due = at(12, { "shop/one": 0.5 }, { estimates: [takes(500)], announcements: new Map([[POOL, { account: CLAUDE.account, week: MONDAY - 12 * HOUR, expectedAt: MONDAY, by: "Ana", missedAt: null }]]) });
    assert.equal(forecast(due).budgets.get("shop/one")!.forecast, 0.5);
    assert.equal(lends(due), 0);
  });

  test("goes faster after a promotion ends, because the same work takes more", () => {
    const promotions = [{ of: POOL, account: "claude-1", at: MONDAY - DAY, goneAt: null, factor: 2, until: MONDAY + 42 * HOUR }];
    // For half of the time that is left, a percent takes half the work.
    close(forecast(at(84, { "shop/one": 10 }, { estimates: [takes(30, 24)], promotions })).budgets.get("shop/one")!.forecast, 10 + 3 + 6);
  });

  test("gives more of its share free the later it is, and a budget that waits for that is told when it opens", () => {
    // Shop's epic works a little and asks for far more than its share. Docs has used all of its own at the end of the first day.
    const paces = { "shop/one": 1 / 24 };
    const stand = (hour: number): Standing => at(hour, { "shop/one": hour * paces["shop/one"], docs: 40 }, { estimates: [takes(100)], keeps: [UNASSIGNED], borrowers: {}, held: [{ workspace: "box", thread: "docs#waits", provider: "claude", model: null, goesOn: true }] });
    const gate = (hour: number) => gateOf(stand(hour), "docs", POOL);
    const told = [26, 36, 48].map((hour) => (Date.parse(gate(hour).reopens!.at) / 1000 - stand(hour).pools.get(POOL)!.beganAt!) / HOUR);
    let opens = 26;
    while (gate(opens).state === "closed") opens++;
    assert.ok(opens > 48 && opens < 100, `it opens after ${opens} hours`);
    for (const time of told) assert.ok(Math.abs(time - opens) <= 1.1, `told ${told}, and it opened after ${opens}`);
  });

  test("that will never get there leaves nothing worth naming to expire while another budget has work", () => {
    /** Plays a week in which the epic uses a third of its share, and Docs all that it can get. */
    const left = (estimates: readonly Estimate[]): { readonly expired: number; readonly forecast: number } => {
      const used = { "shop/one": 0, docs: 0 };
      let last = 0;
      for (let hour = 1; hour < 168; hour++) {
        used["shop/one"] += 10 / 168;
        const stand = at(hour, { ...used }, { estimates });
        const { share, ordinary } = stand.pools.get(POOL)!.slices.get("docs")!;
        used.docs += Math.min(1.2, share > ordinary ? share - ordinary : openNow(stand.pools.get(POOL)!, stand, "docs"));
        last = forecast(stand).pool.forecast;
      }
      return { expired: 90 - used.docs - used["shop/one"], forecast: last };
    };
    const [without, played] = [left([]), left([takes(90)])];
    assert.ok(without.expired < 1 && played.expired < 1.5, JSON.stringify([without, played]));
  });
});
