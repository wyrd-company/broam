import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { limit } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { capacityOf, rateNow } from "./capacity.ts";
import type { Learned } from "./measure.ts";
import type { RecordedPromotion } from "./promotions.ts";
import { DAY, HOUR } from "./types.ts";

const [CLAUDE, FABLE, CODEX, SHORT] = [limit("claude", "7d"), limit("claude", "7d-fable"), limit("codex", "7d"), limit("claude", "5h", 5 * HOUR)];
/** What was learned, with when the last five points rose. */
const learned = (figure: number, since = MONDAY - 3 * DAY, rest: Partial<Learned> = {}): Learned => ({ since: MONDAY - 20 * DAY, stretches: [figure], low: [], latest: { since, to: since + HOUR }, ...rest });
const promotion = (at: number, until: number, factor = 2): RecordedPromotion => ({ of: "claude/7d", account: "claude-1", at, until, factor, goneAt: null });

suite("combined capacity", () => {
  test("adds up the weeks that are inside no other, each once", () => {
    const pools = [{ limit: CLAUDE, learned: learned(20) }, { limit: FABLE, learned: learned(10) }, { limit: CODEX, learned: learned(5) }, { limit: SHORT, learned: learned(99) }];
    const { total, rates, unlearned } = capacityOf(pools, [], MONDAY);
    assert.deepEqual([total, [...rates], unlearned], [2500, [["claude/7d", 20], ["claude/7d-fable", 10], ["codex/7d", 5]], []]);
  });

  test("is unknown until one week has shown what it takes, and leaves out and names the others until they have", () => {
    assert.deepEqual(capacityOf([{ limit: CLAUDE, learned: null }, { limit: FABLE, learned: learned(10) }], [], MONDAY).total, null, "what is inside another says nothing of that");
    const { total, unlearned } = capacityOf([{ limit: CLAUDE, learned: learned(20) }, { limit: CODEX, learned: null }], [], MONDAY);
    assert.deepEqual([total, unlearned], [2000, ["codex/7d"]]);
  });
});

suite("what one percent takes under a promotion", () => {
  const begins = MONDAY - 2 * DAY;
  const during = promotion(begins, MONDAY + DAY);
  const over = promotion(begins, MONDAY - HOUR);

  test("is multiplied only until five points that rose under it say it themselves", () => {
    assert.equal(rateNow(learned(10), [during], MONDAY), 20);
    assert.equal(rateNow(learned(20, begins), [during], MONDAY), 20, "never twice");
    assert.equal(rateNow(learned(10), [promotion(MONDAY + 1, MONDAY + DAY)], MONDAY), 10, "nor before it was recorded");
  });

  test("is divided from its end until five points after that say it", () => {
    assert.equal(rateNow(learned(20, begins), [over], MONDAY), 10);
    assert.equal(rateNow(learned(20, MONDAY - 2 * HOUR), [over], MONDAY), 10, "points that rose across the end are a mixture");
    assert.equal(rateNow(learned(11, MONDAY - HOUR), [over], MONDAY), 11);
    assert.equal(rateNow(learned(10, begins, { since: MONDAY - HOUR }), [over], MONDAY), 10, "where the end was counted it is in the figure already");
  });

  test("stays what it was when fewer than five points rose under it", () => {
    assert.equal(rateNow(learned(10), [over], MONDAY), 10);
  });

  test("is unknown as long as nothing was learned, and takes what 0.2 had learned as from before", () => {
    assert.deepEqual([rateNow(null, [during], MONDAY), rateNow(learned(10, 0, { stretches: [] }), [], MONDAY)], [null, null]);
    const { latest: _, ...old } = learned(10);
    assert.equal(rateNow(old, [during], MONDAY), 20);
  });
});
