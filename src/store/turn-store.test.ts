import assert from "node:assert/strict";
import { test } from "node:test";

import type { Decided } from "../turns/types.ts";
import { TurnStore } from "./turn-store.ts";

const AT = Date.UTC(2027, 2, 5, 16) / 1000;
const decided = (run: string, rest: Partial<Decided> = {}): Decided => ({ workspace: "env-1", thread: "one", run, decision: "admitted", at: AT, why: null, since: null, reasons: [], reopens: null, continued: null, ...rest });

test("what was decided about a run is kept, and says since when its thread is held", () => {
  const store = new TurnStore(null);
  const refused: Partial<Decided> = { decision: "refused", since: AT, reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], reopens: { at: "2027-03-10T09:00:00Z", about: false } };
  store.decide(decided("1", refused));
  store.decide(decided("2", { ...refused, thread: "two", at: AT + 1, since: AT - 60 }));
  store.decide(decided("3", { ...refused, at: AT + 5 }));
  assert.deepEqual(store.decided("env-1", "1"), decided("1", refused));
  assert.equal(store.decided("env-2", "1"), null, "another server can have a run of the same name");
  assert.deepEqual(store.heldRuns().map(({ run }) => run), ["2", "1", "3"]);
  assert.equal(store.heldSince("env-1", "one"), AT);
  store.decide(decided("4", { at: AT + 9 }));
  assert.equal(store.heldSince("env-1", "one"), null, "the last thing that was decided let it go on");
  assert.equal(store.heldSince("env-1", "none"), null);
  store.forget(AT + 2);
  assert.deepEqual(store.heldRuns().map(({ run }) => run), ["3"]);
});
