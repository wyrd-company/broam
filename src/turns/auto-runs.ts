import type { BudgetId, PoolId } from "../interface/http-api.generated.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { AutoRun, ThreadRead, ThreadSeen } from "./types.ts";

/** How long an unbegun automation run dispatched by Broam holds a narrowed place before timing out. */
const BEGINS_WITHIN = 10 * MINUTE;

interface Parts {
  readonly store: Pick<TurnStore, "autoRuns" | "moveAutoRun" | "removeAutoRuns">;
  readonly now: () => Seconds;
}

/**
 * Tracks automated runs begun without a start (T3 Code scheduled tasks, agent-authored runs, and held automated
 * threads continued by Broam) so each holds its narrowed budget's one place until its run ends.
 */
export class AutoRuns {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Unended automated runs that currently hold a narrowed place. */
  live(): AutoRun[] {
    const now = this.#parts.now();
    return this.#parts.store.autoRuns().filter(({ run, at, endedAt }) => (run === null ? now < at + BEGINS_WITHIN : endedAt === null));
  }

  /** Records an automated run as holding its narrowed pools, replacing any unbegun placeholder for the same thread. */
  make({ workspace, thread, run, after }: Pick<AutoRun, "workspace" | "thread" | "run" | "after">, budget: BudgetId, pools: readonly PoolId[]): void {
    this.drop({ workspace, thread });
    if (pools.length === 0) return;
    this.#parts.store.moveAutoRun({ workspace, thread, run }, { workspace, thread, run, after, at: this.#parts.now(), endedAt: null, budget, pools });
  }

  /** Releases an unbegun automated run placeholder when dispatch fails or is cancelled, returning whether one was held. */
  drop({ workspace, thread }: Pick<AutoRun, "workspace" | "thread">): boolean {
    const had = this.#parts.store.autoRuns().some((one) => one.workspace === workspace && one.thread === thread && one.run === null);
    if (had) this.#parts.store.moveAutoRun({ workspace, thread, run: null });
    return had;
  }

  /**
   * Follows T3 Code shell updates using per-run final-state evidence only (matching Claims and Starts).
   * Returns whether thread detail should be inspected and whether any held place was freed.
   */
  follow({ workspace, id, active, latest, isGone, isDeleted }: Pick<ThreadSeen, "workspace" | "id" | "active" | "latest" | "isGone" | "isDeleted">): { readonly needsInspect: boolean; readonly ended: boolean } {
    const { store } = this.#parts;
    const deleted = isDeleted === true || (isGone && isDeleted !== false);
    const present = active ?? (latest !== null && (latest.hasBegun || latest.isOver) ? latest.id : null);
    let needsInspect = false;
    let ended = false;
    for (const one of store.autoRuns()) {
      if (one.workspace !== workspace || one.thread !== id || one.endedAt !== null) continue;
      const run = one.run ?? (present === one.after ? null : present);
      if (run === null) {
        if (deleted) {
          store.moveAutoRun(one);
          ended = true;
        } else if (isGone) {
          needsInspect = true;
        }
        continue;
      }
      const latestIsOwn = latest?.id === run;
      const isOver = deleted || (latestIsOwn && latest.isOver);
      if (isOver) {
        store.moveAutoRun(one);
        ended = true;
      } else {
        if (run !== one.run) store.moveAutoRun(one, { ...one, run });
        if (active !== run) needsInspect = true;
      }
    }
    return { needsInspect, ended };
  }

  /** Follows a direct T3 Code thread read: attaches unbegun entries and frees places only on final state or thread deletion. */
  followRead(workspace: string, id: string, found: ThreadRead | null): { readonly changed: boolean; readonly ended: boolean } {
    const { store } = this.#parts;
    const deleted = found === null || found.isDeleted === true;
    let changed = false;
    let ended = false;
    for (const one of store.autoRuns()) {
      if (one.workspace !== workspace || one.thread !== id || one.endedAt !== null) continue;
      if (deleted) {
        store.moveAutoRun(one);
        changed = true;
        ended = true;
        continue;
      }
      let run = one.run;
      if (run === null) {
        const afterIndex = one.after === null ? -1 : found.runs.findIndex((r) => r.id === one.after);
        const candidates = afterIndex >= 0 ? found.runs.slice(afterIndex + 1) : found.runs;
        const begun =
          (found.present !== null && found.present.id !== one.after ? found.present : null) ??
          candidates.find((r) => r.id !== one.after && (r.hasBegun || r.isOver)) ??
          null;
        if (begun === null) continue;
        run = begun.id;
      }
      const own = found.run(run);
      if (own !== null && own.isOver) {
        store.moveAutoRun(one);
        changed = true;
        ended = true;
      } else if (run !== one.run) {
        store.moveAutoRun(one, { ...one, run });
        changed = true;
      }
    }
    return { changed, ended };
  }

  /** Frees entries of threads not in a full non-archived snapshot of a workspace. */
  keepOnly(workspace: string, threads: ReadonlySet<string>): boolean {
    let ended = false;
    for (const one of this.#parts.store.autoRuns()) {
      if (one.workspace === workspace && !threads.has(one.thread)) {
        this.#parts.store.moveAutoRun(one);
        ended = true;
      }
    }
    return ended;
  }

  /** Deletes every entry of a removed workspace. */
  remove(workspace: string): boolean {
    const had = this.#parts.store.autoRuns().some((one) => one.workspace === workspace);
    this.#parts.store.removeAutoRuns(workspace);
    return had;
  }

  /** Deletes expired unbegun entries. */
  forget(): void {
    const now = this.#parts.now();
    for (const one of this.#parts.store.autoRuns()) {
      if (one.run === null && now >= one.at + BEGINS_WITHIN) this.#parts.store.moveAutoRun(one);
    }
  }
}
