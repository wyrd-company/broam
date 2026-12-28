import type { CodingAgent } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Milliseconds, ThreadRead, ThreadSeen } from "./types.ts";

const MINUTE = 60_000;
/** How much sooner than Broam sees a run its hook can have asked. */
const SLACK = 1000;

/** Whether the turns of a provider instance ask Broam. */
export interface InstanceSeen {
  readonly instance: string;
  readonly name: string;
  readonly provider: string;
  readonly state: "waiting" | "holding" | "not-asking";
  readonly unasked: number;
  readonly since: Seconds | null;
}

export interface Parts {
  readonly store: Pick<TurnStore, "countTurn" | "turnsAsked" | "forgetTurnsAsked">;
  readonly server: (workspace: string) => Pick<T3Code, "agentOf" | "instances"> | undefined;
  readonly read: (workspace: string, thread: string) => Promise<ThreadRead | null>;
}

/** Sees from what hooks ask and what T3 Code reports whether each provider instance asks before its turns. All times are by Broam's own clock. */
export class Asking {
  readonly #parts: Parts;
  /** When the hook of each conversation asked, as far as no run is known yet that it asked for. */
  readonly #asked = new Map<string, readonly Milliseconds[]>();
  /** When Broam saw each run begin that was not looked at yet. It has none of a run that began while it was away. */
  readonly #began = new Map<string, Milliseconds>();
  /** The run of each thread that was looked at last, by when T3 Code began it. */
  readonly #judged = new Map<string, Milliseconds>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** A hook asked. `instance` is the one that its thread is set to, or `null` when that is not known yet. */
  asked(workspace: string, session: string, instance: string | null, at: Milliseconds): void {
    this.#asked.set(session, [...(this.#asked.get(session) ?? []), at]);
    if (instance !== null) this.#parts.store.countTurn(workspace, instance, at, true);
  }

  /** T3 Code says that a run is in progress. */
  saw({ workspace, id, active, latest }: ThreadSeen): void {
    if (active !== null && active === latest?.id && latest.began > (this.#judged.get(`${workspace}\n${id}`) ?? 0) && !this.#began.has(active)) this.#began.set(active, Date.now());
  }

  /** Counts each run of a thread once, when it is over or has been going for a minute. */
  async judge({ workspace, id, active, latest, model }: ThreadSeen): Promise<void> {
    const key = `${workspace}\n${id}`;
    const from = this.#judged.get(key) ?? 0;
    const agentOf = (instance: string): CodingAgent | null => this.#parts.server(workspace)?.agentOf(instance) ?? null;
    const began = latest === null ? undefined : this.#began.get(latest.id);
    if (began === undefined || latest!.began <= from || agentOf(model.instance) === null) return;
    if (!latest!.isOver && (active !== latest!.id || Date.now() - began < MINUTE)) return;
    this.#judged.set(key, latest!.began);
    // One that waited can have hidden the end of the one before it.
    const runs = (await this.#parts.read(workspace, id))?.runsAfter(from) ?? [];
    for (const [index, run] of runs.entries()) {
      const at = this.#began.get(run.id);
      const agent = agentOf(run.instance);
      if (at === undefined || agent === null || run.began > latest!.began) continue;
      this.#began.delete(run.id);
      const isAsked = run.conversation !== null && this.#use(sessionDigest(agent, run.conversation), at - SLACK, this.#began.get(runs[index + 1]?.id ?? "") ?? Infinity);
      // One that did nothing, or has no conversation, ended before its coding agent began the turn.
      if (!run.isPrompt || run.conversation === null || (run.isOver && !run.hasWorked && run.limit === null)) continue;
      this.#parts.store.countTurn(workspace, run.instance, at, isAsked);
    }
  }

  /** Whether a conversation's hook asked between two times. What it asked until then says nothing of a later run. */
  #use(session: string, from: Milliseconds, to: Milliseconds): boolean {
    const asked = this.#asked.get(session) ?? [];
    this.#asked.set(session, asked.filter((at) => at >= to));
    return asked.some((at) => at >= from && at < to);
  }

  /** The setup command has just been run, so what was seen before says nothing any more. */
  forget(workspace: string): void {
    this.#parts.store.forgetTurnsAsked(workspace);
  }

  /** Every provider instance of a workspace that Broam can hold, as its server has them now. */
  of(workspace: string): InstanceSeen[] {
    const known = new Map(this.#parts.store.turnsAsked(workspace).map((one) => [one.instance, one]));
    return (this.#parts.server(workspace)?.instances ?? []).map((one) => {
      const { unasked = 0, since = null } = known.get(one.instance) ?? {};
      return { ...one, state: !known.has(one.instance) ? "waiting" : unasked === 0 ? "holding" : "not-asking", unasked, since };
    });
  }
}
