import type { StoredNeed } from "../store/store.ts";
import type { ThreadStartRecord } from "../store/turn-store.ts";
import { needIdsFromMessage } from "./need.ts";
import type { Question, RunRead, RunSpanKind } from "./types.ts";

/** Result of classifying a run for `run_span` from its message ID. */
export interface RunSpanClassification {
  readonly kind: RunSpanKind;
  readonly needNumber: number | null;
}

/** Thread context needed to classify a run's span from its message ID alone. */
export interface RunSpanContext {
  readonly question?: Pick<Question, "number" | "heldRun" | "message" | "run"> | null;
  readonly presses?: readonly Pick<StoredNeed, "number" | "heldRun" | "messageId">[];
  readonly starts?: readonly Pick<ThreadStartRecord, "messageId" | "runId">[];
}

function latestMatchingPress(
  presses: readonly Pick<StoredNeed, "number" | "heldRun" | "messageId">[],
  predicate: (press: Pick<StoredNeed, "number" | "heldRun" | "messageId">) => boolean,
): Pick<StoredNeed, "number" | "heldRun" | "messageId"> | null {
  let best: Pick<StoredNeed, "number" | "heldRun" | "messageId"> | null = null;
  for (const press of presses) {
    if (predicate(press) && (best === null || press.number > best.number)) best = press;
  }
  return best;
}

/**
 * Single rule that classifies a run for `run_span` strictly from its message ID (falling back to a recorded start's
 * bound run ID only for delegated starts seen before their message is recorded), regardless of whether a look or a
 * hook writes the span first:
 * 1. Broam's own question (`broam:need:<pressId>:<heldRun>:message`) -> `{ kind: "asked", needNumber }`.
 * 2. A draft's question (the message ID named by a draft press with `heldRun === null`) -> `{ kind: "asked", needNumber }`.
 * 3. A start (matching a recorded start's message ID or run ID) -> `{ kind: "start", needNumber: null }`.
 * 4. Everything else -> `{ kind: "ordinary", needNumber: null }`.
 *
 * Only whether a question was *admitted* stays with the begin hook (`needAdmittedAt`); a question run that was refused
 * or never asked keeps `needAdmittedAt: null` and draws nothing from the reserve.
 */
export function classifyRunSpan(
  run: Pick<RunRead, "id" | "message">,
  context: RunSpanContext = {},
): RunSpanClassification {
  const { question = null, presses = [], starts = [] } = context;
  if (needIdsFromMessage(run.message) !== null) {
    if (question !== null && question.message === run.message) {
      return { kind: "asked", needNumber: question.number };
    }
    const matching = latestMatchingPress(presses, (press) => press.messageId === run.message);
    return { kind: "asked", needNumber: matching?.number ?? null };
  }
  if (run.message !== "") {
    if (question !== null && question.heldRun === null && question.message === run.message) {
      return { kind: "asked", needNumber: question.number };
    }
    const draft = latestMatchingPress(presses, (press) => press.heldRun === null && press.messageId === run.message);
    if (draft !== null) {
      return { kind: "asked", needNumber: draft.number };
    }
    if (starts.some((one) => one.messageId !== null && one.messageId !== "" && one.messageId === run.message)) {
      return { kind: "start", needNumber: null };
    }
  }
  if (starts.some((one) => one.runId !== null && one.runId === run.id)) {
    return { kind: "start", needNumber: null };
  }
  return { kind: "ordinary", needNumber: null };
}

/**
 * The held run ID explicitly named by one of Broam's own dispatch message IDs (`need`, `resume`, `message`,
 * `override`, `move`, or `auto-move`), or `null` for any other message (including `broam:asked:<n>`, which resolves
 * through its question number and held run).
 */
export function broamHeldRunOf(message: string): string | null {
  const need = needIdsFromMessage(message);
  if (need !== null) return need.heldRun;
  const direct = /^broam:(?:resume|message):(.+):message$/u.exec(message);
  if (direct !== null) return direct[1]!;
  const override = /^broam:override:[^:]+:(.+):message$/u.exec(message);
  if (override !== null) return override[1]!;
  const move = /^broam:move:[^:]+:(.+?)(?::msg)?:message$/u.exec(message);
  if (move !== null) return move[1]!;
  const autoMove = /^broam:auto-move:(.+?)(?::msg)?:message$/u.exec(message);
  if (autoMove !== null) return autoMove[1]!;
  return null;
}

/**
 * Whether a single run's message was begun directly by automation (a matched start, a recorded start's message or run
 * ID, a T3 Code scheduled task, or an agent author) — regardless of `createdBy`, since `t3c` leaves it at `"user"`.
 */
export function isAutomationMessage(
  run: Pick<RunRead, "id" | "message" | "createdBy" | "scheduledTaskId">,
  starts: readonly Pick<ThreadStartRecord, "messageId" | "runId">[] = [],
  isMatchedStart = false,
): boolean {
  if (isMatchedStart) return true;
  if (run.createdBy === "agent" || run.scheduledTaskId !== null) return true;
  return starts.some(
    (one) => (one.messageId !== null && one.messageId !== "" && one.messageId === run.message) || (one.runId !== null && one.runId === run.id),
  );
}

/**
 * The single rule for whether a run's message came from a person: T3 Code recorded a user as its author AND it is none
 * of Broam's own messages (`broam:*`), not a background wake, not a scheduled task, and not any start's message or run
 * (whatever `createdBy` says, since `t3c` leaves that at its default). Every caller that asks "is this a person's?"
 * uses this function.
 */
export function isPersonMessage(
  run: Pick<RunRead, "id" | "message" | "createdBy" | "scheduledTaskId"> & Partial<Pick<RunRead, "isWake">>,
  starts: readonly Pick<ThreadStartRecord, "messageId" | "runId">[] = [],
  isMatchedStart = false,
): boolean {
  return run.createdBy === "user" && !run.message.startsWith("broam:") && run.isWake !== true && !isAutomationMessage(run, starts, isMatchedStart);
}
