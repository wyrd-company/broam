import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { WEEK } from "../pools/types.ts";
import { override } from "../../tests/standing.ts";
import { overrideNote, pauseNote, toldOf } from "./words.ts";

suite("what a coding agent is told", () => {
  test("of a place that has no known time is that, beside the one that the gateway has to have", () => {
    const decision = { reasons: [{ kind: "narrowed", text: "Another automated run holds Storefront's one place on Claude's week", pool: null, reservation: null }], reopens: null, atLatest: new Date((MONDAY + WEEK) * 1000).toISOString() } as const;
    assert.deepEqual(toldOf(decision, MONDAY), {
      reason: "Another automated run holds Storefront's one place on Claude's week. Opens as soon as that run has ended",
      reopensAt: MONDAY + WEEK,
    });
    assert.doesNotMatch(pauseNote(decision), /until/u);
    // With another reason beside it, the end of that run alone promises nothing.
    const both = { ...decision, reasons: [...decision.reasons, { kind: "short-pool", text: "Claude's 5-hour limit is nearly full, at 97%", pool: "claude/5h", reservation: null }] } as const;
    assert.deepEqual(toldOf(both, MONDAY), {
      reason: "Another automated run holds Storefront's one place on Claude's week. Claude's 5-hour limit is nearly full, at 97%. It has no known time, and goes on by itself as soon as it can",
      reopensAt: MONDAY + WEEK,
    });
  });

  test("of an override is how much it allows in all, what is left of it and until when", () => {
    const until = "until 2027-03-08 09:00 UTC";
    assert.equal(overrideNote([override("t", 12.5, { granted: 30 })]), `A person lets this thread use $30 in all, beyond its budget, ${until}. About $12.50 of that is left. Stop at a good point if it is not enough.`);
    assert.equal(overrideNote([override("t", 10, { granted: 30 }), override("t", 20, { granted: 20, until: MONDAY + 60 })]), `A person lets this thread use $50 in all, beyond its budget, ${until}. About $30 of that is left. Stop at a good point if it is not enough.`);
    assert.equal(overrideNote([override("t", 10), override("t", Infinity, { amount: "no-limit", granted: Infinity, until: MONDAY + 3600 })]), "A person lets this thread go on without a limit until 2027-03-01 10:00 UTC.");
    assert.equal(overrideNote([override("t", Infinity, { granted: Infinity })]), `A person lets this thread go on beyond its budget ${until}. Stop at a good point if it is not enough.`, "nobody knows yet what its amount comes to");
  });
});
