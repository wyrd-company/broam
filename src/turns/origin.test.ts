import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { recordRunsFromRead, TurnStore } from "../store/turn-store.ts";
import { idsAfter, idsOfAutoMove, idsOfMove, idsOfOverride, isAutomationRun, startModelsForRun } from "./going-on.ts";
import { idsOfNeed, needsIn } from "./need.ts";
import { broamHeldRunOf, classifyRunSpan, isAutomationMessage, isPersonMessage } from "./origin.ts";
import { hookEndsOwed, idsOfAsked, isCarryOnHeldBack, isQuestionSatisfied } from "./question.ts";
import type { Model, Question, RunRead, ThreadRead } from "./types.ts";

const runRead = (id: string, overrides: Partial<RunRead> = {}): RunRead => ({
  id,
  hasBegun: true,
  isOver: true,
  isQueued: false,
  askedAt: 2000,
  began: 2000,
  endedAt: 2100,
  limit: null,
  isFailed: false,
  isStopped: false,
  instance: "claudeAgent",
  model: "claude-opus-5-6",
  conversation: "conv-1",
  message: `msg-${id}`,
  createdBy: "user",
  scheduledTaskId: null,
  isWake: false,
  continues: null,
  isPrompt: true,
  hasWorked: true,
  canResume: true,
  ...overrides,
});

suite("single message origin rule and carry-on model resolution", () => {
  test("isPersonMessage and isAutomationMessage classify starts (even with t3c default createdBy=user), scheduled tasks, wakes, Broam messages, and people consistently", () => {
    const starts = [
      { messageId: "start-msg-a", runId: "r-start-a" },
      { messageId: "start-msg-b", runId: null },
    ];
    const startWithUserDefault = runRead("r-start-b", { message: "start-msg-b", createdBy: "user" });
    const startByRunIdOnly = runRead("r-start-a", { message: "delegated-unknown-msg", createdBy: "user" });
    const matchedStart = runRead("r-fresh-del", { message: "fresh-msg", createdBy: "user" });
    const scheduledWithUser = runRead("r-sched", { message: "sched-msg", createdBy: "user", scheduledTaskId: "task-1" });
    const agentRun = runRead("r-agent", { message: "agent-msg", createdBy: "agent" });
    const wakeRun = runRead("r-wake", { message: "wake-msg", createdBy: "user", isWake: true });
    const broamRun = runRead("r-broam", { message: idsOfAsked(5).message, createdBy: "user" });
    const systemRun = runRead("r-sys", { message: "sys-msg", createdBy: "system" });
    const personRun = runRead("r-person", { message: "human-msg", createdBy: "user" });

    assert.equal(isAutomationMessage(startWithUserDefault, starts), true);
    assert.equal(isPersonMessage(startWithUserDefault, starts), false, "t3c start with default createdBy=user is automation, not person");

    assert.equal(isAutomationMessage(startByRunIdOnly, starts), true);
    assert.equal(isPersonMessage(startByRunIdOnly, starts), false, "start matched by runId is automation, not person");

    assert.equal(isAutomationMessage(matchedStart, [], true), true);
    assert.equal(isPersonMessage(matchedStart, [], true), false, "start matched on hook is automation, not person");

    assert.equal(isAutomationMessage(scheduledWithUser, starts), true);
    assert.equal(isPersonMessage(scheduledWithUser, starts), false, "scheduled task is automation, not person");

    assert.equal(isAutomationMessage(agentRun, starts), true);
    assert.equal(isPersonMessage(agentRun, starts), false, "agent-authored run is automation, not person");

    assert.equal(isPersonMessage(wakeRun, starts), false, "background wake is not a person message");
    assert.equal(isPersonMessage(broamRun, starts), false, "Broam-sent message is not a person message");
    assert.equal(isPersonMessage(systemRun, starts), false, "system message is not a person message");

    assert.equal(isAutomationMessage(personRun, starts), false);
    assert.equal(isPersonMessage(personRun, starts), true, "ordinary user message is a person message");
  });

  test("r5093404954: a start sent with t3c default createdBy=user neither ends an owed question nor holds back carry-on", () => {
    const owed: Question = {
      workspace: "box",
      thread: "t1",
      number: 7,
      heldRun: "r-a",
      message: idsOfNeed("p7", "r-a").message,
      run: "r-ask",
      began: 1500,
      agent: "claude-code",
      session: "s1",
      model: "claude-opus-5-6",
      boundFrom: 1500,
      state: "owed",
    };
    const starts = [{ messageId: "start-b-msg", runId: null }];
    const askRun = runRead("r-ask", { message: owed.message, askedAt: 1500, began: 1500, endedAt: 1600 });
    const startBQueued = runRead("r-b-q", { message: "start-b-msg", createdBy: "user", askedAt: 2000, hasBegun: false, isOver: false, isQueued: true });
    const startBRunning = runRead("r-b", { message: "start-b-msg", createdBy: "user", askedAt: 2000, hasBegun: true, isOver: false });
    const schedRunning = runRead("r-sched", { message: "sched-msg", createdBy: "user", scheduledTaskId: "nightly", askedAt: 2000, hasBegun: true, isOver: false });
    const personQueued = runRead("r-p-q", { message: "person-msg", createdBy: "user", askedAt: 2000, hasBegun: false, isOver: false, isQueued: true });
    const personBegun = runRead("r-p", { message: "person-msg", createdBy: "user", askedAt: 2000, hasBegun: true, isOver: false });

    assert.equal(hookEndsOwed(owed, startBRunning, starts, true), false, "matched start hook must not end owed question");
    assert.equal(hookEndsOwed(owed, startBRunning, starts, false), false, "start known by message ID must not end owed question");
    assert.equal(hookEndsOwed(owed, schedRunning, starts, false), false, "scheduled task must not end owed question");
    assert.equal(isQuestionSatisfied(owed, [askRun, startBRunning], starts), false, "begun t3c start must not satisfy owed question");
    assert.equal(isCarryOnHeldBack(owed, [askRun, startBQueued], starts), false, "queued t3c start must not hold back carry-on");
    assert.equal(isCarryOnHeldBack(owed, [askRun, schedRunning], starts), false, "scheduled task must not hold back carry-on");

    // Genuine person message still holds back when queued and ends owed when begun or hooked.
    assert.equal(isCarryOnHeldBack(owed, [askRun, personQueued], starts), true, "queued newer person message holds back carry-on");
    assert.equal(isQuestionSatisfied(owed, [askRun, personBegun], starts), true, "begun newer person message satisfies owed question");
    assert.equal(hookEndsOwed(owed, personBegun, starts, false), true, "newer person hook ends owed question");
  });

  test("r5093405074: carry-on broam:asked:<n> and Broam dispatches resolve models strictly by question/heldRun, never adjacent Start B or person run", () => {
    const modelsA: readonly Model[] = [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ];
    const modelsB: readonly Model[] = [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "antigravity", model: "gemini-3.8-flash" },
    ];
    const starts = [
      { models: modelsA, messageId: "start-a-msg", runId: "r-a", at: 1 },
      { models: modelsB, messageId: "start-b-msg", runId: "r-b", at: 2 },
    ];
    const rA = runRead("r-a", { message: "start-a-msg", limit: { message: "blocked", resetsAt: 9999 } });
    const rAsk = runRead("r-ask", { message: idsOfNeed("p7", "r-a").message });
    const rB = runRead("r-b", { message: "start-b-msg", createdBy: "agent", instance: "antigravity", model: "gemini-3.8-flash" });
    const rPerson = runRead("r-person", { message: "human-intervened", createdBy: "user" });
    const rCarry = runRead("r-carry", { message: idsOfAsked(7).message, limit: { message: "blocked", resetsAt: 9999 } });
    const rContAfterPerson = runRead("r-cont", { message: idsAfter("r-a", "message").message });
    const runs = [rA, rAsk, rB, rPerson, rCarry, rContAfterPerson];

    assert.equal(broamHeldRunOf(idsAfter("r-a", "message").message), "r-a");
    assert.equal(broamHeldRunOf(idsAfter("r-a", "resume").message), "r-a");
    assert.equal(broamHeldRunOf(idsOfOverride("ov1", "r-a").message), "r-a");
    assert.equal(broamHeldRunOf(idsOfMove("mv1", "r-a", "message").message), "r-a");
    assert.equal(broamHeldRunOf(idsOfAutoMove("r-a", "resume").message), "r-a");
    assert.equal(broamHeldRunOf(idsOfNeed("p7", "r-a").message), "r-a");
    assert.equal(broamHeldRunOf(idsOfAsked(7).message), null);

    // Carry-on for question 7 resolves to Start A via (7 -> r-a), never to adjacent Start B or rPerson!
    assert.deepEqual(
      startModelsForRun(runs, "r-carry", starts, (n) => (n === 7 ? "r-a" : null)),
      modelsA,
      "carry-on keeps Start A's models despite intervening Start B and person run",
    );
    // Draft question (heldRun === null) or unknown question number never borrows Start B's models!
    assert.equal(startModelsForRun(runs, "r-carry", starts, () => null), null, "draft carry-on returns null instead of borrowing adjacent Start B");
    assert.equal(startModelsForRun(runs, "r-carry", starts), null, "missing question resolver returns null instead of borrowing adjacent Start B");

    // Continuation message after an intervening person run still resolves to r-a (Start A, automation), never to rPerson!
    assert.deepEqual(startModelsForRun(runs, "r-cont", starts), modelsA);
    assert.equal(isAutomationRun(runs, "r-cont", starts), true);
    assert.equal(isAutomationRun(runs, "r-carry", starts, (n) => (n === 7 ? "r-a" : null)), true);
  });

  test("r5093613330: classifyRunSpan derives kind and needNumber strictly from message ID for every span writer regardless of order", () => {
    const heldNeedMsg = idsOfNeed("p7", "r-held").message;
    const draftNeedMsg = "draft-msg-9";
    const startMsg = "broam-a1b2-message";
    const presses = [
      { number: 3, heldRun: "r-old", messageId: idsOfNeed("p3", "r-old").message },
      { number: 7, heldRun: "r-held", messageId: heldNeedMsg },
      { number: 9, heldRun: null, messageId: draftNeedMsg },
    ];
    const starts = [
      { messageId: startMsg, runId: null },
      { messageId: null, runId: "r-del-1" },
    ];
    const olderQuestion: Question = {
      workspace: "box", thread: "t1", number: 3, heldRun: "r-old", message: idsOfNeed("p3", "r-old").message,
      run: "r-ask-old", began: 1000, agent: "claude-code", session: "s1", model: "claude-opus-5-6", boundFrom: 1000, state: "gone",
    };

    // 1. Broam's own question by its ID (works before hook even when question row still holds an older press, and independent of press order).
    assert.deepEqual(classifyRunSpan({ id: "r-ask-7", message: heldNeedMsg }, { question: olderQuestion, presses, starts }), { kind: "asked", needNumber: 7 });
    assert.deepEqual(classifyRunSpan({ id: "r-ask-7", message: heldNeedMsg }, { presses: [...presses].reverse(), starts }), { kind: "asked", needNumber: 7 });
    assert.deepEqual(classifyRunSpan({ id: "r-ask-unknown", message: idsOfNeed("p99", "r-x").message }, { presses, starts }), { kind: "asked", needNumber: null });

    // 2. Draft's question by the message ID that the press names.
    assert.deepEqual(classifyRunSpan({ id: "r-draft-9", message: draftNeedMsg }, { question: olderQuestion, presses, starts }), { kind: "asked", needNumber: 9 });

    // 3. Start by its message ID or bound run ID.
    assert.deepEqual(classifyRunSpan({ id: "r-start-1", message: startMsg }, { presses, starts }), { kind: "start", needNumber: null });
    assert.deepEqual(classifyRunSpan({ id: "r-del-1", message: "delegated-prompt" }, { presses, starts }), { kind: "start", needNumber: null });

    // 4. Everything else (ordinary person, carry-on broam:asked:<n>, move, override, resume) is ordinary.
    for (const msg of ["human-msg", idsOfAsked(7).message, idsOfMove("m1", "r-held", "message").message, idsOfOverride("ov1", "r-held").message, idsAfter("r-held", "resume").message]) {
      assert.deepEqual(classifyRunSpan({ id: "r-other", message: msg }, { presses, starts }), { kind: "ordinary", needNumber: null }, `expected ordinary for ${msg}`);
    }

    // 5. Look-before-hook via recordRunsFromRead writes kind="asked" + needNumber with needAdmittedAt=null; only the hook stamps needAdmittedAt.
    const store = new TurnStore(null);
    const heldRun = runRead("r-ask-7", { message: heldNeedMsg, isOver: false, endedAt: null, began: 1_800_000_010_000 });
    const draftRun = runRead("r-draft-9", { message: draftNeedMsg, isOver: false, endedAt: null, began: 1_800_000_015_000 });
    const unaskedRun = runRead("r-ask-unasked", { message: idsOfNeed("p3", "r-old").message, isOver: false, endedAt: null, began: 1_800_000_020_000 });
    const read: ThreadRead = {
      thread: { workspace: "box", id: "t1", project: "shop", title: "t1", parent: null, group: null, latestRun: null, latestRunAt: 1_800_000_010, model: { instance: "claudeAgent", model: "claude-opus-5-6" } },
      model: { instance: "claudeAgent", model: "claude-opus-5-6" },
      present: heldRun,
      last: null,
      run: (id) => [heldRun, draftRun, unaskedRun].find((r) => r.id === id) ?? null,
      runs: [heldRun, draftRun, unaskedRun],
      limited: [],
      isQueueHeld: false,
      conversations: [{ id: "conv-1", isOwn: true }],
      isGone: false,
      isDeleted: false,
    };
    const interval = 1_800_000_000;
    recordRunsFromRead(store, "box", read, interval + 10, null, { providerOf: () => "claude", presses });
    // Before hook admission: all three spans are classified as "asked" with needAdmittedAt = null -> reserve pays 0!
    const beforeHook = store.runSpans();
    assert.deepEqual(
      beforeHook.map(({ run, kind, needNumber, needAdmittedAt }) => ({ run, kind, needNumber, needAdmittedAt })),
      [
        { run: "r-ask-7", kind: "asked", needNumber: 7, needAdmittedAt: null },
        { run: "r-draft-9", kind: "asked", needNumber: 9, needAdmittedAt: null },
        { run: "r-ask-unasked", kind: "asked", needNumber: 3, needAdmittedAt: null },
      ],
    );
    const charge = { interval, workspace: "box", client: "c", session: "t1", model: "claude-opus-5-6", work: 20, percent: 2.0, requests: 2 };
    assert.deepEqual(needsIn([charge], "claude", interval, () => ({ workspace: "box", thread: "t1" }), () => "shop", [], beforeHook), []);

    // Hook admits r-ask-7 and r-draft-9 (but NOT r-ask-unasked): only admitted ones receive needAdmittedAt and reserve share!
    store.recordRunBegan("box", "t1", "r-ask-7", interval + 12, { provider: "claude", kind: "asked", needNumber: 7, needAdmittedAt: interval + 12, beganMs: heldRun.began });
    store.recordRunBegan("box", "t1", "r-draft-9", interval + 16, { provider: "claude", kind: "asked", needNumber: 9, needAdmittedAt: interval + 16, beganMs: draftRun.began });
    const afterHook = store.runSpans();
    assert.equal(afterHook.find(({ run }) => run === "r-ask-7")?.needAdmittedAt, interval + 12);
    assert.equal(afterHook.find(({ run }) => run === "r-draft-9")?.needAdmittedAt, interval + 16);
    assert.equal(afterHook.find(({ run }) => run === "r-ask-unasked")?.needAdmittedAt, null);
    const paid = needsIn([charge], "claude", interval, () => ({ workspace: "box", thread: "t1" }), () => "shop", [], afterHook);
    assert.equal(paid.length, 1);
    assert.ok(paid[0]!.percent > 0 && paid[0]!.percent < 2.0, `admitted asks share interval with un-admitted ordinary ask (got ${paid[0]!.percent})`);
    store.close();
  });
});
