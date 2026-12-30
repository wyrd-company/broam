import type { ThreadStartRecord } from "../store/turn-store.ts";
import { needIdsFromMessage } from "./need.ts";
import type { RunRead } from "./types.ts";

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
