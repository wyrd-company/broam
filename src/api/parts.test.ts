import assert from "node:assert/strict";
import { test } from "node:test";

import { Refused } from "../budgets/budgets.ts";
import { inParts, list, ROOM, sizeOf } from "./parts.ts";

interface Thing {
  readonly id: string;
  readonly text: string;
}
const things = (name: string, count: number, size = 300): Thing[] => Array.from({ length: count }, (_, index) => ({ id: `${name}-${index}`, text: "é".repeat(size) }));
const idOf = ({ id }: Thing): string => id;

test("lists that are too long for one answer come in parts that have everything once, in its order", () => {
  const lists = { one: list(things("one", 400), idOf), none: list([] as Thing[], idOf), other: list(things("other", 300), idOf) };
  const beside = { at: "2027-03-07T10:00:00Z" };
  const found = { one: [] as Thing[], none: [] as Thing[], other: [] as Thing[] };
  let parts = 0;
  for (let after: string | undefined; ; parts++) {
    const { next, ...part } = inParts(lists, after, beside);
    assert.ok(sizeOf({ ...beside, ...part, next }) <= ROOM + 1024, `part ${parts}`);
    for (const name of ["one", "none", "other"] as const) found[name].push(...part[name]);
    if (next === null) break;
    assert.ok(next.length <= 500);
    after = next;
  }
  assert.deepEqual(found, { one: lists.one.items, none: [], other: lists.other.items });
  assert.equal(parts, 2, "400 KiB and a little");
  assert.deepEqual(inParts({ one: list(things("one", 2), idOf) }, undefined, beside), { one: things("one", 2), next: null });
});

test("a part goes on after the last thing of the one before, wherever that is by now", () => {
  const all = things("one", 10, 10);
  const room = sizeOf({ one: all.slice(0, 4) }) + 1;
  const { one: first, next } = inParts({ one: list(all, idOf) }, undefined, {}, room);
  assert.deepEqual(first.map(idOf), all.slice(0, 4).map(idOf));
  const begins = (items: readonly Thing[]): string => inParts({ one: list(items, idOf) }, next!, {}, room).one[0]!.id;
  assert.equal(begins(all), "one-4");
  assert.equal(begins([...things("new", 3), ...all]), "one-4", "something came before it");
  assert.equal(begins(all.filter(({ id }) => id !== "one-3")), "one-4", "it is gone, so its place counts");
  assert.deepEqual(inParts({ one: list(all.slice(0, 2), idOf) }, next!, {}, room), { one: [], next: null });
});

test("one thing is given whole, however large it is, and a place that Broam never gave is refused", () => {
  const all = [...things("large", 2, 5000), ...things("small", 1)];
  const parts: string[][] = [];
  for (let after: string | undefined; ; ) {
    const { one, next } = inParts({ one: list(all, idOf) }, after, {}, 1000);
    parts.push(one.map(idOf));
    if (next === null) break;
    after = next;
  }
  assert.deepEqual(parts, [["large-0"], ["large-1"], ["small-0"]]);
  for (const after of ["x", "bnVsbA", Buffer.from(JSON.stringify(["other", 1, "a"])).toString("base64url"), Buffer.from(JSON.stringify(["one", -1, "a"])).toString("base64url")]) {
    assert.throws(() => inParts({ one: list(all, idOf) }, after, {}), (error) => error instanceof Refused && error.refusal.code === "invalid-call");
  }
});
