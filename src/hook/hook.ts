import type { CodingAgent, TurnAnswer, TurnEndAnswer, TurnEndRequest, TurnRequest } from "../interface/v0-2/http-api.generated.ts";

/** Which end of a turn a coding agent runs its hook at. */
export type Moment = "begin" | "end";
export const AGENTS = ["claude-code", "codex", "antigravity"] as const satisfies readonly CodingAgent[];

/** How long the hook waits, from when it began. */
export const WAITS = 2000;

type Input = Readonly<Record<string, unknown>>;
const textIn = (from: Input, name: string): string | undefined => (typeof from[name] === "string" && from[name] !== "" ? from[name] : undefined);

/** Leaves out what is not there. */
const present = <Members extends object>(members: Members): { [Name in keyof Members]?: Exclude<Members[Name], undefined> } => Object.fromEntries(Object.entries(members).filter(([, value]) => value !== undefined)) as never;

/**
 * What to ask Broam: the IDs that the coding agent gave its hook, and nothing else of it, so that a prompt never leaves
 * the machine. How long the hook still waits is added when it is sent. It is `null` when there is nothing to ask, as
 * before a later request of an Antigravity turn.
 */
export function questionOf(moment: Moment, agent: CodingAgent, input: Input, environment: Readonly<Record<string, string | undefined>>): Omit<TurnRequest | TurnEndRequest, "waits-for"> | null {
  const isAntigravity = agent === "antigravity";
  const conversation = textIn(input, isAntigravity ? "conversationId" : "session_id");
  if (conversation === undefined || (isAntigravity && input["invocationNum"] !== 0)) return null;
  return {
    "coding-agent": agent,
    conversation,
    ...present({
      "root-conversation": isAntigravity ? textIn(input, "rootConversationId") : undefined,
      // One Codex process serves every thread, so what its environment says is not about this one.
      thread: agent === "codex" ? undefined : textIn(environment, "T3CODE_THREAD_ID"),
      model: moment === "end" || agent === "claude-code" ? undefined : textIn(input, isAntigravity ? "modelName" : "model"),
      trial: moment === "begin" && input["trial"] === true ? true : undefined,
    }),
  };
}

/** What the coding agent does when its hook has no answer that it can use. */
export const goesOn = (agent: CodingAgent): string => (agent === "antigravity" ? "{}" : "");

/** Whether `given` is a usable answer from Broam for `moment`. */
export function isAnswer(moment: Moment, given: unknown): boolean {
  if (typeof given !== "object" || given === null || Array.isArray(given)) return false;
  const answer = given as Record<string, unknown>;
  if (moment === "begin") {
    if (answer["action"] === "begin") return answer["note"] === undefined || typeof answer["note"] === "string";
    return answer["action"] === "refuse" && typeof answer["refusal"] === "string";
  }
  if (answer["action"] === "end") return true;
  if (answer["action"] === "go-on") return typeof answer["reason"] === "string";
  return answer["action"] === "refuse" && typeof answer["refusal"] === "string";
}

/** What the hook prints for Broam's answer, as the coding agent wants it. An answer that is not as it has to be counts as none. */
export function printed(moment: Moment, agent: CodingAgent, given: unknown): string {
  const answer = given as TurnAnswer | TurnEndAnswer | null;
  const isText = (value: unknown): value is string => typeof value === "string";
  if (agent === "antigravity") {
    if (moment === "begin" && answer?.action === "begin" && isText(answer.note)) return JSON.stringify({ injectSteps: [{ ephemeralMessage: answer.note }] });
    if (answer?.action === "refuse" && isText(answer.refusal)) return JSON.stringify({ terminationBehavior: "terminate", injectSteps: [{ errorMessage: { userMessage: answer.refusal } }] });
    return goesOn(agent);
  }
  if (moment === "begin" && answer?.action === "begin" && isText(answer.note)) return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: answer.note } });
  if (moment === "end" && answer?.action === "go-on" && isText(answer.reason)) return JSON.stringify({ decision: "block", reason: answer.reason });
  return goesOn(agent);
}
