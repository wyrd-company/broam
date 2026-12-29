import type { Decision } from "../decisions/decisions.ts";
import type { PoolNow } from "../decisions/standing.ts";
import type { Blocker, BudgetId, CodingAgent, KnownProvider } from "../interface/http-api.generated.ts";
import type { Log } from "../log.ts";
import type { Seconds } from "../pools/types.ts";
import { providerOf, sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { Store, StoredMove, StoredNeed } from "../store/store.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Claims } from "./claims.ts";
import type { Holds } from "./holds.ts";
import { AFTER_ASK_CARRY_ON, ASK_MESSAGE, idsOfNeed, OVERRIDE_AFTER_ASK_CARRY_ON } from "./need.ts";
import { askedNumberOf, dueQuestionOf, gonePendingQuestion, goneQuestion, idsOfAsked, isQuestionOwed, owedQuestionOf } from "./question.ts";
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

/**
 * Whether automation began a run: its message carries a start's ID or a T3 Code scheduled task's, or T3 Code recorded an
 * agent as its author. A wake, continuation, or Broam-sent message inherits whoever began the run before it.
 */
export function isAutomationRun(runs: readonly RunRead[], runId: string, startMessageIds: readonly string[]): boolean {
  const byId = new Map(runs.map((one) => [one.id, one]));
  const startIds = new Set(startMessageIds);
  const visited = new Set<string>();
  let current = byId.get(runId);
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    if (startIds.has(current.message) || current.scheduledTaskId !== null || current.createdBy === "agent") return true;
    if (current.continues !== null) {
      current = byId.get(current.continues);
      continue;
    }
    if (current.isWake || current.message.startsWith("broam:")) {
      const index = runs.findIndex(({ id }) => id === current!.id);
      current = index > 0 ? runs[index - 1] : undefined;
      continue;
    }
    return false;
  }
  return false;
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
 * part. When `found` is given, the fresh thread read must also agree: not archived/deleted, no run in progress, the
 * same latest executed run, and (when only the held queue waits without an owed question) a held queue still present.
 */
export function dueMoveOf(
  after: Wait | null,
  seen: ThreadSeen | undefined,
  move: StoredMove | null,
  found?: ThreadRead | null,
  isOwed = false,
): { readonly targetRun: string; readonly move: StoredMove } | null {
  if (after === null || after.state === "sent" || seen === undefined || seen.isGone || seen.active !== null || seen.latest === null || !seen.latest.isOver) return null;
  const isWaitingRun = (after.state === "waiting" || after.state === "left") && seen.latest.id === after.run;
  const isPassedQueue = after.state === "passed" && seen.latest.id !== after.run && !seen.latest.isFailed && (isOwed || seen.isQueueWaiting);
  if (!isWaitingRun && !isPassedQueue) return null;
  const targetRun = seen.latest.id;
  if (move === null || move.ranAt !== null || move.heldRun !== targetRun || move.number <= (after.endedMove ?? 0)) return null;
  if (move.kind === "auto" && after.state !== "waiting") return null;
  if (found !== undefined) {
    if (found === null || found.isGone || found.present !== null || found.last?.id !== targetRun) return null;
    if (isPassedQueue && !isOwed && !found.isQueueHeld) return null;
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

export type RoomCheck = (workspace: string, thread: string, provider: KnownProvider, model: string) => { readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null;
export type AutoTargetPick = (
  workspace: string,
  thread: string,
  currentProvider: KnownProvider | null,
  candidates: readonly { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[],
) => { readonly provider: KnownProvider; readonly instance: string; readonly model: string; readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null;

type Server = Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf" | "instances"> & Partial<Pick<T3Code, "hasCatalog">>;

export interface Parts {
  readonly store: Pick<TurnStore, "wait" | "waits" | "moveWait" | "startOf"> & Partial<Pick<TurnStore, "question" | "saveQuestion">>;
  readonly known?: Partial<Pick<Store, "activeMove" | "latestNeed" | "removals">>;
  readonly holds: Pick<Holds, "end" | "endFor">;
  readonly claims: Pick<Claims, "make" | "drop">;
  readonly server: (workspace: string) => Server | undefined;
  readonly shown: (workspace: string, thread: string) => ThreadSeen | undefined;
  /** Is told before Broam sends something to go on after a run: whatever comes after that on `agent` began while its conversation was off hold, which it is since then. */
  readonly sends: (after: Wait, clearSince: Milliseconds, message: string, agent: CodingAgent | null) => void;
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
  goesOn({ workspace, run, state }: Pick<Wait, "workspace" | "run" | "state">): boolean {
    return (state === "waiting" || state === "passed") && this.#parts.server(workspace)?.isConnected === true && (this.#stuck.get(`${workspace}\n${run}`) ?? 0) <= Date.now();
  }

  /** Goes on with what can, in every workspace at once, so that none waits for another. */
  async work(): Promise<void> {
    if (!this.#parts.isCurrent()) return;
    const waiting = new Set(this.#parts.store.waits().map(({ workspace }) => workspace));
    await Promise.all([...waiting].filter((workspace) => !this.#atWork.has(workspace)).map((workspace) => this.#workIn(workspace)));
  }

  /** Goes on with one thread of a workspace after another, in the order in which they began to wait. */
  async #workIn(workspace: string): Promise<void> {
    const tried = this.#tried.getOrInsertComputed(workspace, () => new Set());
    this.#atWork.add(workspace);
    try {
      for (let next = this.#next(workspace, tried); next !== undefined && !this.#parts.stop.aborted; next = this.#next(workspace, tried)) {
        const { seen, after, workKey, action } = next;
        // Whatever comes of it, it has another turn only in the next round.
        tried.add(workKey);
        const isDone = await (
          action === "follow"
            ? this.#letFollow(after, seen.latest!.id)
            : action === "after-ask"
              ? this.#goOnAfterAsk(after)
              : action === "move"
                ? this.#dispatchMove(after, seen.latest!.id, next.move!)
                : action === "need"
                  ? this.#dispatchNeed(after, seen.latest!.id, next.need!)
                  : action === "auto-plan"
                    ? this.#autoPlan(after)
                    : this.#goOn(after)
        ).catch((error: unknown) => (this.#parts.wrong(`The thread ${seen.title} does not go on yet: ${(error as Error).message}`), false));
        const key = `${workspace}\n${after.run}`;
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

  #hasMultiProviderStart(workspace: string, thread: string, server: Server): readonly { readonly provider: KnownProvider; readonly instance: string; readonly model: string }[] | null {
    const start = this.#parts.store.startOf(workspace, thread);
    if (start === null) return null;
    const providers = new Set(start.models.flatMap(({ instance }) => {
      const agent = server.agentOf(instance);
      return agent === null ? [] : [providerOf(agent)];
    }));
    if (providers.size < 2) return null;
    const available = this.#availableStartModels(server, start.models);
    return available.length === 0 ? null : available;
  }

  #next(workspace: string, tried: ReadonlySet<string>): (Waiting & { readonly workKey: string; readonly action: "release" | "follow" | "after-ask" | "move" | "need" | "auto-plan"; readonly move?: StoredMove; readonly need?: StoredNeed }) | undefined {
    const { store, shown } = this.#parts;
    const server = this.#parts.server(workspace);
    // A server that is gone costs its round nothing. Its threads have their turn once it is back.
    if (!server?.isConnected) return undefined;
    const known = this.#parts.blockers();
    const autoPick = this.#parts.autoTarget?.();
    const removals = this.#parts.known?.removals?.() ?? [];
    for (const after of store.waits()) {
      if (after.workspace !== workspace) continue;
      const seen = shown(workspace, after.thread);
      if (seen === undefined || seen.isGone || seen.latest === null) continue;
      const { id, latest, active, isQueueWaiting, model } = seen;
      if (active !== null || !latest.isOver) continue;

      const question = store.question?.(workspace, id) ?? null;
      const isOwed = isQuestionOwed(question);

      // 1. Whether a recorded move is due is decided by `dueMoveOf`, shared with `#lookForMove`.
      const due = dueMoveOf(after, seen, this.#parts.known?.activeMove?.(workspace, id, latest.id) ?? null, undefined, isOwed);
      if (due !== null) {
        // Wait with nothing written while the server's provider catalog has not arrived since connecting.
        if (server.hasCatalog === false) continue;
        const workKey = `move ${due.move.number} ${due.targetRun}`;
        if (!tried.has(workKey)) return { seen, after, workKey, action: "move", move: due.move };
        continue;
      }

      const currentAgent = server.agentOf(model.instance);
      const decisionNow = (): Decision => known(workspace, id, currentAgent, model.model);
      const isOpen = (): boolean => decisionNow().reasons.length === 0;

      // 2. Whether a pending need question is due is decided by `dueQuestionOf`, shared with `#lookForNeed`.
      const dueNeed = dueQuestionOf(this.#parts.known?.latestNeed?.(workspace, id) ?? null, question, after, seen, removals);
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
          if (!tried.has(workKey)) return { seen, after, workKey, action: "need", need: dueNeed.press };
          continue;
        }
      }

      // 3. Passed wait: post-ask message when a queued run ran ahead of the carry-on, or resume held queue / recover failed auto-resume.
      if (after.state === "passed") {
        if (isOwed && latest.id !== after.run && isOpen()) {
          const workKey = `after-ask ${question.number} ${after.run}`;
          if (!tried.has(workKey)) return { seen, after, workKey, action: "after-ask" };
          continue;
        }
        const workKey = `passed ${latest.id}`;
        if (!tried.has(workKey) && latest.id !== after.run && (latest.isFailed || (isQueueWaiting && isOpen()))) {
          return { seen, after, workKey, action: "follow" };
        }
        continue;
      }

      if (after.state !== "waiting" || latest.id !== after.run) continue;

      // 4. Original provider is open: release normally without moving.
      if (isOpen()) {
        const workKey = `waiting ${latest.id}`;
        if (!tried.has(workKey)) return { seen, after, workKey, action: "release" };
        continue;
      }

      // 5. Original provider is still blocked: check whether an automated start listed another open provider.
      if (!after.isPersonRun && autoPick !== undefined) {
        const workKey = `auto-plan ${after.run}`;
        if (!tried.has(workKey)) {
          const candidates = this.#hasMultiProviderStart(workspace, id, server);
          const currentProvider = currentAgent === null ? null : providerOf(currentAgent);
          if (candidates !== null && autoPick(workspace, id, currentProvider, candidates) !== null) {
            return { seen, after, workKey, action: "auto-plan" };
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
  async #look({ workspace, thread }: Wait, run: string, server: Server, isLast = false): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly isBlocked: boolean; readonly decision: Decision } | null> {
    const { blockers, isCurrent, shown, claims } = this.#parts;
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const found = await server.read(thread, isYoung).catch((error: unknown) => {
        if (!isYoung.aborted) throw error;
      });
      if (found === undefined) continue;
      if (found === null || found.isGone || found.present !== null || found.last?.id !== run) return null;
      const seen = shown(workspace, thread);
      // A connection that went meanwhile takes longer to come back than this, so one that is there was there all the time.
      if (!server.isConnected || seen === undefined || seen.active !== null || seen.latest?.id !== run) return null;
      const decision = blockers()(workspace, thread, server.agentOf(found.model.instance), found.model.model);
      const isBlocked = !isCurrent() || decision.reasons.length > 0;
      if (isLast && !isBlocked) claims.make({ workspace, thread, run: null, after: run }, decision);
      return { found, last: found.last, isBlocked, decision };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  /** Fresh look right before dispatching a move, re-checking the exact `dueMoveOf` condition and provider catalog. */
  async #lookForMove(
    after: Wait,
    targetRun: string,
    move: StoredMove,
    server: Server,
    target: Model,
    isLast = false,
  ): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly targetAgent: CodingAgent | null; readonly room: ReturnType<RoomCheck>; readonly isDue: boolean } | null> {
    const { store, known, isCurrent, shown, claims, room } = this.#parts;
    const { workspace, thread } = after;
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const found = await server.read(thread, isYoung).catch((error: unknown) => {
        if (!isYoung.aborted) throw error;
      });
      if (found === undefined) continue;
      const currentWait = store.wait(workspace, thread);
      const currentMove = known?.activeMove?.(workspace, thread, targetRun) ?? null;
      const isSameWait = currentWait !== null && currentWait.run === after.run && currentWait.state === after.state;
      const isOwed = isQuestionOwed(store.question?.(workspace, thread) ?? null);
      const due = isSameWait && currentMove?.number === move.number ? dueMoveOf(currentWait, shown(workspace, thread), currentMove, found, isOwed) : null;
      if (!server.isConnected || due === null || due.targetRun !== targetRun) {
        return { found: found!, last: found?.last!, targetAgent: null, room: null, isDue: false };
      }
      // Do not end the move while the provider catalog has not arrived since connecting or standing is behind.
      if (server.hasCatalog === false || !isCurrent()) return null;
      const info = server.instances.find((one) => one.instance === target.instance && one.isAvailable);
      const targetAgent = info === undefined ? null : server.agentOf(target.instance);
      const available = info === undefined || targetAgent === null || room === undefined ? null : room()(workspace, thread, info.provider, target.model);
      if (isLast && available !== null) claims.make({ workspace, thread, run: null, after: targetRun }, available.decision);
      return { found: found!, last: found!.last!, targetAgent, room: available, isDue: true };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  #atOnce(): AbortSignal {
    return AbortSignal.any([this.#parts.stop, AbortSignal.timeout(AT_ONCE)]);
  }

  /** Goes on with a thread, and says whether that worked or its budget is what stops it. */
  async #goOn(after: Wait): Promise<boolean> {
    const { store, holds, claims } = this.#parts;
    const { workspace, thread, run } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const first = await this.#look(after, run, server);
    if (first === null || first.isBlocked) return first !== null;
    const { found, last } = first;
    const agent = server.agentOf(found.model.instance);
    // The conversation goes on where it stopped, so the gateway has to let it through first.
    const isSame = agent !== null && last.conversation !== null && agent === server.agentOf(last.instance);
    if (isSame && !(await holds.end(sessionDigest(agent, last.conversation!)))) return false;
    if (!isSame && agent !== null && !(await holds.endFor(workspace, thread, agent))) return false;

    /** Reads the thread's `owed` question from `TurnStore`, retiring it synchronously if `found` shows it was satisfied. */
    const owedIn = (readFound: ThreadRead): number | null => {
      const row = store.question?.(workspace, thread) ?? null;
      if (row?.state !== "owed") return null;
      const owed = owedQuestionOf(row, readFound);
      if (owed === null) {
        store.saveQuestion?.(goneQuestion(row));
        return null;
      }
      return owed.number;
    };

    // Use the single shared dispatch planner so ordinary release, override grant, and post-ask carry-on never diverge.
    const initialOverride = first.decision.overrides.length === 0 ? null : first.decision.overrides.reduce((best, one) => (one.number > best.number ? one : best));
    const initialPlan = planGoOn({
      targetRun: run,
      canResume: last.limit !== null && (last.canResume || !isSame),
      askedNumber: owedIn(found),
      overridePressId: initialOverride?.changeId ?? null,
    });
    for (const step of initialPlan) {
      // T3 Code refuses a continuation when somebody has gone on with the thread, and a message comes after that run as well. So it looks again before each.
      const clearSince = Date.now();
      const look = await this.#look(after, run, server, true);
      if (look === null || look.isBlocked) return look !== null;
      const latest = look.decision.overrides.length === 0 ? null : look.decision.overrides.reduce((best, one) => (one.number > best.number ? one : best));
      const askedNumber = owedIn(look.found);
      // An override or owed carry-on can have arrived between the first look and this one: switch to a message so its hook brings the amount.
      if (step.kind === "resume" && (latest !== null || askedNumber !== null)) {
        claims.drop(after);
        continue;
      }
      const chosen = planGoOn({
        targetRun: run,
        canResume: step.kind === "resume",
        askedNumber,
        overridePressId: latest?.changeId ?? null,
      })[0]!;
      if (isSame || latest !== null || askedNumber !== null || agent !== null) this.#parts.sends(after, clearSince, chosen.ids.message, agent);
      const { refused } = await server.goOn({ thread, ...chosen.ids, text: chosen.text, continues: chosen.continues }, this.#atOnce());
      if (refused === null) {
        store.moveWait(after, { ...after, state: "sent" });
        return true;
      }
      claims.drop(after);
      if (chosen.kind === "message") this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    }
    store.moveWait(after, { ...after, state: "left" });
    return false;
  }

  /** Fresh look right before dispatching a need question, re-checking the exact `dueQuestionOf` condition and provider catalog. */
  async #lookForNeed(
    after: Wait,
    targetRun: string,
    need: StoredNeed,
    server: Server,
  ): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly agent: CodingAgent | null; readonly canAsk: boolean; readonly isDue: boolean } | null> {
    const { store, known, isCurrent, shown, blockers } = this.#parts;
    const { workspace, thread } = after;
    const removals = known?.removals?.() ?? [];
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const found = await server.read(thread, isYoung).catch((error: unknown) => {
        if (!isYoung.aborted) throw error;
      });
      if (found === undefined) continue;
      const currentWait = store.wait(workspace, thread);
      const currentPress = known?.latestNeed?.(workspace, thread) ?? null;
      const currentQuestion = store.question?.(workspace, thread) ?? null;
      const isSameWait = currentWait !== null && currentWait.run === after.run && currentWait.state === after.state;
      const due = isSameWait && currentPress?.number === need.number ? dueQuestionOf(currentPress, currentQuestion, currentWait, shown(workspace, thread), removals, found) : null;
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
  async #dispatchNeed(after: Wait, targetRun: string, need: StoredNeed): Promise<boolean> {
    const { store, holds } = this.#parts;
    const { workspace, thread } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const first = await this.#lookForNeed(after, targetRun, need, server);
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
    const look = await this.#lookForNeed(after, targetRun, need, server);
    if (look === null || !look.isDue) return false;
    if (!look.canAsk || look.agent === null) {
      store.saveQuestion?.(gonePendingQuestion(need));
      return true;
    }
    const ids = idsOfNeed(need.changeId, targetRun);
    this.#parts.sends(after, clearSince, ids.message, look.agent);
    const { refused } = await server.goOn({ thread, ...ids, text: ASK_MESSAGE, continues: null }, this.#atOnce());
    if (refused === null) {
      store.moveWait(after, { ...after, run: targetRun, began: look.last.began, state: "sent" });
      return true;
    }
    store.saveQuestion?.(gonePendingQuestion(need));
    this.#parts.log.bad("Turns", `T3 Code does not ask the thread ${thread}: ${refused}`);
    return false;
  }

  /** Sends Broam's post-ask carry-on message when an ask turn ended and a pre-existing queued message ran ahead of it. */
  async #goOnAfterAsk(after: Wait): Promise<boolean> {
    const { store, holds, claims, blockers, isCurrent, shown } = this.#parts;
    const { workspace, thread, run } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    let found: ThreadRead | null = null;
    for (let left = LOOKS; left > 0 && server.isConnected; left--) {
      const isYoung = this.#atOnce();
      const read = await server.read(thread, isYoung).catch((error: unknown) => {
        if (!isYoung.aborted) throw error;
      });
      if (read === undefined) continue;
      found = read;
      break;
    }
    const readFound = found;
    if (readFound === null || readFound.isGone || readFound.present !== null) return false;
    const seen = shown(workspace, thread);
    if (!server.isConnected || seen === undefined || seen.active !== null || !isCurrent()) return false;
    const agent = server.agentOf(readFound.model.instance);
    const decision = blockers()(workspace, thread, agent, readFound.model.model);
    if (decision.reasons.length > 0) return true;
    const row = store.question?.(workspace, thread) ?? null;
    const owed = owedQuestionOf(row, readFound);
    if (owed === null) {
      if (row?.state === "owed") store.saveQuestion?.(goneQuestion(row));
      if (!readFound.isQueueHeld) store.moveWait(after, null);
      return true;
    }
    const last = readFound.last;
    const isSame = agent !== null && last?.conversation != null && agent === server.agentOf(last.instance);
    if (isSame && !(await holds.end(sessionDigest(agent, last.conversation!)))) return false;
    if (!isSame && agent !== null && !(await holds.endFor(workspace, thread, agent))) return false;

    const clearSince = Date.now();
    const fresh = await server.read(thread, this.#atOnce()).catch(() => null);
    if (fresh === null || fresh.isGone || fresh.present !== null || !server.isConnected || !isCurrent()) return false;
    const freshRow = store.question?.(workspace, thread) ?? null;
    const freshOwed = owedQuestionOf(freshRow, fresh);
    if (freshOwed === null) {
      if (freshRow?.state === "owed") store.saveQuestion?.(goneQuestion(freshRow));
      if (!fresh.isQueueHeld) store.moveWait(after, null);
      return true;
    }
    const freshDecision = blockers()(workspace, thread, agent, fresh.model.model);
    if (freshDecision.reasons.length > 0) return true;
    const freshOverride = freshDecision.overrides.length === 0 ? null : freshDecision.overrides.reduce((best, one) => (one.number > best.number ? one : best));
    const chosen = planGoOn({ targetRun: fresh.last?.id ?? run, canResume: false, askedNumber: freshOwed.number, overridePressId: freshOverride?.changeId ?? null })[0]!;
    if (fresh.runs.some((one) => askedNumberOf(one.message) === freshOwed.number && (one.hasBegun || one.isOver))) {
      store.saveQuestion?.(goneQuestion(freshOwed));
      if (!fresh.isQueueHeld) store.moveWait(after, null);
      return true;
    }
    claims.make({ workspace, thread, run: null, after: fresh.last?.id ?? run }, freshDecision);
    this.#parts.sends(after, clearSince, chosen.ids.message, agent);
    const { refused } = await server.goOn({ thread, ...chosen.ids, text: chosen.text, continues: chosen.continues }, this.#atOnce());
    if (refused === null) {
      store.moveWait(after, { ...after, began: fresh.last?.began ?? after.began, state: "sent" });
      return true;
    }
    claims.drop(after);
    this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    return false;
  }

  /** Marks a move ended synchronously on the thread's wait in TurnStore, then asks the worker to write `ended_at`. */
  #endMove(after: Wait, number: number): void {
    const current = this.#parts.store.wait(after.workspace, after.thread);
    if (current !== null && current.run === after.run && (current.endedMove ?? 0) < number) {
      this.#parts.store.moveWait(current, { ...current, endedMove: number });
    }
    this.#parts.endMove?.(number, this.#parts.now?.() ?? Math.floor(Date.now() / 1000));
  }

  /** Dispatches one recorded move (person or automatic) for `targetRun` through the single unified move path. */
  async #dispatchMove(after: Wait, targetRun: string, move: StoredMove): Promise<boolean> {
    const { store, holds, claims } = this.#parts;
    const { workspace, thread } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const target: Model = { instance: move.to.instance, model: move.to.model };
    const first = await this.#lookForMove(after, targetRun, move, server, target);
    if (first === null || !first.isDue) return false;
    if (first.room === null || first.targetAgent === null) {
      this.#endMove(after, move.number);
      return true;
    }
    // End only any stale hold on the target coding agent; the old provider's conversation stays on hold.
    if (!(await holds.endFor(workspace, thread, first.targetAgent))) return false;
    const owedIn = (readFound: ThreadRead): number | null => {
      const row = store.question?.(workspace, thread) ?? null;
      if (row?.state !== "owed") return null;
      const owed = owedQuestionOf(row, readFound);
      if (owed === null) {
        store.saveQuestion?.(goneQuestion(row));
        return null;
      }
      return owed.number;
    };
    const moveKind = move.kind === "person" ? ({ kind: "person", changeId: move.changeId! } as const) : ({ kind: "auto" } as const);
    const plan = planGoOn({
      targetRun,
      canResume: after.state !== "passed" && first.last.limit !== null,
      askedNumber: owedIn(first.found),
      overridePressId: null,
      move: moveKind,
    });
    for (const step of plan) {
      const clearSince = Date.now();
      const look = await this.#lookForMove(after, targetRun, move, server, target, true);
      if (look === null || !look.isDue) return false;
      if (look.room === null || look.targetAgent === null) {
        this.#endMove(after, move.number);
        return true;
      }
      const askedNumber = owedIn(look.found);
      if (step.kind === "resume" && askedNumber !== null) {
        claims.drop(after);
        continue;
      }
      const chosen = planGoOn({
        targetRun,
        canResume: step.kind === "resume",
        askedNumber,
        overridePressId: null,
        move: moveKind,
      })[0]!;
      this.#parts.sends(after, clearSince, chosen.ids.message, look.targetAgent);
      const { refused } = await server.goOn({ thread, ...chosen.ids, text: chosen.text, continues: chosen.continues, model: target }, this.#atOnce());
      if (refused === null) {
        store.moveWait(after, { ...after, run: targetRun, began: look.last.began, state: "sent" });
        return true;
      }
      claims.drop(after);
      if (chosen.kind === "message") {
        this.#endMove(after, move.number);
        this.#parts.log.bad("Turns", `T3 Code does not move the thread ${thread}: ${refused}`);
      }
    }
    return false;
  }

  /** Records an automatic move row before dispatching, then takes the same `#dispatchMove` path as a person's move. */
  async #autoPlan(after: Wait): Promise<boolean> {
    const { store, autoTarget, blockers, recordAutoMove, now } = this.#parts;
    const { workspace, thread, run } = after;
    if (autoTarget === undefined || recordAutoMove === undefined) return true;
    const server = this.#parts.server(workspace);
    if (server === undefined) return false;
    const start = store.startOf(workspace, thread);
    const check = await this.#look(after, run, server);
    if (check === null) return false;
    if (!check.isBlocked) return this.#goOn(after);
    if (start === null || !isAutomationRun(check.found.runs, run, start.messageIds)) {
      // Keep the negative check with the wait so it ends automatically when the wait ends.
      store.moveWait(after, { ...after, isPersonRun: true });
      return true;
    }

    const currentAgent = server.agentOf(check.found.model.instance);
    const currentProvider = currentAgent === null ? null : providerOf(currentAgent);
    const candidates = this.#hasMultiProviderStart(workspace, thread, server);
    const picked = candidates === null ? null : autoTarget()(workspace, thread, currentProvider, candidates);
    if (picked === null) return true;

    const fromDecision = blockers()(workspace, thread, currentAgent, check.found.model.model);
    const reasons = fromDecision.reasons.length > 0 ? fromDecision.reasons : after.reasons;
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
      ...(after.endedMove === undefined ? {} : { endedMove: after.endedMove }),
    });
    if (move === null) return true;
    return this.#dispatchMove(after, run, move);
  }

  /** Looks at the run that followed a held one without Broam, and has the queue follow it. T3 Code holds one that waited while it started again, and lets it follow only what a person sends. */
  async #letFollow(after: Wait, next: string): Promise<boolean> {
    const { workspace, thread, run } = after;
    const { store } = this.#parts;
    const server = this.#parts.server(workspace);
    const look = server === undefined ? null : await this.#look(after, next, server);
    if (look === null) return false;
    const { found, last: passed, isBlocked } = look;
    // T3 Code tries to resume every coding agent. Where that needs a message it fails at once, and the thread waits as before.
    if (passed.isFailed && passed.continues === run && !passed.hasWorked && passed.limit === null) {
      store.moveWait(after, { ...after, run: passed.id, began: passed.began, state: "waiting" });
      return true;
    }
    if (!passed.isFailed) {
      if (!found.isQueueHeld || isBlocked) return true;
      const { refused } = await server!.resumeQueue(thread, `broam:queue:${passed.id}`, this.#atOnce());
      if (refused === null) {
        store.moveWait(after, null);
        return true;
      }
      this.#parts.wrong(`T3 Code does not let the queue of the thread ${thread} go on: ${refused}`);
    }
    // A person has to see to the queue, until something else runs.
    store.moveWait(after, found.isQueueHeld ? { ...after, run: passed.id, began: passed.began } : null);
    return false;
  }
}
