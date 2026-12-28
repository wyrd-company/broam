import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { inProportion, shareOut, spareOf, totalOf } from "./lending.ts";

suite("the arithmetic of lending", () => {
  test("a budget lends neither what it used, nor what waits, nor the larger of what its pace and its estimate still take", () => {
    const own = { share: 20, ordinary: 5, adds: 6 };
    assert.equal(spareOf(own), 9);
    assert.equal(spareOf({ ...own, waiting: 2 }), 7);
    assert.equal(spareOf({ ...own, needs: 4 }), 9);
    assert.equal(spareOf({ ...own, needs: 8, waiting: 2 }), 5);
    assert.equal(spareOf({ ...own, waiting: 12 }), 0);
  });

  test("an amount is divided by weight, and by nothing when there is none", () => {
    assert.deepEqual([...inProportion(6, new Map([["a", 1], ["b", 2], ["c", 0]]))], [["a", 2], ["b", 4]]);
    assert.deepEqual([...inProportion(6, new Map([["a", 0]]))], []);
  });

  test("what is on course to be lent goes to the one that has borrowed least for its share, until the next has as little", () => {
    const wants = (id: string, share: number, borrowed: number, more: number) => ({ id, share, borrowed, wants: more });
    const shares = (amount: number, ...all: ReturnType<typeof wants>[]): unknown => [...shareOut(amount, all)].map(([id, part]) => [id, Math.round(part * 1000) / 1000]);
    // A has borrowed a tenth of its share. B comes first until it has too, and then both take two to one.
    assert.deepEqual(shares(5, wants("a", 20, 2, 50), wants("b", 10, 0, 50)), [["a", 2.667], ["b", 2.333]]);
    assert.deepEqual(shares(0.5, wants("a", 20, 2, 50), wants("b", 10, 0, 50)), [["a", 0], ["b", 0.5]]);
    // One that wants less leaves the rest.
    assert.deepEqual(shares(5, wants("a", 20, 0, 1), wants("b", 10, 0, 50)), [["a", 1], ["b", 4]]);
    assert.deepEqual(shares(50, wants("a", 20, 0, 1), wants("b", 10, 0, 2)), [["a", 1], ["b", 2]]);
    assert.deepEqual(shares(5, wants("a", 0, 0, 9), wants("b", 10, 0, 0)), []);
  });

  test("whoever wants what, no more is given than there is, and none than it wants", () => {
    let state = 3;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 3000; round++) {
      const all = ["a", "b", "c", "d"].map((id) => ({ id, share: random() < 0.1 ? 0 : random() * 40, borrowed: random() < 0.5 ? 0 : random() * 10, wants: random() * 12 - 2 }));
      const amount = random() * 20;
      const given = shareOut(amount, all);
      const wanted = totalOf(all.filter(({ share }) => share > 0).map(({ wants }) => Math.max(0, wants)));
      close(totalOf(given), Math.min(amount, wanted), 1e-6);
      const loads = all.filter(({ id, wants }) => given.has(id) && given.get(id)! < wants - 1e-6).map(({ id, share, borrowed }) => ({ got: given.get(id)!, load: (borrowed + given.get(id)!) / share }));
      for (const { got, load } of loads) if (got > 1e-6) assert.ok(loads.every((other) => other.load >= load - 1e-6), "nobody has less who still wants some");
      for (const { id, wants } of all) assert.ok((given.get(id) ?? 0) <= Math.max(0, wants) + 1e-6);
    }
  });
});
