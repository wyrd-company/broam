import assert from "node:assert/strict";
import { test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { DAY } from "../pools/types.ts";
import { resetEvents } from "./resets.ts";

test("a held reset is said once in a week for the same reason, whichever limit runs out first", () => {
  const FABLE = limit("claude", "7d-fable");
  const said = (claude: number, fable: number, resetsIn = 3.5 * DAY) =>
    resetEvents([{ provider: "claude", expiresAt: null, count: 1 }], standing(divided({ a: 90 }), [poolOf(CLAUDE, { by: { a: claude }, resetsIn }), poolOf(FABLE, { by: { a: fable }, resetsIn: 3 * DAY })]).pools.values(), MONDAY).map(({ id, pool }) => [id, pool]);
  const [[id, first], [other, second]] = [said(70, 60)[0]!, said(60, 80)[0]!];
  assert.deepEqual([first, second], ["claude/7d", "claude/7d-fable"]);
  assert.equal(other, id);
  assert.notEqual(said(70, 60, 3.6 * DAY)[0]![0], id, "another week is another time to say it");
});
