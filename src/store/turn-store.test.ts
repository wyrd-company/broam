import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { Decided, Hold, Wait } from "../turns/types.ts";
import { TurnStore } from "./turn-store.ts";

const AT = Date.UTC(2027, 2, 5, 16) / 1000;
const decided = (run: string, rest: Partial<Decided> = {}): Decided => ({ workspace: "env-1", thread: "one", run, decision: "refused", at: AT, why: null, ...rest });
const wait = (run: string, rest: Partial<Wait> = {}): Wait => ({ workspace: "env-1", thread: "one", run, began: AT * 1000, state: "waiting", since: AT, reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], reopens: { at: "2027-03-10T09:00:00Z", about: false }, ...rest });
const hold = (id: string, rest: Partial<Hold> = {}): Hold => ({ id, workspace: "env-1", thread: "one", run: null, agent: "codex", session: `session of ${id}`, clients: ["agents/box"], model: null, reason: "no", reopensAt: AT, told: [AT], quietSince: null, waitsUntil: null, askedAt: 0, isUp: true, ...rest });

suite("what is kept of turns", () => {
  test("a thread waits after the run that was refused last, and no longer once that was let through", () => {
    const store = new TurnStore(null);
    store.decide(decided("1"), wait("1"));
    store.decide(decided("2", { thread: "two" }), wait("2", { thread: "two", since: AT - 60 }));
    assert.deepEqual([store.decided("env-1", "1"), store.wait("env-1", "one")], [decided("1"), wait("1")]);
    assert.deepEqual([store.decided("env-2", "1"), store.wait("env-2", "one")], [null, null], "another server can have a run of the same name");
    assert.deepEqual(store.waits().map(({ run }) => run), ["2", "1"], "in the order in which they began to wait");
    store.decide(decided("3"), wait("3"));
    store.decide(decided("1", { decision: "admitted" }));
    store.decide(decided("0"), wait("0", { began: AT * 1000 - 1 }));
    assert.equal(store.wait("env-1", "one")?.run, "3", "what comes late of an earlier run changes nothing");
    store.decide(decided("3", { decision: "admitted" }));
    assert.equal(store.wait("env-1", "one"), null);
  });

  test("a hold is kept from before it is sent until it is gone and nothing of its thread waits", () => {
    const store = new TurnStore(null);
    for (const id of ["asked", "up", "ending", "gone"]) store.keepHold(hold(id, { isUp: id !== "asked" }));
    store.endHold("ending", null);
    store.endHold("gone", AT * 1000);
    assert.deepEqual(store.holds().map(({ hold: { id }, state }) => [id, state]).sort(), [["asked", "asked"], ["ending", "ending"], ["up", "up"]]);
    assert.deepEqual(store.holdsOf("env-1", "one", AT * 1000 + 1).map(({ id }) => id).sort(), ["asked", "ending", "up"]);
    assert.equal(store.holdsOf("env-1", "one", AT * 1000).length, 4);
    store.keepWait(wait("1"));
    store.forget(AT + 1);
    assert.equal(store.hold("gone")?.id, "gone");
    store.moveWait(wait("1", { state: "sent" }), null);
    store.moveWait(wait("0"), wait("2"));
    assert.equal(store.wait("env-1", "one")?.run, "1", "what was meant for another one changes nothing");
    store.moveWait(wait("1"), null);
    store.forget(AT + 1);
    assert.equal(store.hold("gone"), null);
    assert.equal(store.hold("up")?.id, "up");
  });

  test("a refusal says something of one run alone", () => {
    const store = new TurnStore(null);
    store.keepHold(hold("a"));
    store.keepHold(hold("b", { thread: "two" }));
    store.addRefusals([{ id: 7, hold: "a", at: 1 }, { id: 8, hold: "b", at: 2 }, { id: 9, hold: "a", at: 3 }]);
    store.addRefusals([{ id: 9, hold: "a", at: 3 }]);
    assert.deepEqual(store.openRefusals("env-1", "one").map(({ id }) => id), [7, 9]);
    store.joinRefusal({ id: 7, hold: "a", at: 1 }, null);
    assert.deepEqual(store.openRefusals("env-1", "one").map(({ id, hold: of, at }) => [id, of, at]), [[9, "a", 3]]);
    store.decide(decided("1"), wait("1"), { id: 9, hold: "a", at: 3 });
    assert.deepEqual([store.openRefusals("env-1", "one"), store.openRefusals("env-1", "two").length], [[], 1]);
    store.forget(AT);
    assert.equal(store.lastRefusal(), 9, "the last one says where to go on");
  });
});
