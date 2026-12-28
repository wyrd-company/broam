import assert from "node:assert/strict";
import { test } from "node:test";

import { roundedParts } from "./overview.ts";

test("the parts of a pool's use, each rounded to a tenth, add up to its use", () => {
  assert.deepEqual(roundedParts(10, [10 / 3, 10 / 3, 10 / 3]), [3.4, 3.3, 3.3]);
  assert.deepEqual(roundedParts(0, [0, 0]), [0, 0]);
  for (let whole = 0; whole < 100; whole += 7.3) {
    for (let cut = 0.01; cut < 1; cut += 0.037) {
      const parts = [whole * cut * 0.6, whole * cut * 0.4, whole * (1 - cut)];
      const rounded = roundedParts(whole, parts);
      assert.equal(Math.round(rounded.reduce((sum, part) => sum + part, 0) * 10), Math.round(whole * 10));
      rounded.forEach((part, index) => assert.ok(Math.abs(part - parts[index]!) < 0.1001));
    }
  }
});
