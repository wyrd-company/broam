import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { WEEK } from "../pools/types.ts";
import { pauseNote, toldOf } from "./words.ts";

suite("what a coding agent is told", () => {
  test("of a place that has no known time is that, beside the reset that the gateway has to have", () => {
    const decision = { reasons: [{ kind: "narrowed", text: "Another automated run holds Storefront's one place on Claude's week", pool: "claude/7d" }], reopens: null, atLatest: new Date((MONDAY + WEEK) * 1000).toISOString() } as const;
    assert.deepEqual(toldOf(decision, MONDAY), {
      reason: "Another automated run holds Storefront's one place on Claude's week. Opens as soon as that run has ended, and at the latest at the reset",
      reopensAt: MONDAY + WEEK,
    });
    assert.doesNotMatch(pauseNote(decision), /until/u);
    // With another reason beside it, the end of that run alone promises nothing.
    const both = { ...decision, reasons: [...decision.reasons, { kind: "short-pool", text: "Claude's 5-hour limit is nearly full, at 97%", pool: "claude/5h" }] } as const;
    assert.deepEqual(toldOf(both, MONDAY), {
      reason: "Another automated run holds Storefront's one place on Claude's week. Claude's 5-hour limit is nearly full, at 97%. It has no known time, and opens at the latest at the reset",
      reopensAt: MONDAY + WEEK,
    });
  });
});
