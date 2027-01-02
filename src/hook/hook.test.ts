import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { CodingAgent } from "../interface/v0-2/http-api.generated.ts";
import { isAnswer, printed, questionOf, type Moment } from "./hook.ts";

const PROMPT = "Rewrite the checkout";
/** What each coding agent gives its hook, as they did when they were tried. */
const CLAUDE = { session_id: "c-1", transcript_path: "/home/ana/.claude/c-1.jsonl", cwd: "/work", hook_event_name: "UserPromptSubmit", prompt: PROMPT };
const CODEX = { session_id: "x-1", turn_id: "t-1", cwd: "/work", hook_event_name: "UserPromptSubmit", model: "gpt-6.2-sol", prompt: PROMPT };
const ANTIGRAVITY = { conversationId: "a-1", rootConversationId: "a-1", invocationNum: 0, modelName: "gemini-3.8-flash", lastUserInput: PROMPT };
const HERE = { T3CODE_THREAD_ID: "thread-1", HOME: "/home/ana" };

suite("the hook of a coding agent", () => {
  test("asks with the IDs that it was given, and with nothing else", () => {
    const ask = (moment: Moment, agent: CodingAgent, input: Record<string, unknown>, environment: Record<string, string> = HERE) => questionOf(moment, agent, input, environment);
    assert.deepEqual(ask("begin", "claude-code", CLAUDE), { "coding-agent": "claude-code", conversation: "c-1", thread: "thread-1" });
    assert.deepEqual(ask("begin", "claude-code", CLAUDE, {}), { "coding-agent": "claude-code", conversation: "c-1" });
    // What Codex has in its environment is of the process that serves every thread.
    assert.deepEqual(ask("begin", "codex", CODEX), { "coding-agent": "codex", conversation: "x-1", model: "gpt-6.2-sol" });
    assert.deepEqual(ask("begin", "antigravity", { ...ANTIGRAVITY, conversationId: "a-2" }), { "coding-agent": "antigravity", conversation: "a-2", "root-conversation": "a-1", thread: "thread-1", model: "gemini-3.8-flash" });
    assert.deepEqual(ask("end", "codex", CODEX), { "coding-agent": "codex", conversation: "x-1" });
    assert.deepEqual(ask("end", "antigravity", ANTIGRAVITY), { "coding-agent": "antigravity", conversation: "a-1", "root-conversation": "a-1", thread: "thread-1" });
    assert.deepEqual(ask("begin", "claude-code", { session_id: "broam-hook-setup", trial: true }, {}), { "coding-agent": "claude-code", conversation: "broam-hook-setup", trial: true });
    assert.deepEqual(ask("begin", "antigravity", { conversationId: "broam-hook-setup", invocationNum: 0, trial: true }, {}), { "coding-agent": "antigravity", conversation: "broam-hook-setup", trial: true });
    assert.deepEqual(ask("end", "claude-code", { session_id: "broam-hook-setup", trial: true }, {}), { "coding-agent": "claude-code", conversation: "broam-hook-setup" });
  });

  test("asks nothing before a later request of an Antigravity turn, or without a conversation", () => {
    assert.equal(questionOf("begin", "antigravity", { ...ANTIGRAVITY, invocationNum: 1 }, HERE), null);
    assert.equal(questionOf("end", "antigravity", { ...ANTIGRAVITY, invocationNum: 1 }, HERE), null);
    assert.equal(questionOf("begin", "claude-code", { prompt: PROMPT }, HERE), null);
  });

  test("prints each answer as its coding agent wants it", () => {
    const refusal = "Error 429, Message: Checkout has used its 40% of the week for Antigravity's Gemini models. Resets in 4h10m0s, Status: RESOURCE_EXHAUSTED";
    const ends = { terminationBehavior: "terminate", injectSteps: [{ errorMessage: { userMessage: refusal } }] };
    const read = (text: string): unknown => (text === "" ? null : JSON.parse(text));
    for (const agent of ["claude-code", "codex"] as const) {
      assert.equal(printed("begin", agent, { action: "begin" }), "");
      assert.deepEqual(read(printed("begin", agent, { action: "begin", note: "3% more" })), { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "3% more" } });
      assert.equal(printed("end", agent, { action: "end" }), "");
      assert.deepEqual(read(printed("end", agent, { action: "go-on", reason: "Waiting for the budget." })), { decision: "block", reason: "Waiting for the budget." });
    }
    assert.equal(printed("begin", "antigravity", { action: "begin" }), "{}");
    assert.deepEqual(read(printed("begin", "antigravity", { action: "begin", note: "3% more" })), { injectSteps: [{ ephemeralMessage: "3% more" }] });
    assert.deepEqual(read(printed("begin", "antigravity", { action: "refuse", refusal })), ends);
    assert.deepEqual(read(printed("end", "antigravity", { action: "refuse", refusal })), ends);
    assert.equal(printed("end", "antigravity", { action: "end" }), "{}");
  });

  test("lets the turn go on for an answer that is not as it has to be, or is not for its coding agent", () => {
    for (const answer of [null, "begin", {}, { action: "begin", note: 3 }, { action: "refuse" }, { action: "go-on" }, { action: "wait" }]) {
      for (const moment of ["begin", "end"] as const) {
        assert.equal(isAnswer(moment, answer), false);
        assert.equal(printed(moment, "claude-code", answer), "");
        assert.equal(printed(moment, "antigravity", answer), "{}");
      }
    }
    assert.equal(isAnswer("begin", { action: "begin" }), true);
    assert.equal(isAnswer("begin", { action: "begin", note: "ok" }), true);
    assert.equal(isAnswer("begin", { action: "refuse", refusal: "no" }), true);
    assert.equal(isAnswer("begin", { action: "end" }), false);
    assert.equal(isAnswer("begin", { action: "go-on", reason: "wait" }), false);
    assert.equal(isAnswer("end", { action: "end" }), true);
    assert.equal(isAnswer("end", { action: "go-on", reason: "wait" }), true);
    assert.equal(isAnswer("end", { action: "refuse", refusal: "no" }), true);
    assert.equal(isAnswer("end", { action: "begin" }), false);
    assert.equal(printed("begin", "codex", { action: "refuse", refusal: "no" }), "");
    assert.equal(printed("begin", "claude-code", { action: "go-on", reason: "no" }), "");
  });
});
