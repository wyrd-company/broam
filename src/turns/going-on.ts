import type { Log } from "../log.ts";
import type { T3Code } from "../sources/t3code.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Holds } from "./holds.ts";
import type { Blockers } from "./turns.ts";
import type { ThreadRead, ThreadSeen, Wait } from "./types.ts";
import { CARRY_ON, RESUME } from "./words.ts";

/** How long after Broam looked at a thread what it sends can still go out. Without an answer by then it looks again, and sends the same once more. */
const AT_ONCE = 2000;

/** The IDs of what goes on after a run. They follow from the run alone, so that sending it again after a lost answer or a restart begins nothing twice. */
export const idsAfter = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => ({ command: `broam:${kind}:${run}`, message: `broam:${kind}:${run}:message` });

/** What a thread that waits stands on, and whether anything can be done about it at this moment. */
export interface Waiting {
  readonly seen: ThreadSeen;
  readonly after: Wait;
}

export interface Parts {
  readonly store: Pick<TurnStore, "waits" | "keepWait" | "forgetWait" | "decided">;
  readonly holds: Pick<Holds, "end">;
  readonly server: (workspace: string) => Pick<T3Code, "connect" | "read" | "goOn" | "resumeQueue" | "agentOf"> | undefined;
  readonly shown: (workspace: string, thread: string) => ThreadSeen | undefined;
  readonly isCurrent: () => boolean;
  readonly blockers: () => Blockers;
  /** How long T3 Code can take, and whether Broam stops. */
  readonly patience: () => AbortSignal;
  readonly stop: AbortSignal;
  readonly wrong: (text: string) => void;
  readonly log: Log;
}

/** Goes on with the threads that wait, as soon as nothing blocks them, and lets their queue follow. */
export class GoingOn {
  readonly #parts: Parts;
  /** What was tried in this round, by the run that it follows from. */
  readonly #tried = new Set<string>();
  /** The runs after which the queue cannot follow. Another run has to come first. */
  readonly #isOut = new Set<string>();
  #isAtWork = false;

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Begins another round, in which everything can be tried once more. */
  again(): void {
    this.#tried.clear();
  }

  /** Goes on with one thread after another, in the order in which they began to wait. */
  async work(): Promise<void> {
    if (this.#isAtWork || !this.#parts.isCurrent()) return;
    this.#isAtWork = true;
    try {
      for (let next = this.#next(); next !== undefined && !this.#parts.stop.aborted; next = this.#next()) {
        const { seen, after } = next;
        // Whatever comes of it, it is tried again only in the next round.
        this.#tried.add(`${after.state} ${seen.latest!.id}`);
        await (after.state === "passed" ? this.#letFollow(after) : this.#goOn(after)).catch((error: unknown) => this.#parts.wrong(`The thread ${seen.title} does not go on yet: ${(error as Error).message}`));
      }
    } finally {
      this.#isAtWork = false;
    }
  }

  #next(): Waiting | undefined {
    const { store, shown, server } = this.#parts;
    const known = this.#parts.blockers();
    return store
      .waits()
      .flatMap((after) => {
        const seen = shown(after.workspace, after.thread);
        return seen === undefined || seen.isGone || seen.latest === null ? [] : [{ seen, after }];
      })
      .find(({ seen, after }) => {
        const { workspace, id, latest, active, model } = seen;
        if (this.#tried.has(`${after.state} ${latest!.id}`)) return false;
        // The queue follows a run that was let through. One that is in progress is known to be only once it is decided.
        if (after.state === "passed") return !this.#isOut.has(latest!.id) && (latest!.isOver || store.decided(workspace, latest!.id)?.decision === "admitted");
        return after.state === "waiting" && active === null && latest!.isOver && latest!.id === after.run && known(workspace, id, server(workspace)?.agentOf(model.instance) ?? null, model.model).reasons.length === 0;
      });
  }

  async #goOn(after: Wait): Promise<void> {
    const { store, holds, blockers, patience } = this.#parts;
    const { workspace, thread, run } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return;
    /** The thread, when T3 Code would still go on with this run, and nothing blocks it now. It is read again before each thing that is sent. */
    const ready = async (): Promise<ThreadRead | null> => {
      await server.connect(patience());
      const found = await server.read(thread, patience());
      if (found === null || found.isGone || found.present !== null || found.last?.id !== run) return null;
      return blockers()(workspace, thread, server.agentOf(found.model.instance), found.model.model).reasons.length === 0 ? found : null;
    };
    const found = await ready();
    if (found === null) return;
    const last = found.last!;
    const agent = server.agentOf(found.model.instance);
    // The conversation goes on where it stopped, so the gateway has to let it through first.
    if (agent !== null && last.conversation !== null && agent === server.agentOf(last.instance) && !(await holds.end(sessionDigest(agent, last.conversation)))) return;

    // A coding agent that cannot resume needs a message, and so does a wake that was paused, because it did not fail.
    for (const kind of last.canResume && last.limit !== null ? (["resume", "message"] as const) : (["message"] as const)) {
      if ((await ready()) === null) return;
      const { refused } = await server.goOn({ thread, ...idsAfter(run, kind), text: kind === "resume" ? RESUME : CARRY_ON, continues: kind === "resume" ? run : null }, AbortSignal.any([patience(), AbortSignal.timeout(AT_ONCE)]));
      if (refused === null) return store.keepWait({ ...after, state: "sent" });
      if (kind === "message") this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
    }
    store.keepWait({ ...after, state: "left" });
  }

  /** Has the queue of a thread follow a run that Broam did not send. T3 Code holds one that waited while it started again, and lets it follow only what a person sends. */
  async #letFollow(after: Wait): Promise<void> {
    const { workspace, thread, run } = after;
    const { store, patience } = this.#parts;
    const server = this.#parts.server(workspace);
    const found = await server?.read(thread, patience());
    const passed = found?.present ?? found?.last;
    if (passed == null || passed.id === run) return;
    if (passed.isFailed) {
      this.#isOut.add(passed.id);
      // T3 Code tries to resume every coding agent. Where that needs a message it fails at once, and the thread waits as before.
      if (passed.continues === run && !passed.hasWorked && passed.limit === null) store.keepWait({ ...after, run: passed.id, began: passed.began, state: "waiting" });
      return;
    }
    // Whoever stopped a run decides about the queue.
    if (!found!.isQueueHeld || passed.isStopped) return store.forgetWait(workspace, thread);
    const { refused } = await server!.resumeQueue(thread, `broam:queue:${passed.id}`, patience());
    if (refused === null) return store.forgetWait(workspace, thread);
    this.#isOut.add(passed.id);
    this.#parts.log.bad("Turns", `T3 Code does not let the queue of the thread ${thread} go on: ${refused}`);
  }
}
