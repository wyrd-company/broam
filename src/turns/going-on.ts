import type { Decision } from "../decisions/decisions.ts";
import type { PoolNow } from "../decisions/standing.ts";
import type { Blocker, BudgetId, CodingAgent, KnownProvider, PoolId } from "../interface/http-api.generated.ts";
import type { Log } from "../log.ts";
import type { Seconds } from "../pools/types.ts";
import { providerOf, sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { Store, StoredMove, StoredNeed } from "../store/store.ts";
import { readObserved, type ThreadStartRecord, type TurnStore } from "../store/turn-store.ts";
import type { AutoRuns } from "./auto-runs.ts";
import type { Claims } from "./claims.ts";
import type { Holds } from "./holds.ts";
import { AFTER_ASK_CARRY_ON, ASK_MESSAGE, idsOfNeed, OVERRIDE_AFTER_ASK_CARRY_ON } from "./need.ts";
import { broamHeldRunOf, isAutomationMessage } from "./origin.ts";
import { askedNumberOf, dueQuestionOf, gonePendingQuestion, goneQuestion, holdOf, idsOfAsked, isCarryOnHeldBack, isQuestionOwed, isQuestionSatisfied, type ActiveHold, type ThreadHold } from "./question.ts";
import type { Blockers } from "./turns.ts";
import type { Milliseconds, Model, RunRead, ThreadRead, ThreadSeen, Wait } from "./types.ts";
import { CARRY_ON, OVERRIDE_CARRY_ON, RESUME } from "./words.ts";

/** How long T3 Code can take to say how a thread stands, and to take a command. A person can go on with the thread meanwhile, and a slow T3 Code still has to get its threads continued. */
const AT_ONCE = 2000;
/** How often Broam looks at a thread before it leaves it to the next round. */
const LOOKS = 3;
/** For how long a thread that did not go on although nothing blocked it is taken not to. */
const STUCK_FOR = 10 * 60_000;

/** The IDs of what goes on after a run. They follow from the run alone, so that sending it again after a lost answer or a restart begins nothing twice. */
export const idsAfter = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => ({ command: `broam:${kind}:${run}`, message: `broam:${kind}:${run}:message` });

/** The IDs of what goes on after a held run under an override. They follow from the press and the held run alone, so a retry of one release joins the same run, a later hold under the same grant gets new IDs, and a cancelled message does not block a later grant. */
export const idsOfOverride = (pressId: string, run: string): { readonly command: string; readonly message: string } => ({ command: `broam:override:${pressId}:${run}`, message: `broam:override:${pressId}:${run}:message` });

/** The IDs of what moves a held run to another provider on a person's press. They follow from the press, the held run, and the dispatch kind. */
export const idsOfMove = (pressId: string, run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => {
  const base = kind === "resume" ? `broam:move:${pressId}:${run}` : `broam:move:${pressId}:${run}:msg`;
  return { command: base, message: `${base}:message` };
};

/** The IDs of what moves a held automated run to another provider by itself. */
export const idsOfAutoMove = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => {
  const base = kind === "resume" ? `broam:auto-move:${run}` : `broam:auto-move:${run}:msg`;
  return { command: base, message: `${base}:message` };
};

/** Resolves a question order number to the held run it was asked about (`null` for a draft press or unknown question). */
export type QuestionHeldRunOf = (number: number) => string | null;

/**
 * Finds the preceding run that `current` continues or answers:
 * - native continuation (`continues`) -> that run by ID;
 * - post-question carry-on (`broam:asked:<n>`) -> the run named by question `n`'s `heldRun` (never an adjacent run);
 * - Broam dispatch (`broam:need:`, `resume`, `message`, `override`, `move`, `auto-move`) -> its named held run (never an adjacent run);
 * - background wake (`isWake`) -> the preceding executed or refused run, skipping queued/cancelled-before-start runs.
 */
function previousRunOf(
  runs: readonly RunRead[],
  byId: ReadonlyMap<string, RunRead>,
  current: RunRead,
  questionHeldRun?: QuestionHeldRunOf,
): RunRead | undefined {
  if (current.continues !== null) return byId.get(current.continues);
  const askedNum = askedNumberOf(current.message);
  if (askedNum !== null) {
    const heldRun = questionHeldRun?.(askedNum) ?? null;
    return heldRun === null ? undefined : byId.get(heldRun);
  }
  const heldRun = broamHeldRunOf(current.message);
  if (heldRun !== null) return byId.get(heldRun);
  if (!current.isWake) return undefined;
  const index = runs.findIndex(({ id }) => id === current.id);
  for (let prev = index - 1; prev >= 0; prev--) {
    const candidate = runs[prev]!;
    if (candidate.hasBegun || candidate.limit !== null) return candidate;
  }
  return undefined;
}

const normalizeStarts = (starts: readonly (string | Pick<ThreadStartRecord, "messageId" | "runId">)[]): readonly Pick<ThreadStartRecord, "messageId" | "runId">[] =>
  starts.map((one) => (typeof one === "string" ? { messageId: one, runId: null } : one));

/**
 * Whether automation began a run: its message carries a start's ID or a T3 Code scheduled task's, or T3 Code recorded an
 * agent as its author. A wake, continuation, or Broam-sent message follows its exact target run (never an adjacent run
 * when a message ID or question number names the held run).
 */
export function isAutomationRun(
  runs: readonly RunRead[],
  runId: string,
  starts: readonly (string | Pick<ThreadStartRecord, "messageId" | "runId">)[],
  questionHeldRun?: QuestionHeldRunOf,
): boolean {
  const byId = new Map(runs.map((one) => [one.id, one]));
  const records = normalizeStarts(starts);
  const visited = new Set<string>();
  let current = byId.get(runId);
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    if (isAutomationMessage(current, records)) return true;
    current = previousRunOf(runs, byId, current, questionHeldRun);
  }
  return false;
}

/**
 * Resolves the models allowed for a held run from its own originating start — matched by the start's message ID or run
 * ID along the run's continuation/wake/Broam-message/question chain, never by a newer unrelated start on the same thread.
 * A `broam:asked:<n>` carry-on resolves strictly by question `n`'s `heldRun` (never by what ran next to it).
 * Returns `null` when the run was not begun by any recorded start (e.g. a person's turn, draft question, or unstarted scheduled task).
 */
export function startModelsForRun(
  runs: readonly RunRead[],
  runId: string,
  starts: readonly ThreadStartRecord[],
  questionHeldRun?: QuestionHeldRunOf,
): readonly Model[] | null {
  if (starts.length === 0) return null;
  const byId = new Map(runs.map((one) => [one.id, one]));
  const byMessage = new Map<string, ThreadStartRecord>();
  const byRun = new Map<string, ThreadStartRecord>();
  for (const one of starts) {
    if (one.messageId !== null && one.messageId !== "") byMessage.set(one.messageId, one);
    if (one.runId !== null) byRun.set(one.runId, one);
  }
  const visited = new Set<string>();
  let current = byId.get(runId);
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    const byMsg = byMessage.get(current.message);
    if (byMsg !== undefined) return byMsg.models;
    const byOwnRun = byRun.get(current.id);
    if (byOwnRun !== undefined) return byOwnRun.models;
    current = previousRunOf(runs, byId, current, questionHeldRun);
  }
  return null;
}

/** The held run named by an automatic move message ID, or `null` for any other message. */
export const autoMoveHeldRunOf = (message: string): string | null => /^broam:auto-move:(.+?)(?::msg)?:message$/u.exec(message)?.[1] ?? null;

/**
 * Whether `message` is one of Broam's own continuation IDs for `heldRun` (`resume`, `message`, or `override`), and if
 * so whether an override drove it. Moves, need questions, and a person's own Continue or message return `null`.
 */
export function continuationOf(message: string, heldRun: string): "open" | "override" | null {
  if (message === idsAfter(heldRun, "resume").message || message === idsAfter(heldRun, "message").message) return "open";
  const match = /^broam:override:([^:]+):(.+):message$/u.exec(message);
  if (match !== null && match[2] === heldRun && idsOfOverride(match[1]!, heldRun).message === message) return "override";
  return null;
}

export interface GoOnChoice {
  readonly kind: "resume" | "message";
  readonly ids: { readonly command: string; readonly message: string };
  readonly text: string;
  readonly continues: string | null;
}

/**
 * Single source of truth for what Broam sends to continue a held thread across ordinary release, override grant,
 * post-question carry-on, and provider move. Never resumes a question run or skips an owed post-question carry-on.
 * When `askedNumber` is given, every path uses `idsOfAsked(askedNumber)` so the hook never admits it via `#isOwn`.
 */
export function planGoOn(params: {
  readonly targetRun: string;
  readonly canResume: boolean;
  readonly askedNumber: number | null;
  readonly overridePressId: string | null;
  readonly move?: { readonly kind: "person"; readonly changeId: string } | { readonly kind: "auto" };
}): readonly GoOnChoice[] {
  const { targetRun, canResume, askedNumber, overridePressId, move } = params;
  const isAfterAsk = askedNumber !== null;
  const isOverride = overridePressId !== null;
  const mayResume = !isAfterAsk && !isOverride && canResume;
  const kinds: readonly ("resume" | "message")[] = mayResume ? ["resume", "message"] : ["message"];
  return kinds.map((kind) => {
    const ids = isAfterAsk
      ? idsOfAsked(askedNumber)
      : move !== undefined
        ? (move.kind === "person" ? idsOfMove(move.changeId, targetRun, kind) : idsOfAutoMove(targetRun, kind))
        : overridePressId !== null
          ? idsOfOverride(overridePressId, targetRun)
          : idsAfter(targetRun, kind);
    const text = isAfterAsk
      ? (isOverride ? OVERRIDE_AFTER_ASK_CARRY_ON : AFTER_ASK_CARRY_ON)
      : isOverride
        ? OVERRIDE_CARRY_ON
        : kind === "resume"
          ? RESUME
          : CARRY_ON;
    return { kind, ids, text, continues: kind === "resume" ? targetRun : null };
  });
}

/** Whether a run's message ID was produced by Broam for `move`. */
export const isMoveMessageOf = (message: string, move: Pick<StoredMove, "kind" | "changeId" | "heldRun">): boolean =>
  (["resume", "message"] as const).some((kind) =>
    move.kind === "person" ? move.changeId !== null && idsOfMove(move.changeId, move.heldRun, kind).message === message : idsOfAutoMove(move.heldRun, kind).message === message,
  );

/**
 * Whether a recorded move is due for a waiting thread, shared by `#next` and `#lookForMove` so their conditions cannot
 * part. Takes `holdOf`'s answer and no stored wait. When `found` is given, the fresh thread read must also agree: not
 * archived/deleted, no run in progress, the same latest executed run, and (for `queue-only`) a held queue still present.
 */
export function dueMoveOf(
  hold: ThreadHold,
  move: StoredMove | null,
  found?: ThreadRead | null,
): { readonly targetRun: string; readonly move: StoredMove } | null {
  if (hold.kind !== "after-run" && hold.kind !== "queue-only") return null;
  const targetRun = hold.run;
  if (move === null || move.ranAt !== null || move.heldRun !== targetRun || move.number <= hold.endedMove) return null;
  if (move.kind === "auto" && (hold.kind !== "after-run" || !hold.canAuto)) return null;
  if (found !== undefined) {
    if (found === null || found.isGone || found.present !== null || found.last?.id !== targetRun) return null;
    if (hold.kind === "queue-only" && !found.isQueueHeld) return null;
  }
  return { targetRun, move };
}

/** What a thread that waits stands on, and whether anything can be done about it at this moment. */
export interface Waiting {
  readonly seen: ThreadSeen;
  readonly after: Wait;
}

/** Details written before Broam dispatches an automatic move of a held automated thread. */
export interface AutoMovePlan {
  readonly workspace: string;
  readonly thread: string;
  readonly heldRun: string;
  readonly fromPoolId: string | null;
  readonly toPool: PoolNow;
  readonly toInstance: string;
  readonly toModel: string;
  readonly reasons: readonly Blocker[];
  readonly budget: BudgetId | null;
  readonly at: Seconds;
  readonly endedMove?: number;
}

export type RoomCheck = (workspace: string, thread: string, provider: KnownProvider, model: string, isAutomation?: boolean) => { readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null;
export type AutoTargetPick = (
  workspace: string,
  thread: string,
  currentProvider: KnownProvider | null,
  candidates: readonly { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[],
  isAutomation?: boolean,
) => { readonly provider: KnownProvider; readonly instance: string; readonly model: string; readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null;

type Server = Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf" | "instances"> & Partial<Pick<T3Code, "hasCatalog">>;

export interface Parts {
  readonly store: Pick<TurnStore, "wait" | "waits" | "moveWait" | "startsOfThread"> & Partial<Pick<TurnStore, "keepWait" | "question" | "questions" | "saveQuestion" | "startOf">>;
  readonly known?: Partial<Pick<Store, "activeMove" | "latestNeed" | "needs" | "removals">>;
  readonly holds: Pick<Holds, "end" | "endFor">;
  readonly claims: Pick<Claims, "make" | "drop">;
  readonly autoRuns?: Pick<AutoRuns, "make" | "drop">;
  readonly drawnPools?: (provider: KnownProvider, model: string | null) => readonly PoolId[];
  readonly onAutoRunDropped?: () => void;
  readonly onClaimsChanged?: () => void;
  readonly server: (workspace: string) => Server | undefined;
  readonly shown: (workspace: string, thread: string) => ThreadSeen | undefined;
  /** Is told before Broam sends something to go on after a run: whatever comes after that on `agent` began while its conversation was off hold, which it is since then. */
  readonly sends: (after: Pick<Wait, "workspace" | "thread" | "run">, clearSince: Milliseconds, message: string, agent: CodingAgent | null) => void;
  readonly isCurrent: () => boolean;
  readonly blockers: () => Blockers;
  readonly room?: () => RoomCheck;
  readonly autoTarget?: () => AutoTargetPick;
  /** Records an automatic move in the store before dispatching, returning the durable row or `null` if another move owns this held run. */
  readonly recordAutoMove?: (plan: AutoMovePlan) => Promise<StoredMove | null>;
  /** Ends a move in the background store after its local `Wait.endedMove` has already been recorded. */
  readonly endMove?: (number: number, endedAt: Seconds) => void;
  readonly now?: () => Seconds;
  readonly stop: AbortSignal;
  readonly wrong: (text: string) => void;
  readonly log: Log;
}

/** Goes on with the threads that wait, as soon as nothing blocks them, and lets their queue follow. */
export class GoingOn {
  readonly #parts: Parts;
  /** What had its turn in the present round of each workspace, by the run that it follows from. */
  readonly #tried = new Map<string, Set<string>>();
  /** The runs after which a thread did not go on when Broam tried last, each with until when that is taken to be so. */
  readonly #stuck = new Map<string, Milliseconds>();
  /** The workspaces whose round is under way. */
  readonly #atWork = new Set<string>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Has whatever did not go on have another turn in the next round. One that is under way is done first. It is called every five seconds. */
  again(): void {
    this.#tried.clear();
  }

  /** Forgets what was tried or stuck for a workspace that was removed. */
  remove(workspace: string): void {
    this.#tried.delete(workspace);
    for (const key of this.#stuck.keys()) if (key.startsWith(`${workspace}\n`)) this.#stuck.delete(key);
  }

  /** Whether Broam goes on with a thread by itself once its budget is open, as far as the last look at it showed. */
  goesOn(workspace: string, hold: ActiveHold): boolean {
    return (hold.kind === "queue-only" || !hold.isLeft) && this.#parts.server(workspace)?.isConnected === true && (this.#stuck.get(`${workspace}\n${hold.run}`) ?? 0) <= Date.now();
  }

  /** Goes on with what can, in every workspace at once, so that none waits for another. */
  async work(): Promise<void> {
    if (!this.#parts.isCurrent()) return;
    const waiting = new Set([
      ...this.#parts.store.waits().map(({ workspace }) => workspace),
      ...(this.#parts.store.questions?.().filter(isQuestionOwed).map(({ workspace }) => workspace) ?? []),
    ]);
    await Promise.all([...waiting].filter((workspace) => !this.#atWork.has(workspace)).map((workspace) => this.#workIn(workspace)));
  }

  /** Goes on with one thread of a workspace after another, in the order in which they began to wait. */
  async #workIn(workspace: string): Promise<void> {
    const tried = this.#tried.getOrInsertComputed(workspace, () => new Set());
    this.#atWork.add(workspace);
    try {
      for (let next = this.#next(workspace, tried); next !== undefined && !this.#parts.stop.aborted; next = this.#next(workspace, tried)) {
        const { seen, workKey } = next;
        // Whatever comes of it, it has another turn only in the next round.
        tried.add(workKey);
        const stuckRun = next.action === "follow" ? next.after.run : next.hold.run;
        const isDone = await (
          next.action === "follow"
            ? this.#letFollow(next.after, seen.latest!.id)
            : next.action === "move"
              ? this.#dispatchMove(workspace, seen.id, next.hold, next.move)
              : next.action === "need"
                ? this.#dispatchNeed(workspace, seen.id, next.hold, next.need)
                : next.action === "auto-plan"
                  ? this.#autoPlan(workspace, seen.id, next.hold)
                  : this.#goOn(workspace, seen.id, next.hold)
        ).catch((error: unknown) => (this.#parts.wrong(`The thread ${seen.title} does not go on yet: ${(error as Error).message}`), false));
        const key = `${workspace}\n${stuckRun}`;
        if (isDone) this.#stuck.delete(key);
        else this.#stuck.set(key, Date.now() + STUCK_FOR);
      }
    } finally {
      this.#atWork.delete(workspace);
    }
  }

  #availableStartModels(server: Server, models: readonly Model[]): { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[] {
    if (server.hasCatalog === false) return [];
    const available = new Map(server.instances.filter(({ isAvailable }) => isAvailable).map((one) => [one.instance, one]));
    return models.flatMap(({ instance, model }) => {
      const info = available.get(instance);
      return info === undefined ? [] : [{ provider: info.provider, instance, model }];
    });
  }

  #multiProviderStarts(workspace: string, thread: string, server: Server): readonly (readonly { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[])[] {
    const out: { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[][] = [];
    for (const start of this.#parts.store.startsOfThread(workspace, thread)) {
      const providers = new Set(start.models.flatMap(({ instance }) => {
        const agent = server.agentOf(instance);
        return agent === null ? [] : [providerOf(agent)];
      }));
      if (providers.size < 2) continue;
      const available = this.#availableStartModels(server, start.models);
      if (available.length > 0) out.push(available);
    }
    return out;
  }

  /** How `(workspace, thread)` is held right now, through the single `holdOf` function. */
  #holdOf(workspace: string, thread: string): ThreadHold {
    const { store, shown } = this.#parts;
    return holdOf(store.wait(workspace, thread), store.question?.(workspace, thread) ?? null, shown(workspace, thread), this.#parts.now?.());
  }

  /** Candidate threads in `workspace` (stored waits and `owed` question rows), ordered by when waiting began. */
  #candidatesIn(workspace: string): { readonly id: string; readonly seen: ThreadSeen; readonly wait: Wait | null; readonly question: ReturnType<NonNullable<Parts["store"]["question"]>>; readonly hold: ThreadHold; readonly since: Seconds }[] {
    const { store, shown } = this.#parts;
    const now = this.#parts.now?.() ?? 0;
    const ids = new Set<string>();
    for (const one of store.waits()) if (one.workspace === workspace) ids.add(one.thread);
    for (const q of store.questions?.() ?? []) if (q.workspace === workspace && isQuestionOwed(q)) ids.add(q.thread);
    const list: { readonly id: string; readonly seen: ThreadSeen; readonly wait: Wait | null; readonly question: ReturnType<NonNullable<Parts["store"]["question"]>>; readonly hold: ThreadHold; readonly since: Seconds }[] = [];
    for (const id of ids) {
      const seen = shown(workspace, id);
      if (seen === undefined || seen.isGone || seen.latest === null) continue;
      const wait = store.wait(workspace, id);
      const question = store.question?.(workspace, id) ?? null;
      const hold = holdOf(wait, question, seen, now);
      const since = hold.kind === "after-run" || hold.kind === "queue-only" ? hold.since : (wait?.since ?? now);
      list.push({ id, seen, wait, question, hold, since });
    }
    return list.toSorted((a, b) => a.since - b.since);
  }

  #next(workspace: string, tried: ReadonlySet<string>):
    | { readonly seen: ThreadSeen; readonly workKey: string; readonly action: "follow"; readonly after: Wait }
    | { readonly seen: ThreadSeen; readonly workKey: string; readonly action: "move"; readonly hold: ActiveHold; readonly move: StoredMove }
    | { readonly seen: ThreadSeen; readonly workKey: string; readonly action: "need"; readonly hold: ActiveHold; readonly need: StoredNeed }
    | { readonly seen: ThreadSeen; readonly workKey: string; readonly action: "release" | "auto-plan"; readonly hold: Extract<ThreadHold, { readonly kind: "after-run" }> }
    | undefined {
    const { store } = this.#parts;
    const server = this.#parts.server(workspace);
    // A server that is gone costs its round nothing. Its threads have their turn once it is back.
    if (!server?.isConnected) return undefined;
    const known = this.#parts.blockers();
    const autoPick = this.#parts.autoTarget?.();
    const removals = this.#parts.known?.removals?.() ?? [];
    for (const { id, seen, wait, question, hold } of this.#candidatesIn(workspace)) {
      const { latest, active, isQueueWaiting, model } = seen;
      if (hold.kind === "on-its-way") continue;
      if (hold.kind === "none") {
        // Recover a failed T3 Code auto-resume behind a passed wait (not a held state, purely queue/resume reconciliation).
        if (active === null && latest!.isOver && wait !== null && wait.state === "passed" && latest!.id !== wait.run && latest!.isFailed) {
          const workKey = `passed ${latest!.id}`;
          if (!tried.has(workKey)) return { seen, workKey, action: "follow", after: wait };
        }
        continue;
      }

      // 1. Whether a recorded move is due is decided by `dueMoveOf(hold, ...)`, shared with `#lookForMove`.
      const due = dueMoveOf(hold, this.#parts.known?.activeMove?.(workspace, id, hold.run) ?? null);
      if (due !== null) {
        // Wait with nothing written while the server's provider catalog has not arrived since connecting.
        if (server.hasCatalog === false) continue;
        const workKey = `move ${due.move.number} ${due.targetRun}`;
        if (!tried.has(workKey)) return { seen, workKey, action: "move", hold, move: due.move };
        continue;
      }

      const currentAgent = server.agentOf(model.instance);
      const decisionNow = (): Decision => known(workspace, id, currentAgent, model.model, wait?.isAutomation ? { isAutomation: true } : undefined);
      const isOpen = (): boolean => decisionNow().reasons.length === 0;

      // 2. Whether a pending need question is due is decided by `dueQuestionOf(..., hold, ...)`, shared with `#lookForNeed`.
      const dueNeed = dueQuestionOf(this.#parts.known?.latestNeed?.(workspace, id) ?? null, question, hold, removals);
      if (dueNeed !== null) {
        if (server.hasCatalog === false) continue;
        const decision = decisionNow();
        if (decision.reasons.length === 0) {
          store.saveQuestion?.(gonePendingQuestion(dueNeed.press));
        } else if (decision.reasons.some(({ kind }) => kind === "provider-limit")) {
          store.saveQuestion?.(gonePendingQuestion(dueNeed.press));
          continue;
        } else {
          const workKey = `need ${dueNeed.press.number} ${dueNeed.targetRun}`;
          if (!tried.has(workKey)) return { seen, workKey, action: "need", hold, need: dueNeed.press };
          continue;
        }
      }

      // 3. Only the queue waits: resume it once nothing blocks the thread.
      if (hold.kind === "queue-only") {
        const workKey = `passed ${hold.run}`;
        if (!tried.has(workKey) && isOpen()) return { seen, workKey, action: "follow", after: hold.wait };
        continue;
      }

      // 4. Waiting after a run: release once open (unless left to a person), or let a held queue follow when an owed carry-on is held back.
      if (hold.isLeft) continue;
      if (isOpen()) {
        const workKey = hold.owed ? `after-ask ${question!.number} ${hold.run} ${isQueueWaiting ? "q" : ""}` : `waiting ${hold.run}`;
        if (!tried.has(workKey)) return { seen, workKey, action: "release", hold };
        if (hold.owed && hold.wait !== null && hold.wait.state === "passed" && hold.wait.run !== hold.run && isQueueWaiting) {
          const followKey = `passed ${hold.run}`;
          if (!tried.has(followKey)) return { seen, workKey: followKey, action: "follow", after: hold.wait };
        }
        continue;
      }

      // 5. Original provider is still blocked: check whether any start on the thread listed another open provider before reading its runs.
      if (hold.canAuto && autoPick !== undefined) {
        const workKey = `auto-plan ${hold.run}`;
        if (!tried.has(workKey)) {
          const currentProvider = currentAgent === null ? null : providerOf(currentAgent);
          const candidateSets = this.#multiProviderStarts(workspace, id, server);
          if (candidateSets.some((candidates) => autoPick(workspace, id, currentProvider, candidates, true) !== null)) {
            return { seen, workKey, action: "auto-plan", hold };
          }
        }
      }
    }
    return undefined;
  }

  /**
   * A thread right before something is sent to it because of a run. That is still the latest one that ran: the thread says
   * so in an answer that is young, and T3 Code's list shows no other by now. Nothing may be sent when something blocks the
   * thread by now, or when Broam has fallen behind and cannot tell. With `isLast`, what the run needs of a loan is set
   * aside at once, before anything else is decided.
   */
  #isAuto(workspace: string, thread: string, runs: readonly RunRead[], runId: string): boolean {
    const startMessageIds = this.#parts.store.startsOfThread(workspace, thread).flatMap(({ messageId }) => (messageId !== null && messageId !== "" ? [messageId] : []));
    return isAutomationRun(runs, runId, startMessageIds);
  }

  #dropPending(ref: Pick<Wait, "workspace" | "thread">): void {
    this.#parts.claims.drop(ref);
    this.#parts.onClaimsChanged?.();
    if (this.#parts.autoRuns?.drop(ref)) this.#parts.onAutoRunDropped?.();
  }

  async #look(workspace: string, thread: string, run: string, server: Server, isLast = false): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly isBlocked: boolean; readonly isAutomation: boolean; readonly decision: Decision; readonly readAt: Seconds } | null> {
    const { blockers, isCurrent, shown, claims, autoRuns, drawnPools } = this.#parts;
    const readNow = (): Seconds => this.#parts.now?.() ?? Math.floor(Date.now() / 1000);
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const observed = await readObserved(
        () => server.read(thread, isYoung).catch((error: unknown) => {
          if (!isYoung.aborted) throw error;
          return undefined;
        }),
        readNow,
      );
      if (observed === undefined) continue;
      const { found, at: readAt } = observed;
      if (found === null || found.isGone || found.present !== null || found.last?.id !== run) return null;
      const seen = shown(workspace, thread);
      // A connection that went meanwhile takes longer to come back than this, so one that is there was there all the time.
      if (!server.isConnected || seen === undefined || seen.active !== null || seen.latest?.id !== run) return null;
      const isAutomation = this.#isAuto(workspace, thread, found.runs, run);
      const agent = server.agentOf(found.model.instance);
      const decision = blockers()(workspace, thread, agent, found.model.model, isAutomation ? { isAutomation: true } : undefined);
      const isBlocked = !isCurrent() || decision.reasons.length > 0;
      if (isLast && !isBlocked) {
        claims.make({ workspace, thread, run: null, after: run }, decision, readAt);
        if (Object.keys(decision.loans).length > 0) this.#parts.onClaimsChanged?.();
        if (isAutomation && decision.budget !== null && agent !== null) {
          autoRuns?.make({ workspace, thread, run: null, after: run }, decision.budget, drawnPools?.(providerOf(agent), found.model.model) ?? []);
        }
      }
      return { found, last: found.last, isBlocked, isAutomation, decision, readAt };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  /** Fresh look right before dispatching a move, re-checking the exact `dueMoveOf(hold, ...)` condition and provider catalog. */
  async #lookForMove(
    workspace: string,
    thread: string,
    targetRun: string,
    move: StoredMove,
    server: Server,
    target: Model,
    isLast = false,
  ): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly targetAgent: CodingAgent | null; readonly room: ReturnType<RoomCheck>; readonly isDue: boolean; readonly isAutomation: boolean; readonly readAt: Seconds } | null> {
    const { known, isCurrent, claims, autoRuns, drawnPools, room } = this.#parts;
    const readNow = (): Seconds => this.#parts.now?.() ?? Math.floor(Date.now() / 1000);
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const observed = await readObserved(
        () => server.read(thread, isYoung).catch((error: unknown) => {
          if (!isYoung.aborted) throw error;
          return undefined;
        }),
        readNow,
      );
      if (observed === undefined) continue;
      const { found, at: readAt } = observed;
      const currentHold = this.#holdOf(workspace, thread);
      const currentMove = known?.activeMove?.(workspace, thread, targetRun) ?? null;
      const due = currentMove?.number === move.number ? dueMoveOf(currentHold, currentMove, found) : null;
      if (!server.isConnected || due === null || due.targetRun !== targetRun) {
        return { found: found!, last: found?.last!, targetAgent: null, room: null, isDue: false, isAutomation: false, readAt };
      }
      // Do not end the move while the provider catalog has not arrived since connecting or standing is behind.
      if (server.hasCatalog === false || !isCurrent()) return null;
      const info = server.instances.find((one) => one.instance === target.instance && one.isAvailable);
      const targetAgent = info === undefined ? null : server.agentOf(target.instance);
      const isAutomation = move.kind === "auto" || this.#isAuto(workspace, thread, found!.runs, targetRun);
      const available = info === undefined || targetAgent === null || room === undefined ? null : room()(workspace, thread, info.provider, target.model, isAutomation);
      if (isLast && available !== null) {
        claims.make({ workspace, thread, run: null, after: targetRun }, available.decision, readAt);
        if (Object.keys(available.decision.loans).length > 0) this.#parts.onClaimsChanged?.();
        if (isAutomation && available.decision.budget !== null) {
          autoRuns?.make({ workspace, thread, run: null, after: targetRun }, available.decision.budget, drawnPools?.(info!.provider, target.model) ?? []);
        }
      }
      return { found: found!, last: found!.last!, targetAgent, room: available, isDue: true, isAutomation, readAt };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  #atOnce(): AbortSignal {
    return AbortSignal.any([this.#parts.stop, AbortSignal.timeout(AT_ONCE)]);
  }

  /** Resolves a question order number for `(workspace, thread)` to the held run it was about (reading TurnStore first, then immutable press rows). */
  #questionHeldRunOf(workspace: string, thread: string): QuestionHeldRunOf {
    return (number: number): string | null => {
      const row = this.#parts.store.question?.(workspace, thread) ?? null;
      if (row !== null && row.number === number) return row.heldRun;
      const press = this.#parts.known?.latestNeed?.(workspace, thread) ?? null;
      if (press !== null && press.number === number) return press.heldRun;
      return this.#parts.known?.needs?.().find((one) => one.workspace === workspace && one.thread === thread && one.number === number)?.heldRun ?? null;
    };
  }

  /**
   * Checks the thread's `owed` question against `found`: returns `{ number, ended }` where `number` is the carry-on
   * question number to send now (`null` when the debt is over or held back by a queued newer person message) and
   * `ended` is `true` only when the debt is over for good (the only case where `retire` writes `gone`).
   */
  #owedIn(workspace: string, thread: string, found: ThreadRead, retire = false): { readonly number: number | null; readonly ended: boolean } {
    const row = this.#parts.store.question?.(workspace, thread) ?? null;
    if (row?.state !== "owed") return { number: null, ended: true };
    const starts = this.#parts.store.startsOfThread(workspace, thread);
    if (isQuestionSatisfied(row, found.runs, starts)) {
      if (retire) this.#parts.store.saveQuestion?.(goneQuestion(row));
      return { number: null, ended: true };
    }
    if (isCarryOnHeldBack(row, found.runs, starts)) return { number: null, ended: false };
    return { number: row.number, ended: false };
  }

  /** Goes on with a thread waiting after a run, and says whether that worked or its budget is what stops it. */
  async #goOn(workspace: string, thread: string, hold: Extract<ThreadHold, { readonly kind: "after-run" }>): Promise<boolean> {
    const { store, holds } = this.#parts;
    const targetRun = hold.run;
    const ref = { workspace, thread, run: targetRun };
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const first = await this.#look(workspace, thread, targetRun, server);
    if (first === null) return false;
    if (first.isBlocked) {
      if (first.isAutomation && hold.canAuto && this.#parts.autoTarget !== undefined && this.#multiProviderStarts(workspace, thread, server).length > 0) {
        return this.#autoPlan(workspace, thread, hold);
      }
      return true;
    }
    const { found, last } = first;
    const agent = server.agentOf(found.model.instance);
    // The conversation goes on where it stopped, so the gateway has to let it through first.
    const isSame = agent !== null && last.conversation !== null && agent === server.agentOf(last.instance);
    if (isSame && !(await holds.end(sessionDigest(agent, last.conversation!)))) return false;
    if (!isSame && agent !== null && !(await holds.endFor(workspace, thread, agent))) return false;

    const isAskedRun = store.question?.(workspace, thread)?.run === targetRun;
    const isCarryOnOnly = hold.owed && !(hold.wait !== null && hold.wait.state === "waiting" && hold.wait.run === targetRun);
    const initialOwed = this.#owedIn(workspace, thread, found);
    // When here solely for an `owed` carry-on (no matching `waiting` wait for `targetRun`), send nothing if the debt is over or held back.
    // Write `gone` and drop a `passed` wait only when the debt is truly over, never while merely held back by a cancellable queued message.
    if (isCarryOnOnly && initialOwed.number === null) {
      if (initialOwed.ended) {
        this.#owedIn(workspace, thread, found, true);
        if (hold.wait !== null && hold.wait.state === "passed" && !found.isQueueHeld) store.moveWait(hold.wait, null);
      }
      return true;
    }

    // Use the single shared dispatch planner so ordinary release, override grant, and post-ask carry-on never diverge.
    const initialOverride = first.decision.overrides.length === 0 ? null : first.decision.overrides.reduce((best, one) => (one.number > best.number ? one : best));
    const initialPlan = planGoOn({
      targetRun,
      canResume: !isAskedRun && !isCarryOnOnly && last.limit !== null && (last.canResume || !isSame),
      askedNumber: initialOwed.number,
      overridePressId: initialOverride?.changeId ?? null,
    });
    for (const step of initialPlan) {
      // T3 Code refuses a continuation when somebody has gone on with the thread, and a message comes after that run as well. So it looks again before each.
      const clearSince = Date.now();
      const look = await this.#look(workspace, thread, targetRun, server, true);
      if (look === null || look.isBlocked) return look !== null;
      const latest = look.decision.overrides.length === 0 ? null : look.decision.overrides.reduce((best, one) => (one.number > best.number ? one : best));
      const owed = this.#owedIn(workspace, thread, look.found);
      if (isCarryOnOnly && owed.number === null) {
        this.#dropPending(ref);
        if (owed.ended) {
          this.#owedIn(workspace, thread, look.found, true);
          if (hold.wait !== null && hold.wait.state === "passed" && !look.found.isQueueHeld) store.moveWait(hold.wait, null);
        }
        return true;
      }
      // An override or owed carry-on can have arrived between the first look and this one: switch to a message so its hook brings the amount.
      if (step.kind === "resume" && (latest !== null || owed.number !== null)) {
        this.#dropPending(ref);
        continue;
      }
      const chosen = planGoOn({
        targetRun,
        canResume: step.kind === "resume",
        askedNumber: owed.number,
        overridePressId: latest?.changeId ?? null,
      })[0]!;
      if (isSame || latest !== null || owed.number !== null || agent !== null) this.#parts.sends(ref, clearSince, chosen.ids.message, agent);
      const { refused } = await server.goOn({ thread, ...chosen.ids, text: chosen.text, continues: chosen.continues }, this.#atOnce());
      if (refused === null) {
        if (owed.number === null && owed.ended) this.#owedIn(workspace, thread, look.found, true);
        this.#markSent(workspace, thread, hold, look.last.began);
        return true;
      }
      this.#dropPending(ref);
      if (chosen.kind === "message") this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    }
    if (hold.wait !== null && !hold.owed) store.moveWait(hold.wait, { ...hold.wait, state: "left" });
    return false;
  }

  /** Fresh look right before dispatching a need question, re-checking the exact `dueQuestionOf(..., hold, ...)` condition and provider catalog. */
  async #lookForNeed(
    workspace: string,
    thread: string,
    targetRun: string,
    need: StoredNeed,
    server: Server,
  ): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly agent: CodingAgent | null; readonly canAsk: boolean; readonly isDue: boolean } | null> {
    const { store, known, isCurrent, blockers } = this.#parts;
    const removals = known?.removals?.() ?? [];
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const found = await server.read(thread, isYoung).catch((error: unknown) => {
        if (!isYoung.aborted) throw error;
      });
      if (found === undefined) continue;
      const currentHold = this.#holdOf(workspace, thread);
      const currentPress = known?.latestNeed?.(workspace, thread) ?? null;
      const currentQuestion = store.question?.(workspace, thread) ?? null;
      const due = currentPress?.number === need.number ? dueQuestionOf(currentPress, currentQuestion, currentHold, removals, found) : null;
      if (!server.isConnected || due === null || due.targetRun !== targetRun) {
        return { found: found!, last: found?.last!, agent: null, canAsk: false, isDue: false };
      }
      if (server.hasCatalog === false || !isCurrent()) return null;
      const info = server.instances.find((one) => one.instance === need.instance && one.isAvailable);
      const agent = server.agentOf(found!.model.instance);
      const decision = blockers()(workspace, thread, agent, found!.model.model);
      const canAsk = info !== undefined && agent !== null && decision.reasons.length > 0 && !decision.reasons.some(({ kind }) => kind === "provider-limit");
      return { found: found!, last: found!.last!, agent, canAsk, isDue: true };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  /** Dispatches one pending need question (`ASK_MESSAGE`) for a held thread. */
  async #dispatchNeed(workspace: string, thread: string, hold: ActiveHold, need: StoredNeed): Promise<boolean> {
    const { store, holds } = this.#parts;
    const targetRun = hold.run;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const first = await this.#lookForNeed(workspace, thread, targetRun, need, server);
    if (first === null || !first.isDue) return false;
    if (!first.canAsk || first.agent === null) {
      store.saveQuestion?.(gonePendingQuestion(need));
      return true;
    }
    const { last, agent } = first;
    const isSame = last.conversation !== null && agent === server.agentOf(last.instance);
    if (isSame && !(await holds.end(sessionDigest(agent, last.conversation!)))) return false;
    if (!isSame && !(await holds.endFor(workspace, thread, agent))) return false;

    const clearSince = Date.now();
    const look = await this.#lookForNeed(workspace, thread, targetRun, need, server);
    if (look === null || !look.isDue) return false;
    if (!look.canAsk || look.agent === null) {
      store.saveQuestion?.(gonePendingQuestion(need));
      return true;
    }
    const ids = idsOfNeed(need.changeId, targetRun);
    this.#parts.sends({ workspace, thread, run: targetRun }, clearSince, ids.message, look.agent);
    const { refused } = await server.goOn({ thread, ...ids, text: ASK_MESSAGE, continues: null }, this.#atOnce());
    if (refused === null) {
      this.#markSent(workspace, thread, hold, look.last.began);
      return true;
    }
    store.saveQuestion?.(gonePendingQuestion(need));
    this.#parts.log.bad("Turns", `T3 Code does not ask the thread ${thread}: ${refused}`);
    return false;
  }

  /** Records that Broam dispatched a follow-up for `hold`, CAS-updating `hold.wait` or saving a `sent` wait only if no newer wait arrived. */
  #markSent(workspace: string, thread: string, hold: ActiveHold, began: Milliseconds): void {
    const { store } = this.#parts;
    if (hold.wait !== null) {
      store.moveWait(hold.wait, { ...hold.wait, run: hold.run, began, state: "sent" });
      return;
    }
    if (store.wait(workspace, thread) !== null) return;
    const seen = this.#parts.shown(workspace, thread);
    const q = store.question?.(workspace, thread) ?? null;
    store.keepWait?.({
      workspace,
      thread,
      run: hold.run,
      began,
      since: hold.since,
      pool: q?.agent == null ? "" : `${providerOf(q.agent)}/7d`,
      reasons: [],
      reopens: null,
      model: seen?.model.model ?? q?.model ?? "",
      state: "sent",
    });
  }

  /** Marks a move ended synchronously on the thread's wait in TurnStore, then asks the worker to write `ended_at`. */
  #endMove(workspace: string, thread: string, number: number): void {
    const current = this.#parts.store.wait(workspace, thread);
    if (current !== null && (current.endedMove ?? 0) < number) {
      this.#parts.store.moveWait(current, { ...current, endedMove: number });
    }
    this.#parts.endMove?.(number, this.#parts.now?.() ?? Math.floor(Date.now() / 1000));
  }

  /** Dispatches one recorded move (person or automatic) for `hold` through the single unified move path. */
  async #dispatchMove(workspace: string, thread: string, hold: ActiveHold, move: StoredMove): Promise<boolean> {
    const { store, holds } = this.#parts;
    const targetRun = hold.run;
    const ref = { workspace, thread, run: targetRun };
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const target: Model = { instance: move.to.instance, model: move.to.model };
    const first = await this.#lookForMove(workspace, thread, targetRun, move, server, target);
    if (first === null || !first.isDue) return false;
    if (first.room === null || first.targetAgent === null) {
      this.#endMove(workspace, thread, move.number);
      return true;
    }
    // End only any stale hold on the target coding agent; the old provider's conversation stays on hold.
    if (!(await holds.endFor(workspace, thread, first.targetAgent))) return false;
    const isAskedRun = store.question?.(workspace, thread)?.run === targetRun;
    const moveKind = move.kind === "person" ? ({ kind: "person", changeId: move.changeId! } as const) : ({ kind: "auto" } as const);
    const plan = planGoOn({
      targetRun,
      canResume: !isAskedRun && hold.kind === "after-run" && !hold.owed && first.last.limit !== null,
      askedNumber: this.#owedIn(workspace, thread, first.found).number,
      overridePressId: null,
      move: moveKind,
    });
    for (const step of plan) {
      const clearSince = Date.now();
      const look = await this.#lookForMove(workspace, thread, targetRun, move, server, target, true);
      if (look === null || !look.isDue) return false;
      if (look.room === null || look.targetAgent === null) {
        this.#endMove(workspace, thread, move.number);
        return true;
      }
      const owed = this.#owedIn(workspace, thread, look.found);
      if (step.kind === "resume" && owed.number !== null) {
        this.#dropPending(ref);
        continue;
      }
      const chosen = planGoOn({
        targetRun,
        canResume: step.kind === "resume",
        askedNumber: owed.number,
        overridePressId: null,
        move: moveKind,
      })[0]!;
      this.#parts.sends(ref, clearSince, chosen.ids.message, look.targetAgent);
      const { refused } = await server.goOn({ thread, ...chosen.ids, text: chosen.text, continues: chosen.continues, model: target }, this.#atOnce());
      if (refused === null) {
        if (owed.number === null && owed.ended) this.#owedIn(workspace, thread, look.found, true);
        this.#markSent(workspace, thread, hold, look.last.began);
        return true;
      }
      this.#dropPending(ref);
      if (chosen.kind === "message") {
        this.#endMove(workspace, thread, move.number);
        this.#parts.log.bad("Turns", `T3 Code does not move the thread ${thread}: ${refused}`);
      }
    }
    return false;
  }

  /** Records an automatic move row before dispatching, then takes the same `#dispatchMove` path as a person's move. */
  async #autoPlan(workspace: string, thread: string, hold: Extract<ThreadHold, { readonly kind: "after-run" }>): Promise<boolean> {
    const { store, autoTarget, blockers, recordAutoMove, now } = this.#parts;
    const run = hold.run;
    if (autoTarget === undefined || recordAutoMove === undefined) return true;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const starts = store.startsOfThread(workspace, thread);
    const check = await this.#look(workspace, thread, run, server);
    if (check === null) return false;
    if (!check.isBlocked) return this.#goOn(workspace, thread, hold);
    const questionHeldRun = this.#questionHeldRunOf(workspace, thread);
    const owed = hold.owed ? this.#owedIn(workspace, thread, check.found) : { number: null, ended: false };
    if (hold.owed && owed.number === null && !owed.ended) return true;
    const targetForModels = owed.number !== null ? questionHeldRun(owed.number) : run;
    const ownModels = targetForModels === null ? null : startModelsForRun(check.found.runs, targetForModels, starts, questionHeldRun);
    if (ownModels === null) {
      // Keep the negative check with the wait so it ends automatically when the wait ends.
      if (hold.wait !== null) store.moveWait(hold.wait, { ...hold.wait, isPersonRun: true });
      return true;
    }
    const providers = new Set(ownModels.flatMap(({ instance }) => {
      const agent = server.agentOf(instance);
      return agent === null ? [] : [providerOf(agent)];
    }));
    if (server.hasCatalog !== false && providers.size < 2) {
      // This held run came from a single-provider start, so it waits rather than borrowing another start's models.
      if (hold.wait !== null) store.moveWait(hold.wait, { ...hold.wait, isPersonRun: true });
      return true;
    }

    const currentAgent = server.agentOf(check.found.model.instance);
    const currentProvider = currentAgent === null ? null : providerOf(currentAgent);
    const candidates = this.#availableStartModels(server, ownModels);
    const picked = candidates.length === 0 ? null : autoTarget()(workspace, thread, currentProvider, candidates, true);
    if (picked === null) return true;

    const fromDecision = blockers()(workspace, thread, currentAgent, check.found.model.model, { isAutomation: true });
    const reasons = fromDecision.reasons.length > 0 ? fromDecision.reasons : (hold.wait?.reasons ?? []);
    const move = await recordAutoMove({
      workspace,
      thread,
      heldRun: run,
      fromPoolId: reasons[0]?.pool ?? null,
      toPool: picked.pool,
      toInstance: picked.instance,
      toModel: picked.model,
      reasons,
      budget: fromDecision.budget ?? picked.decision.budget,
      at: now?.() ?? Math.floor(Date.now() / 1000),
      ...(hold.endedMove > 0 ? { endedMove: hold.endedMove } : {}),
    });
    if (move === null) return true;
    return this.#dispatchMove(workspace, thread, hold, move);
  }

  /** Looks at the run that followed a held one without Broam, and has the queue follow it. T3 Code holds one that waited while it started again, and lets it follow only what a person sends. */
  async #letFollow(after: Wait, next: string): Promise<boolean> {
    const { workspace, thread, run } = after;
    const { store } = this.#parts;
    const server = this.#parts.server(workspace);
    const look = server === undefined ? null : await this.#look(workspace, thread, next, server);
    if (look === null) return false;
    const { found, last: passed, isBlocked } = look;
    // T3 Code tries to resume every coding agent. Where that needs a message it fails at once, and the thread waits as before.
    if (passed.isFailed && passed.continues === run && !passed.hasWorked && passed.limit === null) {
      store.moveWait(after, { ...after, run: passed.id, began: passed.began, state: "waiting" });
      return true;
    }
    if (!passed.isFailed) {
      if (!found.isQueueHeld || isBlocked) return true;
      const agent = server!.agentOf(found.model.instance);
      if (look.isAutomation && look.decision.budget !== null && agent !== null) {
        this.#parts.autoRuns?.make({ workspace, thread, run: null, after: passed.id }, look.decision.budget, this.#parts.drawnPools?.(providerOf(agent), found.model.model) ?? []);
      }
      const { refused } = await server!.resumeQueue(thread, `broam:queue:${passed.id}`, this.#atOnce());
      if (refused === null) {
        store.moveWait(after, null);
        return true;
      }
      if (this.#parts.autoRuns?.drop(after)) this.#parts.onAutoRunDropped?.();
      this.#parts.wrong(`T3 Code does not let the queue of the thread ${thread} go on: ${refused}`);
    }
    // A person has to see to the queue, until something else runs.
    store.moveWait(after, found.isQueueHeld ? { ...after, run: passed.id, began: passed.began } : null);
    return false;
  }
}
