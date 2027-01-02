import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { CLAUDE, divided, poolOf, standing, type Around } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Estimate } from "../budgets/estimates.ts";
import { DAY, HOUR, WEEK } from "../pools/types.ts";
import type { Standing } from "./standing.ts";

const POOL = "claude/7d";
const SHARES = { shop: 30, "shop/one": 30, docs: 40 };
/** An epic that takes so much of the week in all. One percent takes one US dollar here. */
const takes = (percent: number, finished = 0): Estimate => ({ of: "shop/one", name: null, tasks: null, finishedTasks: 0, work: [{ provider: "claude", model: null, type: "building", usd: percent, finished }] });
/** A whole week before in which nobody worked, for the paces of the first day. */
const IDLE = poolOf(CLAUDE, { resetsIn: 0 }).state!.present!;
const at = (hour: number, by: Record<string, number>, { keeps = [], ...around }: Around & { readonly keeps?: readonly string[] } = {}): Standing => standing(divided(SHARES, {}, keeps), [{ ...poolOf(CLAUDE, { by, resetsIn: WEEK - hour * HOUR }), previous: IDLE }], { borrower: "docs", ...around });
const forecast = (stand: Standing) => stand.pools.get(POOL)!.forecast!;

suite("an epic with an estimate", () => {
  test("lands where its estimate says and not where its pace does", () => {
    // Half the week has passed. At its pace it comes to 20, and by its estimate to 14.
    const used = { "shop/one": 10 };
    const [plain, one] = [at(84, used), at(84, used, { estimates: [takes(30, 26)] })];
    assert.deepEqual([plain, one].map((stand) => Math.round(forecast(stand).budgets.get("shop/one")!.forecast)), [20, 14]);
    // At its pace it would come to 20, and with what is left to 24.
    const more = at(84, used, { estimates: [takes(30, 16)] });
    close(forecast(more).budgets.get("shop/one")!.forecast, 24);
  });

  test("keeps all that it asks for until a day was measured", () => {
    const early = at(12, { "shop/one": 0.5 }, { estimates: [takes(500)] });
    close(forecast(early).budgets.get("shop/one")!.forecast, 30);
  });

  test("the estimate falls toward the epic's pace as the announcement approaches", () => {
    const withReset = (inHours: number) => at(84, { "shop/one": 10 }, { estimates: [takes(500)], announcements: new Map([[POOL, { account: CLAUDE.account, week: MONDAY - 84 * HOUR, expectedAt: MONDAY + inHours * HOUR, by: "Ana", missedAt: null }]]) });
    const before = withReset(42);
    const soon = withReset(1);
    const given = (stand: Standing) => forecast(stand).budgets.get("shop/one")!.forecast;
    assert.ok(given(before) > given(soon));
    assert.equal(given(withReset(0)), 10);
  });

  test("on the first day with a measured previous week a due reset leaves no growth even for an estimate", () => {
    const due = at(12, { "shop/one": 0.5 }, { estimates: [takes(500)], announcements: new Map([[POOL, { account: CLAUDE.account, week: MONDAY - 12 * HOUR, expectedAt: MONDAY, by: "Ana", missedAt: null }]]) });
    assert.equal(forecast(due).budgets.get("shop/one")!.forecast, 0.5);
  });

  test("goes faster after a promotion ends, because the same work takes more", () => {
    const promotions = [{ of: POOL, account: "claude-1", at: MONDAY - DAY, goneAt: null, factor: 2, until: MONDAY + 42 * HOUR }];
    // For half of the time that is left, a percent takes half the work.
    close(forecast(at(84, { "shop/one": 10 }, { estimates: [takes(30, 24)], promotions })).budgets.get("shop/one")!.forecast, 10 + 3 + 6);
  });
});
