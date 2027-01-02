import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, divided } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import { DAY, INTERVAL } from "../pools/types.ts";
import type { PaidBack } from "../store/store.ts";
import { Counting, withPaid } from "./counting.ts";

const charge = (session: string, percent: number, interval = MONDAY): Charge => ({ interval, workspace: "box", client: "box", session, model: null, work: percent, percent });
const payment = (session: string, kind: PaidBack["kind"], percent: number, rest: Partial<PaidBack> = {}): PaidBack => ({ interval: MONDAY, client: "box", session, model: null, budget: session, kind, allowance: kind === "returning" ? null : `${kind}-1`, percent, ...rest });
const period = (charges: MeasuredPeriod["charges"]): MeasuredPeriod => ({ start: MONDAY, end: null, resetsAt: MONDAY + 7 * DAY, from: MONDAY, to: MONDAY + INTERVAL, divided: 20, before: 0, outside: 0, charges, workPerPercent: 1 });

suite("what allowances paid on a limit, as the pages of 0.2 show it", () => {
  test("is a part of each charge, never more than that, and refused when some of it was marked before", () => {
    const charges = [charge("a", 4), charge("b", 3), charge("a", 5, MONDAY + INTERVAL)];
    const marked = withPaid(charges, [payment("a", "returning", 1), payment("a", "override", 2), payment("b", "release", 9)]);
    assert.deepEqual(marked.map(({ paid, extra }) => [paid, extra]), [[3, 2], [3, undefined], [undefined, undefined]]);
    assert.equal(withPaid(charges, []), charges);
    assert.throws(() => withPaid(marked, [payment("a", "override", 1)]), /all of their payments at once/u);
  });

  test("counts a period's own payments only, apart by what paid, and ready work draws nothing from the reserve", () => {
    const paid = [payment("a", "override", 2), payment("b", "returning", 1), payment("b", "release", 4), payment("a", "override", 8, { interval: MONDAY - INTERVAL })];
    const counting = new Counting({ paidBack: () => paid }, { budgets: { now: () => ({ division: divided({ a: 50, b: 40 }), revision: 0 }) as never, limitedSince: () => 0 }, lent: () => new Map([["b", 3]]) });
    const noted = counting.noted(CLAUDE, period([]));
    assert.deepEqual([noted.drawn, [...noted.overrideUsed], [...noted.back], [...noted.parts], noted.paid.length], [3, [["override-1", 2]], [["b", 1]], [["b", 3]], 3]);
  });
});
