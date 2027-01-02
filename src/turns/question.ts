import { time } from "../api/words.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Blocker, CodingAgent, Need, NeedStated, WorkType } from "../interface/v0-2/http-api.generated.ts";
import type { Charge } from "../pools/measure.ts";
import type { Pool } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import { providerOf } from "../sources/sessions.ts";
import type { StoredNeed, WorkspaceRemoval } from "../store/store.ts";
import type { ThreadStartRecord } from "../store/turn-store.ts";
import { medianPercentPerRequest, taskQuartilesOn, type RequestSample } from "./need.ts";
import { askedNumberOf, isPersonMessage } from "./origin.ts";
export { askedNumberOf };
import type { Milliseconds, Question, Run, RunRead, ThreadRead, ThreadSeen, Wait } from "./types.ts";
import { tenth } from "../budgets/tenths.ts";

/**
 * The IDs of Broam's post-question carry-on message, derived from the question's order number and not from the run it
 * follows. The hook sees by this prefix that a carry-on gets no `#isOwn` admission in any case, also after a refused run.
 */
export const idsOfAsked = (number: number): { readonly command: string; readonly message: string } => ({
  command: `broam:asked:${number}`,
  message: `broam:asked:${number}:message`,
});

/** Whether a press was invalidated by a subsequent removal of its workspace (even if later undone). */
export function isRemovedPress(press: Pick<StoredNeed, "workspace" | "number">, removals: readonly WorkspaceRemoval[]): boolean {
  return removals.some((rem) => rem.workspace === press.workspace && rem.number > press.number);
}

/**
 * The single meeting point between the worker's press row (`Store.thread_need`) and the turn store's decision row
 * (`TurnStore.question`): a press whose order number is larger than the turn store row's is still to be asked.
 * Never reads any later history fields (`askRun`, `askBeganAt`, `answeredAt`, `answer`) from the worker row.
 */
export function pendingPress(
  press: StoredNeed | null,
  row: Question | null,
  removals: readonly WorkspaceRemoval[] = [],
): StoredNeed | null {
  if (press === null || isRemovedPress(press, removals)) return null;
  return press.number > (row?.number ?? 0) ? press : null;
}

/**
 * The pending press that counts for its thread. A draft's counts only once its turn has begun, because its message may
 * never come: until then nothing is asked, and the next press takes its place.
 */
const countingPress = (press: StoredNeed | null, row: Question | null, removals: readonly WorkspaceRemoval[]): StoredNeed | null => {
  const pending = pendingPress(press, row, removals);
  return pending?.heldRun == null ? null : pending;
};

/** Whether a person may press `need.ask` now for a thread (no counting press and no `asked` or `owed` question). */
export function canPressQuestion(
  press: StoredNeed | null,
  row: Question | null,
  removals: readonly WorkspaceRemoval[] = [],
): boolean {
  if (countingPress(press, row, removals) !== null) return false;
  return row === null || row.state === "gone";
}

/** Transitions a pending press into `asked` once its run is admitted at the hook. */
export function askedQuestion(
  press: Pick<StoredNeed, "workspace" | "thread" | "number" | "heldRun" | "messageId">,
  run: Pick<Run, "id" | "began">,
  bound: { readonly agent: CodingAgent; readonly session: string; readonly model: string | null; readonly boundFrom: Milliseconds },
): Question {
  return {
    workspace: press.workspace,
    thread: press.thread,
    number: press.number,
    heldRun: press.heldRun,
    message: press.messageId,
    run: run.id,
    began: run.began,
    agent: bound.agent,
    session: bound.session,
    model: bound.model,
    boundFrom: bound.boundFrom,
    state: "asked",
  };
}

/** Transitions an `asked` row into `owed` once its run is over (by any end). */
export const owedQuestion = (row: Question): Question => ({ ...row, state: "owed" });

/** Transitions an existing question row into `gone` (carry-on begun, superseded by person message, or retired). */
export const goneQuestion = (row: Question): Question => ({ ...row, state: "gone" });

/** Records in the turn store that a pending press ended before running (archive, removal, replaced held run, etc.). */
export function gonePendingQuestion(press: Pick<StoredNeed, "workspace" | "thread" | "number" | "heldRun" | "messageId">): Question {
  return {
    workspace: press.workspace,
    thread: press.thread,
    number: press.number,
    heldRun: press.heldRun,
    message: press.messageId,
    run: null,
    began: null,
    agent: null,
    session: null,
    model: null,
    boundFrom: null,
    state: "gone",
  };
}

/** How a thread is held right now, worked out in one place from its stored wait, question row, and what T3 Code shows. */
export type ThreadHold =
  | { readonly kind: "none" }
  | { readonly kind: "on-its-way"; readonly run: string; readonly wait: Wait }
  | {
      readonly kind: "after-run";
      readonly run: string;
      readonly owed: boolean;
      readonly canAuto: boolean;
      readonly isLeft: boolean;
      readonly since: Seconds;
      readonly endedMove: number;
      readonly wait: Wait | null;
    }
  | {
      readonly kind: "queue-only";
      readonly run: string;
      readonly since: Seconds;
      readonly endedMove: number;
      readonly wait: Wait;
    };

/** A held state eligible for views, API actions, moves, and questions (`after-run` or `queue-only`). */
export type ActiveHold = Extract<ThreadHold, { readonly kind: "after-run" | "queue-only" }>;

/**
 * The single place that decides how a thread is held now, from its stored wait, its authoritative question row, and
 * what T3 Code shows: not at all (`none`), on its way (`on-its-way`), waiting after a finished run (`after-run`), or
 * with only its queue waiting (`queue-only`). An `owed` question comes first: whatever the stored wait says (including
 * `passed` or `left`), such a thread waits after its latest finished run.
 */
export function holdOf(wait: Wait | null, question: Question | null, seen: ThreadSeen | undefined, now: Seconds = 0): ThreadHold {
  if (seen === undefined || seen.isGone) return { kind: "none" };
  if (wait !== null && wait.state === "sent" && (seen.active !== null || seen.latest?.id === wait.run)) {
    return { kind: "on-its-way", run: wait.run, wait };
  }
  if (seen.active !== null || seen.latest === null || !seen.latest.isOver) return { kind: "none" };
  const { latest, isQueueWaiting } = seen;
  if (isQuestionOwed(question)) {
    const since = wait?.since ?? (Math.floor((question.began ?? latest.began) / 1000) || now);
    const isMatchingWaiting = wait !== null && wait.state === "waiting" && wait.run === latest.id;
    return {
      kind: "after-run",
      run: latest.id,
      owed: true,
      canAuto: isMatchingWaiting && !wait.isPersonRun,
      isLeft: false,
      since,
      endedMove: wait?.endedMove ?? 0,
      wait,
    };
  }
  if (wait === null) return { kind: "none" };
  if ((wait.state === "waiting" || wait.state === "left") && latest.id === wait.run) {
    return {
      kind: "after-run",
      run: wait.run,
      owed: false,
      canAuto: wait.state === "waiting" && !wait.isPersonRun,
      isLeft: wait.state === "left",
      since: wait.since,
      endedMove: wait.endedMove ?? 0,
      wait,
    };
  }
  if (wait.state === "passed" && latest.id !== wait.run && !latest.isStopped && !latest.isFailed && isQueueWaiting) {
    return {
      kind: "queue-only",
      run: latest.id,
      since: wait.since,
      endedMove: wait.endedMove ?? 0,
      wait,
    };
  }
  return { kind: "none" };
}

/**
 * Whether a pending held-thread question is due to be dispatched by Broam, shared by `#next` and `#lookForNeed` so
 * their conditions cannot part. Takes `holdOf`'s answer and no stored wait. Draft presses (`heldRun === null`) are
 * sent by Kiroshi and are never due here.
 */
export function dueQuestionOf(
  press: StoredNeed | null,
  row: Question | null,
  hold: ThreadHold,
  removals: readonly WorkspaceRemoval[] = [],
  found?: ThreadRead | null,
): { readonly targetRun: string; readonly press: StoredNeed } | null {
  const pending = pendingPress(press, row, removals);
  if (pending === null || pending.heldRun === null) return null;
  if (hold.kind !== "after-run" && hold.kind !== "queue-only") return null;
  const targetRun = hold.run;
  if (pending.heldRun !== targetRun) return null;
  if (found !== undefined) {
    if (found === null || found.isGone || found.present !== null || found.last?.id !== targetRun) return null;
    if (hold.kind === "queue-only" && !found.isQueueHeld) return null;
    if (found.runs.some((one) => one.message === pending.messageId)) return null;
  }
  return { targetRun, press: pending };
}

/**
 * Decides at the `begin` hook whether a run is a repeat of the currently `asked` run (same answer, touch neither hold
 * nor timer) or a pending question press that may pass solely to answer what the thread needs.
 */
export function hookQuestionOf(
  press: StoredNeed | null,
  row: Question | null,
  run: Pick<RunRead, "id" | "message"> | null,
  reasons: readonly Blocker[],
  isGone: boolean,
  removals: readonly WorkspaceRemoval[] = [],
): { readonly kind: "repeat"; readonly row: Question } | { readonly kind: "admit"; readonly press: StoredNeed } | null {
  if (run === null) return null;
  if (row !== null && row.state === "asked" && row.run === run.id) return { kind: "repeat", row };
  if (isGone) return null;
  const pending = pendingPress(press, row, removals);
  if (pending === null || run.message !== pending.messageId) return null;
  if (reasons.some(({ kind }) => kind === "provider-limit")) return null;
  if (reasons.length === 0 && pending.heldRun === null) return null;
  return { kind: "admit", press: pending };
}

/** Whether work is currently owed for a thread's question row. */
export const isQuestionOwed = (row: Question | null): row is Question => row !== null && row.state === "owed";

/**
 * Whether a `begin` hook for `run` ends an `owed` question: either its carry-on has begun (its hook asked = evidence),
 * or a person sent a new message since the question began (also when that message is about to be refused). A message
 * already in the queue before the question (`askedAt <= row.began`), or any automated start/scheduled/Broam message,
 * does not end it.
 */
export function hookEndsOwed(
  row: Question | null,
  run: (Pick<RunRead, "id" | "message" | "createdBy" | "scheduledTaskId" | "askedAt"> & Partial<Pick<RunRead, "isWake">>) | null,
  starts: readonly Pick<ThreadStartRecord, "messageId" | "runId">[] = [],
  isMatchedStart = false,
): boolean {
  if (row === null || row.state !== "owed" || run === null || run.id === row.run) return false;
  if (askedNumberOf(run.message) === row.number) return true;
  const askBegan = row.began ?? 0;
  return isPersonMessage(run, starts, isMatchedStart) && run.askedAt > askBegan;
}

/**
 * Whether an `owed` question's debt is over for good (the only condition after which the row becomes `gone`): either
 * its carry-on run has begun with evidence (or ended after running), or a person's newer message sent after the
 * question began has begun or was refused. A newer message still waiting in the queue, or an automated start or
 * scheduled task, does not end the debt.
 */
export function isQuestionSatisfied(
  row: Question,
  runs: readonly RunRead[],
  starts: readonly Pick<ThreadStartRecord, "messageId" | "runId">[] = [],
): boolean {
  if (row.state === "gone") return true;
  if (row.state !== "owed") return false;
  const askBegan = row.began ?? 0;
  for (const one of runs) {
    if (one.id === row.run) continue;
    if (askedNumberOf(one.message) === row.number && (one.hasBegun || one.isOver)) return true;
    if (isPersonMessage(one, starts) && one.askedAt > askBegan && (one.hasBegun || one.limit !== null)) return true;
  }
  return false;
}

/**
 * Whether an `owed` carry-on is held back right now because a person's newer message (sent after the question began)
 * is known to T3 Code and has not been taken out of the queue. Asked each time before sending and never written down.
 */
export function isCarryOnHeldBack(
  row: Question,
  runs: readonly RunRead[],
  starts: readonly Pick<ThreadStartRecord, "messageId" | "runId">[] = [],
): boolean {
  if (row.state !== "owed") return false;
  const askBegan = row.began ?? 0;
  return runs.some(
    (one) => one.id !== row.run && isPersonMessage(one, starts) && one.askedAt > askBegan && (one.hasBegun || !one.isStopped),
  );
}

/** Builds the display `Wait` record for an `ActiveHold` when no stored wait exists or an `owed` row supersedes it. */
export function displayWaitOf(
  hold: ActiveHold,
  row: Question | null,
  seen: Pick<ThreadSeen, "workspace" | "id" | "latest" | "model">,
  decision?: Pick<Decision, "reasons" | "reopens">,
): Wait {
  if (hold.wait !== null && !(hold.kind === "after-run" && hold.owed)) return hold.wait;
  const pool = decision?.reasons[0]?.pool ?? hold.wait?.pool ?? (row?.agent == null ? "" : `${providerOf(row.agent)}/7d`);
  return {
    workspace: seen.workspace,
    thread: seen.id,
    run: hold.run,
    began: seen.latest?.began ?? hold.wait?.began ?? 0,
    since: hold.since,
    pool,
    reasons: decision?.reasons ?? hold.wait?.reasons ?? [],
    reopens: decision !== undefined && decision.reasons.length > 0 ? decision.reopens : (hold.wait?.reopens ?? null),
    model: seen.model.model,
    state: "waiting",
    ...(hold.endedMove > 0 ? { endedMove: hold.endedMove } : {}),
  };
}

/** Which held run a thread currently waits after (`ThreadView["held-run"]`), also used to guard `thread.move` and `need.ask`. */
export function heldRunForView(
  press: StoredNeed | null,
  row: Question | null,
  heldRunFromWait: string | null,
  isActive: boolean,
  removals: readonly WorkspaceRemoval[] = [],
): string | null {
  if (!isActive) return null;
  if (row !== null && (row.state === "asked" || row.state === "owed")) return row.heldRun ?? row.run;
  const pending = pendingPress(press, row, removals);
  if (pending !== null && pending.heldRun !== null && heldRunFromWait === pending.heldRun) return pending.heldRun;
  return heldRunFromWait;
}

/**
 * Whether an `override.grant` naming `expectedHeldRun` counts now. While a question row is `asked` or `owed`, every
 * grant naming the same held run counts and adds up, whatever runs in between. An undispatched pending press requires
 * positive agreement with the present wait's run (`heldRunFromWait === pending.heldRun`, including a `sent` wait).
 */
export function mayGrantHeldRun(
  press: StoredNeed | null,
  row: Question | null,
  heldRunFromWait: string | null,
  isHeldActive: boolean,
  expectedHeldRun: string,
  removals: readonly WorkspaceRemoval[] = [],
): boolean {
  if (row !== null && (row.state === "asked" || row.state === "owed")) {
    return expectedHeldRun === (row.heldRun ?? row.run);
  }
  const pending = pendingPress(press, row, removals);
  if (pending !== null && pending.heldRun !== null && heldRunFromWait === pending.heldRun) {
    return expectedHeldRun === pending.heldRun;
  }
  return isHeldActive && heldRunFromWait !== null && expectedHeldRun === heldRunFromWait;
}

export interface QuestionView {
  /** `asking`: a held thread's press pending or ask run in progress; `owed`: ask run over and carry-on owed; `none`: no active question. */
  readonly phase: "none" | "asking" | "owed";
  readonly need: Need | null;
}

/**
 * What a thread shows for its question (`ThreadView.state` phase and `blocked.need`). The worker's `answer` and
 * `answeredAt` fields are read here alone for display, and never influence `phase` or any decision.
 */
export function questionViewOf(params: {
  readonly press: StoredNeed | null;
  readonly row: Question | null;
  readonly removals: readonly WorkspaceRemoval[];
  readonly weekly: readonly Pool[];
  readonly workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null; readonly purpose: { readonly "work-type": WorkType | null } };
  readonly extraSamples?: (pool: Pool) => readonly RequestSample[];
}): QuestionView {
  const { press, row, removals, weekly, workOf, extraSamples } = params;
  const pending = countingPress(press, row, removals);
  if (pending !== null) {
    return { phase: "asking", need: { state: "asking", since: time(pending.at) } };
  }
  if (row === null || row.state === "gone") return { phase: "none", need: null };
  const matching = press !== null && press.number === row.number ? press : null;
  if (row.state === "asked") {
    const since = matching !== null ? matching.at : Math.floor((row.began ?? Date.now()) / 1000);
    return { phase: "asking", need: { state: "asking", since: time(since) } };
  }
  // row.state === "owed"
  if (matching === null || matching.answeredAt === null || matching.answer === null || matching.answer.kind === "none") {
    return { phase: "owed", need: { state: "none" } };
  }
  return { phase: "owed", need: renderParsedNeed(matching, weekly, workOf, extraSamples) };
}

function renderParsedNeed(
  stored: StoredNeed,
  weekly: readonly Pool[],
  workOf: (charge: Pick<Charge, "workspace" | "session" | "interval"> & { readonly client?: string | null }) => { readonly workspace: string | null; readonly thread: string | null; readonly purpose: { readonly "work-type": WorkType | null } },
  extraSamples?: (pool: Pool) => readonly RequestSample[],
): Need {
  const parsed = stored.answer;
  if (parsed === null || parsed.kind === "none") return { state: "none" };

  if (parsed.kind === "requests") {
    let worst: { readonly low: number; readonly high: number; readonly per: number } | null = null;
    for (const pool of weekly) {
      const per = medianPercentPerRequest(pool, workOf, stored.workspace, stored.thread, extraSamples?.(pool) ?? []);
      if (per === null) continue;
      const candidate = { low: parsed.low * per, high: parsed.high * per, per };
      if (worst === null || candidate.high > worst.high) worst = candidate;
    }
    if (worst === null) return { state: "none" };
    const low = tenth(worst.low);
    const high = Math.max(low, tenth(worst.high));
    const count = parsed.low === parsed.high ? `${parsed.low} ${parsed.low === 1 ? "request" : "requests"}` : `${parsed.low}–${parsed.high} requests`;
    const result: NeedStated = { state: "given", low, high, what: parsed.what, how: `${count} at ${tenth(worst.per)}%` };
    return result;
  }

  let worst: { readonly low: number; readonly high: number; readonly how: string } | null = null;
  for (const pool of weekly) {
    const { byType, overall } = taskQuartilesOn(pool, workOf);
    let lowSum = 0;
    let highSum = 0;
    const parts: string[] = [];
    let ok = true;
    for (const task of parsed.tasks) {
      const q = byType.get(task.type) ?? overall;
      if (q === null) {
        ok = false;
        break;
      }
      lowSum += task.low * q.q1;
      highSum += task.high * q.q3;
      parts.push(parsed.tasks.length === 1 ? `${tenth(q.q1)}–${tenth(q.q3)}% a task` : `${task.type} ${tenth(q.q1)}–${tenth(q.q3)}%`);
    }
    if (!ok) continue;
    const candidate = { low: lowSum, high: highSum, how: parts.join(", ") };
    if (worst === null || candidate.high > worst.high) worst = candidate;
  }
  if (worst === null) return { state: "none" };
  const low = tenth(worst.low);
  const high = Math.max(low, tenth(worst.high));
  return { state: "given", low, high, what: parsed.what, how: worst.how };
}
