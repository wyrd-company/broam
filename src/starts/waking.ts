import type { Log } from "../log.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { ThreadRead } from "../turns/types.ts";
import { NOT_RESERVED, type StoredStart } from "./types.ts";

// Wakes the thread of an agent once the start that it asked for can begin, so that it need not ask again.
//
// A start that waits for this is `queued`. When there is room it is admitted like any other, and its thread gets a message.
// It has begun once the run that it is for does, and the turn of the message itself is none. When nothing begins within ten
// minutes, or the message cannot be sent, it is `queued` again in its old place. After three messages in vain it is `expired`.

/** How long something is set aside for a start whose thread was woken. */
export const WOKEN_FOR = 10 * MINUTE;
/** After how many messages that arrived and began nothing a thread is not woken any more. */
export const IN_VAIN_AT_MOST = 3;
/** How long after a message that could not be sent the next is tried: longer each time, and never longer than the last. */
const FIRST_AGAIN = 5;
const AGAIN_AT_MOST = 5 * MINUTE;
/** How long T3 Code can take to say how a thread stands, and to take the message. */
const PATIENCE = 30_000;

/** The IDs of a message. Each attempt has its own, because T3 Code runs a command once, and the same attempt has the same ones, also after a restart. */
export const idsOfWake = ({ id, wakeAttempt }: Pick<StoredStart, "id" | "wakeAttempt">): { readonly command: string; readonly message: string } => ({ command: `broam:start:${id}:${wakeAttempt}`, message: `broam:start:${id}:${wakeAttempt}:message` });

/** What the thread is told. */
export const wakeText = ({ id, requestId, chosen }: Pick<StoredStart, "id" | "requestId" | "chosen">): string =>
  `The work that had to wait as ${requestId} can begin now, with provider instance ${chosen!.instance} and model ${chosen!.model}. Call request_start once more with the request ID ${requestId} and begin it within ten minutes, as long as you still want it. If you do not, call withdraw_start with ${id}.`;

/** Whether a thread can be woken now: `away` while its server does not answer, and `gone` once T3 Code has deleted or archived it. */
export type Reach = "open" | "busy" | "away" | "gone";

const isWoken = ({ status, wokenAt, runId }: Pick<StoredStart, "status" | "wokenAt" | "runId">): boolean => status === "admitted" && wokenAt !== null && runId === null;

/** A woken start back in its old place, from when on it is tried again. */
export const queuedAgain = (start: StoredStart, nextTryAt: Seconds | null): StoredStart => ({ ...start, status: "queued", admittedAt: null, chosen: null, threadId: null, commandId: null, messageId: null, ...NOT_RESERVED, wokenAt: null, toldAt: null, nextTryAt });

/** What becomes of a woken start by the time alone, or `null` while it can still begin. Only a message that arrived counts as one in vain. */
export function afterTime(start: StoredStart, now: Seconds): StoredStart | null {
  if (!isWoken(start) || now < start.wokenAt! + WOKEN_FOR) return null;
  if (start.toldAt === null) return queuedAgain(start, null);
  const unusedAttempts = start.unusedAttempts + 1;
  const again = { ...queuedAgain(start, null), unusedAttempts };
  return unusedAttempts < IN_VAIN_AT_MOST ? again : { ...again, status: "expired", withdrawnAt: now };
}

interface Parts {
  readonly store: Pick<TurnStore, "start" | "putStart" | "transaction" | "wokenStarts">;
  readonly server: (workspace: string) => (Partial<Pick<T3Code, "goOn">> & { readonly isConnected: boolean; readonly read: (thread: string, signal: AbortSignal) => Promise<ThreadRead | null> }) | undefined;
  readonly now: () => Seconds;
  readonly stop: AbortSignal;
  readonly log: Log;
  /** Whoever waits for room has to look again, because some is free. */
  readonly freed: () => void;
}

/** Sends the messages. What became of each is written down before anything else is decided by it. */
export class Waking {
  readonly #parts: Parts;
  readonly #sending = new Set<string>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** The messages that are still to be sent, also those of before a restart. T3 Code runs the command of one once, so one that had arrived does nothing more. */
  work(): Promise<void>[] {
    return this.#parts.store.wokenStarts().filter(({ id, toldAt }) => toldAt === null && !this.#sending.has(id)).map((start) => {
      this.#sending.add(start.id);
      return this.#tell(start).finally(() => this.#sending.delete(start.id));
    });
  }

  async #tell(start: StoredStart): Promise<void> {
    const { store, server: serverOf, now, stop, log } = this.#parts;
    const thread = start.forThread!;
    const server = serverOf(start.workspace);
    const patience = (): AbortSignal => AbortSignal.any([stop, AbortSignal.timeout(PATIENCE)]);
    let failed: string | null;
    let isGone = false;
    try {
      if (server?.isConnected !== true || server.goOn === undefined) failed = "its T3 Code server does not answer";
      else {
        // The list can be a moment behind, and a message to a thread that works would wait in its queue.
        const found = await server.read(thread, patience());
        isGone = found === null || found.isGone || found.isDeleted === true;
        failed = isGone || found!.present !== null ? "it is busy" : (await server.goOn({ thread, ...idsOfWake(start), text: wakeText(start), continues: null }, patience())).refused;
      }
    } catch (error) {
      if (stop.aborted) return;
      failed = (error as Error).message;
    }
    const isFreed = store.transaction(() => {
      // It can have begun, been withdrawn or run out of time while T3 Code was asked.
      const current = store.start(start.id);
      if (current === null || !isWoken(current) || current.wakeAttempt !== start.wakeAttempt) return false;
      if (failed === null) {
        store.putStart({ ...current, toldAt: now() });
        return false;
      }
      store.putStart(isGone ? { ...current, ...NOT_RESERVED, status: "withdrawn", withdrawnAt: now() } : queuedAgain(current, now() + Math.min(AGAIN_AT_MOST, FIRST_AGAIN * 2 ** Math.min(10, current.wakeAttempt - 1))));
      return true;
    });
    if (!isFreed) return;
    if (!isGone) log.bad("Starts", `The thread ${thread} is not woken yet for ${start.requestId}: ${failed}`);
    this.#parts.freed();
  }
}
