import { liveClaims } from "../decisions/claims.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Seconds } from "../pools/types.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Claim, ThreadRead, ThreadSeen } from "./types.ts";

interface Parts {
  readonly store: Pick<TurnStore, "claims" | "moveClaim" | "removeClaims">;
  /** The end of the last interval that is measured. */
  readonly through: () => Seconds;
  readonly now: () => Seconds;
}

/**
 * What runs that go on a loan have set aside, so that none is given room that another one has claimed. A claim is made
 * in the step that lets its run begin, before anything else can be decided.
 */
export class Claims {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Those that count now. */
  live(): Claim[] {
    return liveClaims(this.#parts.store.claims(), this.#parts.through(), this.#parts.now());
  }

  /** Sets aside what a run is expected to use, when it goes on a loan. `run` is `null` for one that T3 Code has not shown yet, which comes after the thread's latest one. */
  make({ workspace, thread, run, after }: Pick<Claim, "workspace" | "thread" | "run" | "after">, { budget, loans }: Pick<Decision, "budget" | "loans">, at: Seconds = this.#parts.now()): void {
    // It takes the place of one that was made for the same turn before T3 Code showed it.
    this.drop({ workspace, thread });
    if (budget !== null && Object.keys(loans).length > 0) this.#parts.store.moveClaim({ workspace, thread, run }, { workspace, thread, run, after, at, endedAt: null, budget, parts: loans });
  }

  /** Gives back what was set aside for a run that does not begin after all. */
  drop({ workspace, thread }: Pick<Claim, "workspace" | "thread">): void {
    this.#parts.store.moveClaim({ workspace, thread, run: null });
  }

  /**
   * Follows from what T3 Code's shell list shows of a thread which run a claim is for, and ends a claim only on direct
   * end evidence for that run (final state matching the claim's run ID, or thread deletion). Returns `true` when an
   * open claim is no longer active in the shell update so the caller should inspect the thread's detail for its run.
   */
  follow({ workspace, id, active, latest, isGone, isDeleted }: Pick<ThreadSeen, "workspace" | "id" | "active" | "latest" | "isGone" | "isDeleted">): boolean {
    const { store, now } = this.#parts;
    const deleted = isDeleted === true || (isGone && isDeleted !== false);
    const present = active ?? (latest !== null && (latest.hasBegun || latest.isOver) ? latest.id : null);
    let needsInspect = false;
    for (const claim of store.claims()) {
      if (claim.workspace !== workspace || claim.thread !== id || claim.endedAt !== null) continue;
      const run = claim.run ?? (present === claim.after ? null : present);
      if (run === null) {
        if (deleted) store.moveClaim(claim);
        else if (isGone) needsInspect = true;
        continue;
      }
      const latestIsOwn = latest?.id === run;
      const isOver = deleted || (latestIsOwn && latest.isOver);
      if (isOver) {
        // A server's clock can be ahead.
        const endedAt = Math.min(now(), latestIsOwn && latest.endedAt !== null ? Math.ceil(latest.endedAt / 1000) : Infinity);
        store.moveClaim(claim, { ...claim, run, endedAt });
      } else {
        if (run !== claim.run) store.moveClaim(claim, { ...claim, run });
        if (active !== run) needsInspect = true;
      }
    }
    return needsInspect;
  }

  /**
   * Follows a direct T3 Code thread detail read (`ThreadRead`, or `null` when deleted): attaches unbegun claims to a
   * run that began after `claim.after` and ends a claim only when T3 Code gives that exact run ID a final state or
   * confirms the thread was deleted. Returns `true` when any claim changed.
   */
  followRead(workspace: string, id: string, found: ThreadRead | null): boolean {
    const { store, now } = this.#parts;
    const deleted = found === null || found.isDeleted === true;
    let changed = false;
    for (const claim of store.claims()) {
      if (claim.workspace !== workspace || claim.thread !== id || claim.endedAt !== null) continue;
      if (deleted) {
        store.moveClaim(claim, claim.run === null ? undefined : { ...claim, endedAt: now() });
        changed = true;
        continue;
      }
      let run = claim.run;
      if (run === null) {
        const afterIndex = claim.after === null ? -1 : found.runs.findIndex((one) => one.id === claim.after);
        const candidates = afterIndex >= 0 ? found.runs.slice(afterIndex + 1) : found.runs;
        const begun =
          (found.present !== null && found.present.id !== claim.after ? found.present : null) ??
          candidates.find((one) => one.id !== claim.after && (one.hasBegun || one.isOver)) ??
          null;
        if (begun === null) continue;
        run = begun.id;
      }
      const own = found.run(run);
      if (own !== null && own.isOver) {
        const endedAt = Math.min(now(), own.endedAt !== null ? Math.ceil(own.endedAt / 1000) : Infinity);
        store.moveClaim(claim, { ...claim, run, endedAt });
        changed = true;
      } else if (run !== claim.run) {
        store.moveClaim(claim, { ...claim, run });
        changed = true;
      }
    }
    return changed;
  }

  /** Ends those of a workspace whose thread is not among the ones that its server has. */
  keepOnly(workspace: string, threads: ReadonlySet<string>): void {
    for (const claim of this.#parts.store.claims()) if (claim.workspace === workspace && !threads.has(claim.thread)) this.follow({ workspace, id: claim.thread, active: null, latest: null, isGone: true });
  }

  /** Deletes every claim of a workspace that was removed, whether its run has begun or not. */
  remove(workspace: string): void {
    this.#parts.store.removeClaims(workspace);
  }

  forget(): void {
    const live = new Set(this.live().map((claim) => JSON.stringify(claim)));
    for (const claim of this.#parts.store.claims()) if (!live.has(JSON.stringify(claim))) this.#parts.store.moveClaim(claim);
  }
}
