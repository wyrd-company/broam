import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { pay, reserveLeft } from "./payments.ts";

const NOTHING = { override: 0, release: 0, returning: 0, share: 0, loan: 0 };

suite("what pays for a charge", () => {
  test("the override comes first, then a release, a returning lender, the share, and a loan last", () => {
    assert.deepEqual(pay(15, { override: 1, release: 2, returning: 3, share: 20, ordinary: 16 }), { override: 1, release: 2, returning: 3, share: 4, loan: 5 });
    assert.deepEqual(pay(5, { override: 2, share: 20, ordinary: 18 }), { ...NOTHING, override: 2, share: 2, loan: 1 });
    assert.deepEqual(pay(1, { returning: 2.25, share: 20, ordinary: 17.5 }), { ...NOTHING, returning: 1 });
    assert.deepEqual(pay(1, { release: 2, share: 20, ordinary: 20 }), { ...NOTHING, release: 1 });
    assert.deepEqual(pay(1, { override: 1, release: 1, returning: 1, share: 20, ordinary: 0 }), { ...NOTHING, override: 1 });
    assert.deepEqual(pay(1, { release: 1, returning: 1, share: 20, ordinary: 0 }), { ...NOTHING, release: 1 });
  });

  test("a share that is used up pays nothing, and one that was lowered below its use pays nothing back", () => {
    assert.deepEqual(pay(3, { share: 20, ordinary: 20 }), { ...NOTHING, loan: 3 });
    assert.deepEqual(pay(3, { share: 15, ordinary: 20 }), { ...NOTHING, loan: 3 });
  });

  test("a release is drawn down by what it paid, and not by what an override paid", () => {
    assert.deepEqual(pay(2.5, { override: 2, release: 0.75, share: 20, ordinary: 24 }), { ...NOTHING, override: 2, release: 0.5 });
  });

  test("an override and a returning lender in one interval: the override first, then the lender with what the reserve has left", () => {
    assert.equal(reserveLeft({ reserve: 10, drawn: 0, used: 90 }), 10); // Both turns began when 10 were left.
    const { override } = pay(8, { override: 8, share: 30, ordinary: 37.5 });
    const left = reserveLeft({ reserve: 10, drawn: override, used: 98 });
    assert.equal(left, 2);
    // What is missing comes from its share.
    assert.deepEqual(pay(3, { returning: Math.min(3, left), share: 20, ordinary: 15 }), { ...NOTHING, returning: 2, share: 1 });
  });

  test("an override larger than the reserve goes on into what the pool has left", () => {
    assert.deepEqual(pay(12, { override: 12, share: 30, ordinary: 37.5 }), { ...NOTHING, override: 12 });
    assert.equal(reserveLeft({ reserve: 10, drawn: 12, used: 92 }), 0);
  });

  test("what is left of the reserve is never more than the pool has left", () => {
    assert.equal(reserveLeft({ reserve: 10, drawn: 3, used: 90 }), 7);
    assert.equal(reserveLeft({ reserve: 10, drawn: 3, used: 96 }), 4);
    assert.equal(reserveLeft({ reserve: 10, drawn: 0, used: 100 }), 0);
  });
});
