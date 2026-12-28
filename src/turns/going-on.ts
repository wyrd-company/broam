import type { Log } from "../log.ts";
import type { T3Code } from "../sources/t3code.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Holds } from "./holds.ts";
import type { Blockers } from "./turns.ts";
import type { Milliseconds, RunRead, ThreadRead, ThreadSeen, Wait } from "./types.ts";
import { CARRY_ON, RESUME } from "./words.ts";

/** How long T3 Code can take to say how a thread stands, and to take a command. A person can go on with the thread meanwhile, and a slow T3 Code still has to get its threads continued. */
const AT_ONCE = 2000;
/** How often Broam looks at a thread before it leaves it to the next round. */
const LOOKS = 3;

/** The IDs of what goes on after a run. They follow from the run alone, so that sending it again after a lost answer or a restart begins nothing twice. */
export const idsAfter = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => ({ command: `broam:${kind}:${run}`, message: `broam:${kind}:${run}:message` });

/** What a thread that waits stands on, and whether anything can be done about it at this moment. */
export interface Waiting {
  readonly seen: ThreadSeen;
  readonly after: Wait;
}

type Server = Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf">;

export interface Parts {
  readonly store: Pick<TurnStore, "waits" | "moveWait">;
  readonly holds: Pick<Holds, "end">;
  readonly server: (workspace: string) => Server | undefined;
  readonly shown: (workspace: string, thread: string) => ThreadSeen | undefined;
  /** Is told before Broam sends something to go on after a run: whatever comes after that began while its conversation was off hold, which it is since then. */
  readonly sends: (after: Wait, clearSince: Milliseconds) => void;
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
  /** The workspaces whose round is under way. */
  readonly #atWork = new Set<string>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Has whatever did not go on have another turn in the next round. One that is under way is done first. It is called every five seconds. */
  again(): void {
    this.#tried.clear();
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
        await (after.state === "passed" ? this.#letFollow(after, seen.latest!.id) : this.#goOn(after)).catch((error: unknown) => this.#parts.wrong(`The thread ${seen.title} does not go on yet: ${(error as Error).message}`));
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
   * thread by now, or when Broam has fallen behind and cannot tell.
   */
  async #look({ workspace, thread }: Wait, run: string, server: Server): Promise<{ readonly found: ThreadRead; readonly last: RunRead; readonly isBlocked: boolean } | null> {
    const { blockers, isCurrent, shown } = this.#parts;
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
      return { found, last: found.last, isBlocked: !isCurrent() || blockers()(workspace, thread, server.agentOf(found.model.instance), found.model.model).reasons.length > 0 };
    }
    if (server.isConnected) this.#parts.wrong(`T3 Code takes too long to say how the thread ${thread} stands. Broam tries again.`);
    return null;
  }

  #atOnce(): AbortSignal {
    return AbortSignal.any([this.#parts.stop, AbortSignal.timeout(AT_ONCE)]);
  }

  async #goOn(after: Wait): Promise<void> {
    const { store, holds } = this.#parts;
    const { workspace, thread, run } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return;
    const first = await this.#look(after, run, server);
    if (first === null || first.isBlocked) return;
    const { found, last } = first;
    const agent = server.agentOf(found.model.instance);
    // The conversation goes on where it stopped, so the gateway has to let it through first.
    const isSame = agent !== null && last.conversation !== null && agent === server.agentOf(last.instance);
    if (isSame && !(await holds.end(sessionDigest(agent, last.conversation!)))) return;

    // A coding agent that cannot resume needs a message, and so does a wake that was paused, because it did not fail.
    for (const kind of last.canResume && last.limit !== null ? (["resume", "message"] as const) : (["message"] as const)) {
      // T3 Code refuses a continuation when somebody has gone on with the thread, and a message comes after that run as well. So it looks again before each.
      const clearSince = Date.now();
      const look = await this.#look(after, run, server);
      if (look === null || look.isBlocked) return;
      if (isSame) this.#parts.sends(after, clearSince);
      const { refused } = await server.goOn({ thread, ...idsAfter(run, kind), text: kind === "resume" ? RESUME : CARRY_ON, continues: kind === "resume" ? run : null }, this.#atOnce());
      if (refused === null) return store.moveWait(after, { ...after, state: "sent" });
      if (kind === "message") this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    }
    store.moveWait(after, { ...after, state: "left" });
  }

  /** Looks at the run that followed a held one without Broam, and has the queue follow it. T3 Code holds one that waited while it started again, and lets it follow only what a person sends. */
  async #letFollow(after: Wait, next: string): Promise<void> {
    const { workspace, thread, run } = after;
    const { store } = this.#parts;
    const server = this.#parts.server(workspace);
    const look = server === undefined ? null : await this.#look(after, next, server);
    if (look === null) return;
    const { found, last: passed, isBlocked } = look;
    // T3 Code tries to resume every coding agent. Where that needs a message it fails at once, and the thread waits as before.
    if (passed.isFailed && passed.continues === run && !passed.hasWorked && passed.limit === null) return store.moveWait(after, { ...after, run: passed.id, began: passed.began, state: "waiting" });
    if (!passed.isFailed) {
      if (!found.isQueueHeld || isBlocked) return;
      const { refused } = await server!.resumeQueue(thread, `broam:queue:${passed.id}`, this.#atOnce());
      if (refused === null) return store.moveWait(after, null);
      this.#parts.wrong(`T3 Code does not let the queue of the thread ${thread} go on: ${refused}`);
    }
    // A person has to see to the queue, until something else runs.
    store.moveWait(after, found.isQueueHeld ? { ...after, run: passed.id, began: passed.began } : null);
  }
}
