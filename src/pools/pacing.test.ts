import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { assertFitsSchema } from "../../tests/definition.ts";
import { at, CLAUDE, divided, limit, poolOf, standing, type Around, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { ProviderPacing } from "../interface/http-api.generated.ts";
import { pacingOf } from "./pacing.ts";
import type { Pool } from "./pools.ts";
import { DAY, HOUR } from "./types.ts";

const GEMINI = limit("antigravity", "gemini-weekly");
const SHORT = limit("claude", "5h", 5 * HOUR);
const FABLE = limit("claude", "7d-fable");

function pacing(pools: readonly Pool[], around: Around = {}, rest: Partial<Parameters<typeof pacingOf>[0]> = {}): ProviderPacing[] {
  const stand = standing(divided({ a: 40 }), pools, around);
  const found = pacingOf({ standing: stand, measured: stand.measured.pools, models: [], heldResets: [], corrections: [], now: MONDAY, ...rest });
  for (const one of found) assertFitsSchema("ProviderPacing", one);
  return found;
}

suite("how each provider's week goes against time", () => {
  test("says what the design's example does", () => {
    const [one] = pacing([poolOf(GEMINI, { used: 10, resetsIn: DAY })], { combined: { rates: new Map([["antigravity/gemini-weekly", 30]]), windfalls: new Map([["antigravity/gemini-weekly", { expiring: 1971.43, refill: 0 }]]) } });
    assert.deepEqual(
      [one!.label, one!["used-pct"], one!["elapsed-pct"], one!["pace-delta-pct"], one!["hours-to-reset"], one!["weekly-capacity-usd"], one!["windfall-usd"], one!.urgency, one!.guard, one!["resets-at"]],
      ["Antigravity · Gemini", 10, 85.7, -75.7, 24, 3000, 1971.43, "high-surplus", "open", at(DAY)],
    );
  });

  test("says how to choose: first what stops work, then what would be lost, and then the pace", () => {
    // Half the week has passed.
    const urgency = (used: Used, around: Around = {}) => pacing([poolOf(CLAUDE, { resetsIn: 3.5 * DAY, ...used })], around)[0]!.urgency;
    assert.deepEqual([90, 85, 60, 59.9, 40.1, 40].map((used) => urgency({ used })), ["exhausted", "scarce", "ahead", "on-pace", "on-pace", "surplus"]);
    const windfalls = { combined: { windfalls: new Map([["claude/7d", { expiring: 0, refill: 1 }]]) } };
    assert.deepEqual([urgency({ used: 60 }, windfalls), urgency({ used: 86 }, windfalls)], ["high-surplus", "scarce"]);
    assert.deepEqual([urgency({ used: null }), urgency({ used: 10, hasBegun: false })], [null, null]);
  });

  test("a shorter limit, and the week that another is inside, guard it too", () => {
    const [claude, fable] = pacing([poolOf(CLAUDE, { used: 91 }), poolOf(FABLE, { used: 5 }), poolOf(SHORT, { used: 20, resetsIn: HOUR })]);
    assert.deepEqual([claude!.guard, fable!.guard, fable!.inside!.pool], ["closed", "closed", "claude/7d"]);
    const [short] = pacing([poolOf(CLAUDE, { used: 20 }), poolOf(SHORT, { used: 96, resetsIn: HOUR })]);
    assert.deepEqual([short!.guard, short!.urgency, short!.reopens, short!["short-limits"][0]!["used-pct"]], ["closed", "exhausted", { at: at(HOUR), about: false }, 96]);
  });

  test("names what time reservations keep of its shorter limits, its promotion and its held resets", () => {
    const reservations = [{ id: "tr_1", budget: "a", name: "Lesson", providers: ["claude"], reservedPct: 30, tz: "UTC", durationMin: 60, releaseIdleMin: null, enabled: true, kind: "once", startAt: MONDAY }] as const;
    const promotions = [{ of: "claude/7d", account: CLAUDE.account, at: MONDAY - DAY, until: MONDAY + DAY, factor: 2, goneAt: null }];
    const [one] = pacing([poolOf(CLAUDE, { used: 20 }), poolOf(SHORT, { used: 10, resetsIn: HOUR })], { reservations, promotions }, { heldResets: [{ provider: "claude", refills: ["7d"], count: 2, expiresAt: MONDAY + 12 * HOUR }, { provider: "codex", refills: null, count: 1, expiresAt: null }] });
    assert.deepEqual([one!["short-limits"][0]!["reserved-pct"], one!.promotion, one!["held-resets"].map(({ count, because }) => [count, because])], [30, { factor: 2, until: at(DAY) }, [[2, "expires"]]]);
  });

  test("a week whose work says nothing yet has no capacity, and one that was never read says so", () => {
    const [one] = pacing([poolOf(CLAUDE, { used: null })], { combined: { rates: new Map(), capacity: null } });
    assert.deepEqual([one!["weekly-capacity-usd"], one!["used-pct"], one!["windfall-usd"]], [null, null, 0]);
  });
});
