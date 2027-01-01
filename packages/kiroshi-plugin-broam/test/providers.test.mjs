import assert from "node:assert/strict";
import { test } from "node:test";
import { insideFirst, partOfWeek, pressingProvider, providerColumns, providerPools, shareWarning, stopTime } from "../src/frontend/providers.mjs";

const day = (n) => `2027-03-0${n}T10:00:00Z`;
const pool = (id, inside = null) => ({ id, inside, provider: id.split("/")[0], used: 60, "began-at": day(1), "plan-until": day(5) });
const outer = pool("claude/week");
const inner = pool("claude/fable", { pool: outer.id, part: 50 });
const other = pool("codex/week");
const slice = (p, used, dayNumber) => ({ pool: p.id, own: { used, share: 10, state: "open", "runs-out-at": day(dayNumber) } });

test("only a known part changes a figure, to a tenth, never an unknown or an input", () => {
  assert.equal(partOfWeek(inner, 45.4), 22.7);
  assert.equal(partOfWeek(inner, null), null);
  assert.equal(partOfWeek(pool("a/b", { part: 40 }), 24.9), 10);
  assert.equal(partOfWeek(pool("a/b", { part: null }), 45.4), 45.4);
  assert.deepEqual(providerPools({ pools: [outer, inner, other] }, outer.id), [outer.id, inner.id]);
});

test("a closed budget wins, otherwise only the earliest near-exhaustion before the plan opens a wide column", () => {
  const b = { pools: [slice(outer, 9, 4), slice(inner, 8.9, 2), slice(other, 9.5, 3)] };
  const division = { pools: [outer, inner, other], budgets: [b] };
  const page = { providers: [{ id: "claude", pools: [outer.id, inner.id] }, { id: "codex", pools: [other.id] }] };
  const columns = new Map();
  const opened = (wide) => providerColumns(page, division, { wide, columns }).map((c) => c.open);
  assert.deepEqual(opened(false), [false, false]);
  assert.deepEqual(opened(true), [false, true]);
  columns.set("codex", false);
  assert.deepEqual(opened(true), [false, false]);
  assert.ok(insideFirst(inner, division, b));
  b.pools[0].own.state = "closed";
  assert.equal(pressingProvider(division), "claude");
  assert.equal(shareWarning(outer, slice(outer, 9.5, 5).own), false);
  assert.equal(shareWarning({ ...outer, "began-at": null }, b.pools[0].own), false);
});

test("a nested limit shows when it stops work first, including a pool already down to the reserve", () => {
  const division = { pools: [outer, inner], reserve: { pools: [{ pool: inner.id, left: 10 }] } };
  assert.equal(insideFirst(inner, division), false);
  assert.equal(insideFirst({ ...inner, "reaches-reserve-at": day(4) }, division), true);
  assert.equal(stopTime({ ...inner, used: 90 }, division), -Infinity);
});
