import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { Decided, Hold, Wait } from "../turns/types.ts";
import { TurnStore } from "./turn-store.ts";

const AT = Date.UTC(2027, 2, 5, 16) / 1000;
const decided = (run: string, rest: Partial<Decided> = {}): Decided => ({ workspace: "env-1", thread: "one", run, decision: "refused", at: AT, why: null, clearSince: null, ...rest });
const wait = (run: string, rest: Partial<Wait> = {}): Wait => ({ workspace: "env-1", thread: "one", run, began: AT * 1000, state: "waiting", since: AT, reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], model: "claude-opus-5-6", reopens: { at: "2027-03-10T09:00:00Z", about: false }, ...rest });
const hold = (id: string, rest: Partial<Hold> = {}): Hold => ({ id, workspace: "env-1", thread: "one", agent: "codex", session: `session of ${id}`, clients: ["agents/box"], model: null, reason: "no", reopensAt: AT, quietSince: null, waitsUntil: null, askedAt: 0, isUp: true, ...rest });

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
    assert.equal(store.holdsOf("env-1", "one", 0).some(({ id }) => id === "gone"), true);
    store.moveWait(wait("1", { state: "sent" }), null);
    store.moveWait(wait("0"), wait("2"));
    assert.equal(store.wait("env-1", "one")?.run, "1", "what was meant for another one changes nothing");
    store.moveWait(wait("1"), null);
    store.forget(AT + 1);
    assert.equal(store.holdsOf("env-1", "one", 0).some(({ id }) => id === "gone"), false);
    assert.equal(store.holdsOf("env-1", "one", 0).some(({ id }) => id === "up"), true);
  });

  test("remembers which overrides a thread's agent was told about and by which message or note, per thread", () => {
    const store = new TurnStore(null);
    assert.equal(store.isOverrideTold("env-1", "one", "override-1"), false);
    assert.equal(store.overrideToldBy("env-1", "one", "override-1"), null);
    store.markOverrideTold("env-1", "one", ["override-1", "override-2"], "broam:override:p1:one:message");
    store.markOverrideTold("env-1", "one", ["override-1"], "note:run-2");
    assert.equal(store.isOverrideTold("env-1", "one", "override-1"), true);
    assert.equal(store.overrideToldBy("env-1", "one", "override-1"), "broam:override:p1:one:message", "keeps the first delivery that told the agent");
    assert.equal(store.overrideToldBy("env-1", "one", "override-2"), "broam:override:p1:one:message");
    assert.equal(store.isOverrideTold("env-1", "two", "override-1"), false);
    assert.equal(store.isOverrideTold("env-2", "one", "override-1"), false);
  });

  test("remembers which overrides a dispatched Broam message names until its run begins or is dropped", () => {
    const store = new TurnStore(null);
    assert.equal(store.hasOverrideMessages("env-1", "one"), false);
    store.keepOverrideMessage("env-1", "one", "broam:override:p1:one:message", ["override-1", "override-2"]);
    assert.equal(store.hasOverrideMessages("env-1", "one"), true);
    assert.deepEqual(store.overrideMessage("env-1", "one", "broam:override:p1:one:message"), ["override-1", "override-2"]);
    assert.deepEqual(store.overrideMessage("env-1", "one", "other"), []);
    store.dropOverrideMessage("env-1", "one", "broam:override:p1:one:message");
    assert.equal(store.hasOverrideMessages("env-1", "one"), false);
    assert.deepEqual(store.overrideMessage("env-1", "one", "broam:override:p1:one:message"), []);
    store.keepOverrideMessage("env-1", "one", "broam:override:p2:one:message", ["override-3"]);
    store.markOverrideTold("env-1", "one", ["override-3"], "note:run-3");
    assert.equal(store.hasOverrideMessages("env-1", "one"), false);
  });
});
