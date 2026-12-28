import type { CodingAgent } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Milliseconds, ThreadRead, ThreadSeen } from "./types.ts";

const MINUTE = 60_000;
/** How many questions of a conversation are remembered: more than it has turns between two looks at its thread. */
const REMEMBERED = 20;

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

/** Sees from what hooks ask and what T3 Code reports whether each provider instance asks before its turns. */
export class Asking {
  readonly #parts: Parts;
  /** When the hook of each conversation asked lately, by the clock of its machine, which is T3 Code's as well. */
  readonly #asked = new Map<string, readonly Milliseconds[]>();
  /** Since when each server is followed. A run from before can have begun while Broam was away. */
  readonly #since = new Map<string, Milliseconds>();
  /** When the run of each thread began that was looked at last. */
  readonly #judged = new Map<string, Milliseconds>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** A hook asked. `instance` is the one that its thread is set to, or `null` when that is not known yet. */
  asked(workspace: string, session: string, instance: string | null, at: Milliseconds): void {
    this.#asked.set(session, [...(this.#asked.get(session) ?? []), at].slice(-REMEMBERED));
    if (instance !== null) this.#parts.store.countTurn(workspace, instance, at, true);
  }

  follow(workspace: string): void {
    if (!this.#since.has(workspace)) this.#since.set(workspace, Date.now());
  }

  /** Counts each run of a thread once, when it is over or has been going for a minute. */
  async judge({ workspace, id, active, latest, model }: ThreadSeen): Promise<void> {
    const key = `${workspace}\n${id}`;
    const since = this.#since.get(workspace) ?? Infinity;
    const from = Math.max(since, this.#judged.get(key) ?? 0);
    const agentOf = (instance: string): CodingAgent | null => this.#parts.server(workspace)?.agentOf(instance) ?? null;
    if (latest?.startedAt == null || latest.startedAt <= from || agentOf(model.instance) === null) return;
    if (!latest.isOver && (active !== latest.id || Date.now() - latest.startedAt < MINUTE)) return;
    this.#judged.set(key, latest.startedAt);
    // One that waited can have hidden the end of the one before it.
    for (const run of (await this.#parts.read(workspace, id))?.runsAfter(from) ?? []) {
      const agent = agentOf(run.instance);
      const isBegun = run.askedAt >= since && run.startedAt !== null && run.startedAt <= latest.startedAt;
      // One that did nothing, or has no conversation, ended before its coding agent began the turn.
      if (agent === null || !isBegun || !run.isPrompt || run.conversation === null || (run.isOver && !run.hasWorked && run.limit === null)) continue;
      const isAsked = this.#asked.get(sessionDigest(agent, run.conversation))?.some((at) => at >= run.startedAt! && at <= (run.endedAt ?? Infinity)) ?? false;
      this.#parts.store.countTurn(workspace, run.instance, run.startedAt!, isAsked);
    }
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
