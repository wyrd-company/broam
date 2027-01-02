import assert from "node:assert/strict";
import { test } from "node:test";

import type { Stood } from "../budgets/settling.ts";
import type { ReportPayload, ReportRow } from "../interface/v0-2/http-api.generated.ts";
import { WEEK, type Limit } from "../pools/types.ts";
import type { ChargedIn, FinishedPeriod } from "../store/store.ts";
import { report } from "./report.ts";

const LIMIT: Limit = { provider: "claude", account: "a", window: "7d", length: WEEK };
/** The rows of one finished week with these charges or budgets. */
function rowsOf(by: ReportPayload["by"], used: number, { charged = [], stood = [], isOld = false }: { readonly charged?: readonly Partial<ChargedIn>[]; readonly stood?: readonly Partial<Stood>[]; readonly isOld?: boolean }): readonly ReportRow[] {
  const week: FinishedPeriod = { ...LIMIT, start: 0, end: WEEK, used, before: 0, outside: 0, reserve: isOld ? null : 10, reserveLeft: isOld ? null : 10 };
  const store = {
    lastPeriods: () => [week],
    chargedIn: () => charged.map((one) => ({ name: null, scheduled: false, percent: 0, extra: isOld ? null : 0, ...one })),
    stoodIn: () => stood.map((one) => ({ budget: "", name: "", product: null, share: 0, used: 0, extra: 0, borrowed: 0, lent: 0, expired: 0, ...one })),
  };
  return report({ now: WEEK, caller: "k", xolotlSilentSince: null, pools: [{ id: "claude/7d", limit: LIMIT, state: null }], corrections: [], store }, by, undefined).pools[0]!.weeks[0]!.rows;
}
const sum = (rows: readonly ReportRow[]): number => rows.filter(({ product }) => product === null).reduce((all, row) => all + Math.round(row.used * 10), 0);

test("what is a part of a row's use is never more than that, and the rows still add up", () => {
  // The first is rounded down, because the remainders of the others are larger.
  const people = rowsOf("people", 1, { charged: [{ name: "ana", percent: 0.16, extra: 0.16 }, { name: "ben", percent: 0.27 }, { name: "cai", percent: 0.57 }] });
  assert.deepEqual(people.map(({ id, used, extra }) => [id, used, extra]), [["cai", 0.6, 0], ["ben", 0.3, 0], ["ana", 0.1, 0.1]]);
  assert.equal(sum(people), 10);

  const budgets = rowsOf("budgets", 1, { stood: [{ budget: "shop", used: 0.27 }, { budget: "shop/one", product: "shop", used: 0.16, extra: 0.16 }, { budget: "docs", used: 0, share: 5 }, { budget: "tools", used: 0.16, borrowed: 0.16 }, { budget: "unassigned", used: 0.41 }] });
  for (const { id, used, extra, borrowed } of budgets) assert.ok(extra! <= used && borrowed! <= used, id!);
  const [shop, one] = budgets;
  assert.deepEqual([one!.extra, shop!.extra], [one!.used, one!.used], "a product has what its epics have");
  assert.equal(sum(budgets), 10);
});

test("a week from before 0.2.0 has each product with its epics after it, also beside one whose name begins the same", () => {
  const owners = ["unassigned", "broam-next", "broam/late", "zoo/epic", "broam", "broam/epic", "broam-next/epic", null];
  assert.deepEqual(rowsOf("budgets", 8, { isOld: true, charged: owners.map((name) => ({ name, percent: 1 })) }).map(({ id, product }) => [id, product]), [
    ["broam", null], ["broam/epic", "broam"], ["broam/late", "broam"], ["broam-next", null], ["broam-next/epic", "broam-next"], ["zoo", null], ["zoo/epic", "zoo"], ["unassigned", null],
  ]);
});
