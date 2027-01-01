import assert from "node:assert/strict";
import { test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { ResetEvent } from "../interface/gate-events.generated.ts";
import { DAY, HOUR } from "../pools/types.ts";
import type { HeldReset } from "../store/store.ts";
import { resetEvents } from "./resets.ts";

const said = (claude: number, fable: number, held: Partial<HeldReset>, resetsIn = 3.5 * DAY): ResetEvent[] =>
  resetEvents([{ provider: "claude", expiresAt: null, count: 1, refills: ["7d", "7d-fable"], givesBack: false, ...held }], standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: claude }, resetsIn }), poolOf(limit("claude", "7d-fable"), { by: { a: fable }, resetsIn: 3 * DAY })]).pools.values(), MONDAY);

test("a held reset is said once in a week for the same reason, whichever limit is down to its reserve first", () => {
  const [first, second] = [said(92, 60, {})[0]!, said(60, 93, {})[0]!];
  assert.deepEqual([first.pool, second.pool], ["claude/7d", "claude/7d-fable"]);
  assert.equal(second.id, first.id);
  assert.notEqual(said(92, 60, {}, 3.6 * DAY)[0]!.id, first.id, "another week is another time to say it");
});

test("what is said names what the reset is for, and two kinds that expire together are said apart", () => {
  const expiresAt = MONDAY + 20 * HOUR;
  const fable = said(95, 95, { expiresAt, refills: ["7d-fable"] })[0]!;
  assert.deepEqual([fable.name, fable.refills, fable.because, fable.pool, fable["claim-by"]], ["Fable reset", ["claude/7d-fable"], "runs-out", "claude/7d-fable", fable.at]);
  const ids = [["7d-fable"], ["7d"], null].map((refills) => said(50, 50, { expiresAt, refills })[0]!.id);
  assert.deepEqual(ids, [`reset:claude:${expiresAt}:7d-fable:expires`, `reset:claude:${expiresAt}:7d:expires`, `reset:claude:${expiresAt}:expires`]);
  assert.deepEqual(said(95, 20, { refills: ["7d-fable"] }), [], "a Fable reset is not said because Claude's week runs out");
});
