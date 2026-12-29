import type { Decision } from "../decisions/decisions.ts";
import type { Log } from "../log.ts";
import type { T3Code } from "../sources/t3code.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Claims } from "./claims.ts";
import type { Holds } from "./holds.ts";
import type { Blockers } from "./turns.ts";
import type { Milliseconds, RunRead, ThreadRead, ThreadSeen, Wait } from "./types.ts";
import { CARRY_ON, overrideMessage, RESUME } from "./words.ts";

/** How long T3 Code can take to say how a thread stands, and to take a command. A person can go on with the thread meanwhile, and a slow T3 Code still has to get its threads continued. */
const AT_ONCE = 2000;
/** How often Broam looks at a thread before it leaves it to the next round. */
const LOOKS = 3;
/** For how long a thread that did not go on although nothing blocked it is taken not to. */
const STUCK_FOR = 10 * 60_000;

/** The IDs of what goes on after a run. They follow from the run alone, so that sending it again after a lost answer or a restart begins nothing twice. */
export const idsAfter = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => ({ command: `broam:${kind}:${run}`, message: `broam:${kind}:${run}:message` });

/** The IDs of what goes on after an override press. They follow from the press and the thread alone, so that a retry joins the same run and sibling threads never collide. */
export const idsOfOverride = (pressId: string, thread: string): { readonly command: string; readonly message: string } => ({ command: `broam:override:${pressId}:${thread}`, message: `broam:override:${pressId}:${thread}:message` });

/** What a thread that waits stands on, and whether anything can be done about it at this moment. */
export interface Waiting {
  readonly seen: ThreadSeen;
  readonly after: Wait;
}

type Server = Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf">;

export interface Parts {
  readonly store: Pick<TurnStore, "waits" | "moveWait" | "isOverrideTold" | "keepOverrideMessage" | "dropOverrideMessage">;
  readonly holds: Pick<Holds, "end">;
  readonly claims: Pick<Claims, "make" | "drop">;
  readonly server: (workspace: string) => Server | undefined;
  readonly shown: (workspace: string, thread: string) => ThreadSeen | undefined;
  /** Is told before Broam sends something to go on after a run: whatever comes after that began while its conversation was off hold, which it is since then. */
  readonly sends: (after: Wait, clearSince: Milliseconds, message: string) => void;
  readonly isCurrent: () => boolean;
  readonly blockers: () => Blockers;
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
        const { seen, after } = next;
        // Whatever comes of it, it has another turn only in the next round.
        tried.add(`${after.state} ${seen.latest!.id}`);
        const isDone = await (after.state === "passed" ? this.#letFollow(after, seen.latest!.id) : this.#goOn(after)).catch((error: unknown) => (this.#parts.wrong(`The thread ${seen.title} does not go on yet: ${(error as Error).message}`), false));
        const key = `${workspace}\n${after.run}`;
        if (isDone) this.#stuck.delete(key);
        else this.#stuck.set(key, Date.now() + STUCK_FOR);
      }
    } finally {
      this.#atWork.delete(workspace);
    }
  }

  #next(workspace: string, tried: ReadonlySet<string>): Waiting | undefined {
    const { store, shown } = this.#parts;
    const server = this.#parts.server(workspace);
    // A server that is gone costs its round nothing. Its threads have their turn once it is back.
    if (!server?.isConnected) return undefined;
    const known = this.#parts.blockers();
    return store
      .waits()
      .filter((after) => after.workspace === workspace)
      .flatMap((after) => {
        const seen = shown(workspace, after.thread);
        return seen === undefined || seen.isGone || seen.latest === null ? [] : [{ seen, after }];
      })
      .find(({ seen, after }) => {
        const { id, latest, active, isQueueWaiting, model } = seen;
        if (active !== null || !latest!.isOver || tried.has(`${after.state} ${latest!.id}`)) return false;
        const isOpen = (): boolean => known(workspace, id, server.agentOf(model.instance), model.model).reasons.length === 0;
        // What failed can be T3 Code's own resume, which nothing has to be open for. Behind anything else its queue is let go.
        if (after.state === "passed") return latest!.id !== after.run && (latest!.isFailed || (isQueueWaiting && isOpen()));
        return after.state === "waiting" && latest!.id === after.run && isOpen();
      });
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

    // After an override the dispatch is a message for every coding agent, because it has to tell the amount and Codex runs no hook for a continuation.
    const untoldOf = (decision: Decision) => decision.overrides.filter(({ id }) => !store.isOverrideTold(workspace, thread, id));
    const hasOverride = untoldOf(first.decision).length > 0;
    const kinds = !hasOverride && last.canResume && last.limit !== null ? (["resume", "message"] as const) : (["message"] as const);
    for (const kind of kinds) {
      // T3 Code refuses a continuation when somebody has gone on with the thread, and a message comes after that run as well. So it looks again before each.
      const clearSince = Date.now();
      const look = await this.#look(after, run, server, true);
      if (look === null || look.isBlocked) return look !== null;
      const untold = untoldOf(look.decision);
      // An override can have arrived between the first look and this one: switch to a message so the agent hears of it.
      if (kind === "resume" && untold.length > 0) {
        claims.drop(after);
        continue;
      }
      const isOverride = kind === "message" && untold.length > 0;
      const overrideIds = isOverride ? untold.map(({ id }) => id) : [];
      const ids = isOverride ? idsOfOverride(untold.at(-1)!.changeId, thread) : idsAfter(run, kind);
      const text = isOverride ? overrideMessage(untold) : kind === "resume" ? RESUME : CARRY_ON;
      if (isSame || isOverride) this.#parts.sends(after, clearSince, ids.message);
      // Remember which grants this message names until its run actually begins; T3 Code's acknowledgement only queues it.
      if (isOverride) store.keepOverrideMessage(workspace, thread, ids.message, overrideIds);
      let refused: string | null;
      try {
        ({ refused } = await server.goOn({ thread, ...ids, text, continues: kind === "resume" ? run : null }, this.#atOnce()));
      } catch (error) {
        if (isOverride) store.dropOverrideMessage(workspace, thread, ids.message);
        throw error;
      }
      if (refused === null) {
        store.moveWait(after, { ...after, state: "sent" });
        return true;
      }
      if (isOverride) store.dropOverrideMessage(workspace, thread, ids.message);
      claims.drop(after);
      if (kind === "message") this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    }
    store.moveWait(after, { ...after, state: "left" });
    return false;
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
