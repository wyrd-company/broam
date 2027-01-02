import type { Log } from "../log.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { StoredChangeSet, StoredSubscriber } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import type { ThreadRead } from "../turns/types.ts";

const FIRST_BACKOFF = 5;
const MAX_BACKOFF = 5 * MINUTE;
const PATIENCE_MS = 30_000;

/** Deterministic message & command IDs for a change-set subscriber wakeup attempt. */
export const idsOfChangeSetWake = ({
  changeSetId,
  workspace,
  thread,
  wakeAttempt,
}: Pick<StoredSubscriber, "changeSetId" | "workspace" | "thread" | "wakeAttempt">): { readonly command: string; readonly message: string } => {
  const base = `broam:cs:${changeSetId}:${workspace}:${thread}:${wakeAttempt}`;
  return { command: base, message: `${base}:message` };
};

/** Plain-language wakeup text sent to a subscribed thread. */
export function changeSetWakeText(cs: StoredChangeSet, sub: StoredSubscriber): string {
  if (sub.pendingNotice === "withdrawn") {
    return `The change set ${cs.id} that you were waiting on was withdrawn by its author. Call show_budget or propose a new change set if you still need those changes.`;
  }
  if (sub.pendingNotice === "revised") {
    return `The change set ${cs.id} that you were waiting on was revised by its author to revision ${cs.revision}. Call show_budget to inspect the updated proposal.`;
  }
  if (cs.status === "applied") {
    return `An operator applied change set ${cs.id}. Call show_budget to see the updated budgets.`;
  }
  if (cs.status === "applied-with-edits") {
    return `An operator applied change set ${cs.id} with edits (as ${cs.supersededBy ?? "a tweaked draft"}). Call show_budget to see what was applied.`;
  }
  if (cs.status === "dismissed") {
    const note = cs.decisionNote ? ` Note: ${cs.decisionNote}` : "";
    return `An operator dismissed change set ${cs.id}.${note}`;
  }
  return `Change set ${cs.id} is now ${cs.status}.`;
}

export interface ChangeSetWakeupsParts {
  readonly store: Pick<Store, "books">;
  readonly server: (workspace: string) => (Partial<Pick<T3Code, "goOn">> & { readonly isConnected: boolean; readonly read: (thread: string, signal: AbortSignal) => Promise<ThreadRead | null> }) | undefined;
  readonly now: () => Seconds;
  readonly stop: AbortSignal;
  readonly log: Log;
}

/**
 * Delivers persisted `change_set_subscriber` wakeups (decisions and `withdrawn`/`revised` notices) via `t3code-client`
 * with exponential backoff up to 5 minutes, removing notice rows only after delivery succeeds or the thread is gone.
 */
export class ChangeSetWakeups {
  readonly #parts: ChangeSetWakeupsParts;
  readonly #inFlight = new Set<string>();

  constructor(parts: ChangeSetWakeupsParts) {
    this.#parts = parts;
  }

  /** Triggers delivery for all currently due subscribers. */
  work(): Promise<void>[] {
    const due = this.#parts.store.books.dueSubscribers(this.#parts.now());
    return due.flatMap((sub) => {
      const key = `${sub.changeSetId}\n${sub.workspace}\n${sub.thread}`;
      if (this.#inFlight.has(key)) return [];
      this.#inFlight.add(key);
      return [this.#deliver(sub).finally(() => this.#inFlight.delete(key))];
    });
  }

  async #deliver(sub: StoredSubscriber): Promise<void> {
    const { store, server: serverOf, now, stop, log } = this.#parts;
    const cs = store.books.changeSet(sub.changeSetId);
    if (cs === null) return;
    const server = serverOf(sub.workspace);
    const patience = (): AbortSignal => AbortSignal.any([stop, AbortSignal.timeout(PATIENCE_MS)]);

    let failed: string | null = null;
    let isGone = false;
    try {
      if (server?.isConnected !== true || server.goOn === undefined) {
        failed = "its T3 Code server does not answer";
      } else {
        const found = await server.read(sub.thread, patience());
        isGone = found === null || found.isGone || found.isDeleted === true;
        if (!isGone) {
          const text = changeSetWakeText(cs, sub);
          failed = (await server.goOn({ thread: sub.thread, ...idsOfChangeSetWake(sub), text, continues: null }, patience())).refused;
        }
      }
    } catch (error) {
      if (stop.aborted) return;
      failed = (error as Error).message;
    }

    const at = now();
    if (isGone) {
      store.books.deleteSubscriber(sub.changeSetId, sub.workspace, sub.thread);
      return;
    }
    if (failed === null) {
      if (sub.pendingNotice === "withdrawn") {
        store.books.deleteSubscriber(sub.changeSetId, sub.workspace, sub.thread);
      } else if (sub.pendingNotice === "revised") {
        store.books.clearSubscriberNotice(sub.changeSetId, sub.workspace, sub.thread);
      } else {
        store.books.markSubscriberNotified(sub.changeSetId, sub.workspace, sub.thread, at);
      }
      return;
    }

    const nextAttempt = sub.wakeAttempt + 1;
    const backoff = Math.min(MAX_BACKOFF, FIRST_BACKOFF * 2 ** Math.min(sub.wakeAttempt, 10));
    store.books.updateSubscriberRetry(sub.changeSetId, sub.workspace, sub.thread, nextAttempt, at + backoff);
    log.bad("ChangeSets", `Could not wake ${sub.workspace}/${sub.thread} for ${sub.changeSetId} (${failed}); retrying in ${backoff}s.`);
  }
}
