import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { idsAfter, idsOfAutoMove, idsOfMove, idsOfOverride, isAutomationRun, startModelsForRun } from "./going-on.ts";
import { idsOfNeed } from "./need.ts";
import { broamHeldRunOf, isAutomationMessage, isPersonMessage } from "./origin.ts";
import { hookEndsOwed, idsOfAsked, isCarryOnHeldBack, isQuestionSatisfied } from "./question.ts";
import type { Model, Question, RunRead } from "./types.ts";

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
});
