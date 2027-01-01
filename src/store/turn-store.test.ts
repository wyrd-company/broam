import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { Decided, Hold, Wait } from "../turns/types.ts";
import { TurnStore } from "./turn-store.ts";

const AT = Date.UTC(2027, 2, 5, 16) / 1000;
const decided = (run: string, rest: Partial<Decided> = {}): Decided => ({ workspace: "env-1", thread: "one", run, decision: "refused", at: AT, why: null, clearSince: null, ...rest });
const wait = (run: string, rest: Partial<Wait> = {}): Wait => ({ workspace: "env-1", thread: "one", run, began: AT * 1000, state: "waiting", since: AT, pool: "claude/7d", reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], model: "claude-opus-5-6", reopens: { at: "2027-03-10T09:00:00Z", about: false }, ...rest });
const hold = (id: string, rest: Partial<Hold> = {}): Hold => ({ id, workspace: "env-1", thread: "one", agent: "codex", session: `session of ${id}`, clients: ["agents/box"], model: null, pool: "codex/7d", reason: "no", reopensAt: AT, quietSince: null, waitsUntil: null, askedAt: 0, isUp: true, ...rest });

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

  test("keeps a thread's start models across reuse and keeps isPersonRun with its wait", () => {
    const store = new TurnStore(null);
    store.saveStart({ workspace: "env-1", thread: "one", models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }, { instance: "codex", model: "gpt-6.2-sol" }], messageIds: ["start-msg-1"], at: AT });
    assert.deepEqual(store.startOf("env-1", "one")?.models.map(({ instance }) => instance), ["claudeAgent", "codex"]);
    // Reusing the thread updates its allowed models while keeping earlier start message IDs recognized.
    store.saveStart({ workspace: "env-1", thread: "one", models: [{ instance: "codex", model: "gpt-6.2-sol" }], messageIds: ["start-msg-2"], at: AT + 60 });
    assert.deepEqual(store.startOf("env-1", "one")?.models, [{ instance: "codex", model: "gpt-6.2-sol" }]);
    assert.deepEqual(store.startOf("env-1", "one")?.messageIds, ["start-msg-1", "start-msg-2"]);

    store.keepWait(wait("1", { isPersonRun: true, endedMove: 12 }));
    assert.equal(store.wait("env-1", "one")?.isPersonRun, true);
    assert.equal(store.wait("env-1", "one")?.endedMove, 12);
    // Updating the same wait run via moveWait or decide preserves endedMove and isPersonRun monotonically.
    store.moveWait(wait("1"), wait("1", { model: "claude-fable-5-1" }));
    assert.deepEqual([store.wait("env-1", "one")?.isPersonRun, store.wait("env-1", "one")?.endedMove], [true, 12]);
    store.decide(decided("1"), wait("1", { endedMove: 8 }));
    assert.deepEqual([store.wait("env-1", "one")?.isPersonRun, store.wait("env-1", "one")?.endedMove], [true, 12]);
    store.moveWait(wait("1"), wait("1", { endedMove: 15 }));
    assert.equal(store.wait("env-1", "one")?.endedMove, 15);
    store.decide(decided("1", { decision: "asked" }), wait("1"));
    assert.deepEqual([store.decided("env-1", "1")?.decision, store.wait("env-1", "one")?.endedMove], ["asked", 15]);
    assert.equal(store.decided("env-1", "1")?.endActed, undefined);
    store.markEndActed("env-1", "1");
    assert.equal(store.decided("env-1", "1")?.endActed, true);
    // Moving to a newer wait run clears the old run's flags.
    store.decide(decided("2"), wait("2", { began: AT * 1000 + 1 }));
    assert.deepEqual([store.wait("env-1", "one")?.isPersonRun, store.wait("env-1", "one")?.endedMove], [undefined, undefined]);
    store.moveWait(wait("2"), null);
    assert.equal(store.wait("env-1", "one"), null);

    // Single authoritative `question` row per thread is monotonic by order number, survives without a wait row, and forgets with its workspace.
    assert.equal(store.question("env-1", "draft-t"), null);
    store.saveQuestion({ workspace: "env-1", thread: "draft-t", number: 7, heldRun: null, message: "m7", run: "r7", began: AT * 1000, agent: "claude-code", session: "s7", model: "claude-opus-5-6", boundFrom: AT * 1000, state: "asked" });
    store.saveQuestion({ workspace: "env-1", thread: "draft-t", number: 3, heldRun: null, message: "m3", run: null, began: null, agent: null, session: null, model: null, boundFrom: null, state: "gone" });
    assert.deepEqual(store.question("env-1", "draft-t"), { workspace: "env-1", thread: "draft-t", number: 7, heldRun: null, message: "m7", run: "r7", began: AT * 1000, agent: "claude-code", session: "s7", model: "claude-opus-5-6", boundFrom: AT * 1000, state: "asked" });
    store.saveQuestion({ workspace: "env-1", thread: "draft-t", number: 7, heldRun: null, message: "m7", run: "r7", began: AT * 1000, agent: "claude-code", session: "s7", model: "claude-opus-5-6", boundFrom: AT * 1000, state: "owed" });
    assert.equal(store.question("env-1", "draft-t")?.state, "owed");
    assert.equal(store.questions().length, 1);
    store.forgetWorkspace("env-1");
    assert.equal(store.question("env-1", "draft-t"), null);
  });

  test("run_span records write-once begin, write-once hook admission, and write-once end for both reservations and interval reserve accounting", () => {
    const store = new TurnStore(null);
    // Look sees the question run first (classified as asked with needNumber, needAdmittedAt null).
    store.recordRunBegan("env-1", "t1", "ask-1", AT + 12, { provider: "claude", kind: "asked", needNumber: 7, needAdmittedAt: null, beganMs: (AT + 12) * 1000 + 250 });
    // Begin hook then admits the question: stamps needAdmittedAt once without mutating provider, kind, needNumber, beganAt, or beganMs.
    store.recordRunBegan("env-1", "t1", "ask-1", AT + 15, { provider: "codex", kind: "asked", needNumber: 99, needAdmittedAt: AT + 15, beganMs: (AT + 5) * 1000 });
    // Subsequent call must never overwrite needAdmittedAt or any begin field.
    store.recordRunBegan("env-1", "t1", "ask-1", AT + 99, { provider: "codex", kind: "ordinary", needNumber: null, needAdmittedAt: AT + 99, beganMs: (AT + 5) * 1000 });
    // Non-asked span must never receive needAdmittedAt even if passed later.
    store.recordRunBegan("env-1", "t1", "ord-1", AT + 13, { provider: "claude", kind: "ordinary", needNumber: null, needAdmittedAt: AT + 13, beganMs: (AT + 13) * 1000 });
    store.recordRunBegan("env-1", "t1", "ord-1", AT + 16, { provider: "claude", kind: "asked", needNumber: 7, needAdmittedAt: AT + 16, beganMs: (AT + 16) * 1000 });
    // First end call records endedAt and endedMs; second end call never mutates them.
    store.recordRunEnded("env-1", "t1", "ask-1", AT + 25, (AT + 24) * 1000 + 999);
    store.recordRunEnded("env-1", "t1", "ask-1", AT + 99, (AT + 99) * 1000);
    // Ending an unknown run creates no span.
    store.recordRunEnded("env-1", "t1", "never-begun", AT + 30, (AT + 30) * 1000);

    assert.deepEqual(store.runSpans(), [
      {
        workspace: "env-1",
        thread: "t1",
        run: "ask-1",
        provider: "claude",
        model: null,
        origin: null,
        kind: "asked",
        needNumber: 7,
        needAdmittedAt: AT + 15,
        refusedAt: null,
        beganAt: AT + 12,
        endedAt: AT + 25,
        beganMs: (AT + 12) * 1000 + 250,
        endedMs: (AT + 24) * 1000 + 999,
      },
      {
        workspace: "env-1",
        thread: "t1",
        run: "ord-1",
        provider: "claude",
        model: null,
        origin: null,
        kind: "ordinary",
        needNumber: null,
        needAdmittedAt: null,
        refusedAt: null,
        beganAt: AT + 13,
        endedAt: null,
        beganMs: (AT + 13) * 1000,
        endedMs: null,
      },
    ]);
    assert.deepEqual(store.runSpansOfThread("env-1", "t1"), [
      { run: "ask-1", beganAt: AT + 12, endedAt: AT + 25 },
      { run: "ord-1", beganAt: AT + 13, endedAt: null },
    ]);
    store.forget(AT + 40);
    assert.deepEqual(store.runSpans(), []);
  });
});

test("the first and the last turn that went ahead are kept until a hook asks again", () => {
  const store = new TurnStore(null);
  for (const began of [200, 100, 300]) store.wentAhead("box", "codex", began);
  assert.deepEqual(store.asking("box"), [{ instance: "codex", at: 0, unasked: 3, since: 100, latest: 300 }]);
  store.hookAsked("box", "codex", 400_000);
  assert.deepEqual(store.asking("box"), [{ instance: "codex", at: 400_000, unasked: 0, since: null, latest: null }]);
  store.close();
});
