import { liveClaims } from "../decisions/claims.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Seconds } from "../pools/types.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Claim, ThreadSeen } from "./types.ts";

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

  /** Follows from what T3 Code shows of a thread which run a claim is for, and when that has ended. */
  follow({ workspace, id, active, latest, isGone }: Pick<ThreadSeen, "workspace" | "id" | "active" | "latest" | "isGone">): void {
    const { store, now } = this.#parts;
    const present = active ?? latest?.id ?? null;
    for (const claim of store.claims()) {
      if (claim.workspace !== workspace || claim.thread !== id || claim.endedAt !== null) continue;
      const run = claim.run ?? (present === claim.after ? null : present);
      if (run === null && !isGone) continue;
      const isOver = isGone || (active !== run && (active !== null || (latest !== null && (latest.id !== run || latest.isOver))));
      // A server's clock can be ahead. When it says nothing of the end, another run has begun since.
      const endedAt = isOver ? Math.min(now(), latest?.id === run ? Math.ceil((latest.endedAt ?? Infinity) / 1000) : Infinity) : null;
      if (run !== claim.run || endedAt !== null) store.moveClaim(claim, run === null ? undefined : { ...claim, run, endedAt });
    }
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
