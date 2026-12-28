import type { CodingAgent } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Milliseconds, Run, RunRead, ThreadRead, ThreadSeen } from "./types.ts";

const MINUTE = 60_000;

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

/** A question of a hook, when it came, and the runs that it can have been for. That is `null` while nobody knows. */
interface Question {
  readonly at: Milliseconds;
  runs: ReadonlySet<string> | null;
}

/**
 * Sees from what hooks ask and what T3 Code reports whether each provider instance asks before its turns. A run counts as
 * one that did not ask only when that is sure: no question of its conversation can have been its own. When T3 Code told
 * of the run says nothing about that.
 */
export class Asking {
  readonly #parts: Parts;
  /** What the hook of each conversation asked, as far as it can be about a run that was not looked at yet. */
  readonly #asked = new Map<string, readonly Question[]>();
  /** When Broam saw each run in progress that was not looked at yet. It has none of a run that can have begun while Broam was away. */
  readonly #saw = new Map<string, Milliseconds>();
  /** The run of each thread that was looked at last, by when T3 Code began it. */
  readonly #judged = new Map<string, Milliseconds>();
  /** How far the clock of each workspace's server is ahead of Broam's at least. The soonest news of a run tells it best. */
  readonly #ahead = new Map<string, Milliseconds>();
  /** When the setup command last ran in each workspace. A run from before says nothing of the hook that is there now. */
  readonly #setUp = new Map<string, Milliseconds>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** A hook asked. `instance` is the one that its thread is set to, or `null` when that is not known yet. */
  asked(workspace: string, session: string, instance: string | null, at: Milliseconds): void {
    this.#asked.set(session, [...(this.#asked.get(session) ?? []), { at, runs: null }]);
    if (instance !== null) this.#parts.store.countTurn(workspace, instance, at, true);
  }

  /** T3 Code says for which run a hook has asked. */
  isFor(workspace: string, session: string, at: Milliseconds, { id, began }: Pick<Run, "id" | "began">): void {
    const question = this.#asked.get(session)?.find((one) => one.at === at);
    if (question !== undefined) question.runs = new Set([id]);
    this.#compare(workspace, began, at);
  }

  /** T3 Code says that a run is in progress. */
  saw({ workspace, id, active, latest }: ThreadSeen): void {
    if (active === null || active !== latest?.id || latest.began <= (this.#judged.get(`${workspace}\n${id}`) ?? 0) || this.#saw.has(active)) return;
    this.#saw.set(active, Date.now());
    this.#compare(workspace, latest.began, Date.now());
  }

  /** A run had begun by a time of Broam's clock. */
  #compare(workspace: string, began: Milliseconds, by: Milliseconds): void {
    this.#ahead.set(workspace, Math.max(began - by, this.#ahead.get(workspace) ?? -Infinity));
  }

  /** Counts each run of a thread once, when it is over or has been going for a minute. */
  async judge({ workspace, id, active, latest, model }: ThreadSeen): Promise<void> {
    const key = `${workspace}\n${id}`;
    const from = this.#judged.get(key) ?? 0;
    const agentOf = (instance: string): CodingAgent | null => this.#parts.server(workspace)?.agentOf(instance) ?? null;
    const saw = latest === null ? undefined : this.#saw.get(latest.id);
    if (saw === undefined || latest!.began <= from || agentOf(model.instance) === null) return;
    if (!latest!.isOver && (active !== latest!.id || Date.now() - saw < MINUTE)) return;
    this.#judged.set(key, latest!.began);
    const readAt = Date.now();
    // One that waited can have hidden the end of the one before it, and the next one can have begun by now.
    const runs = (await this.#parts.read(workspace, id))?.runsAfter(from) ?? [];
    const isLater = (run: RunRead): boolean => run.began > latest!.began;
    const canBeFor = (question: Question, run: RunRead): boolean => question.runs?.has(run.id) ?? true;
    for (const { conversation, instance } of new Map(runs.map((run) => [run.conversation, run])).values()) {
      const agent = agentOf(instance);
      if (conversation === null || agent === null) continue;
      const session = sessionDigest(agent, conversation);
      const asked = this.#asked.get(session) ?? [];
      const own = runs.filter((run) => run.conversation === conversation);
      for (const { at } of asked) this.#parts.store.countTurn(workspace, instance, at, true);
      for (const run of own) if (!isLater(run) && !asked.some((question) => canBeFor(question, run))) this.#countUnasked(workspace, run);
      // What was asked until Broam read this was for a run that T3 Code had by then.
      const left = asked.flatMap((question) => {
        if (question.at > readAt) return [question];
        const later = own.filter((run) => isLater(run) && canBeFor(question, run));
        return later.length === 0 ? [] : [{ at: question.at, runs: new Set(later.map((run) => run.id)) }];
      });
      if (left.length > 0) this.#asked.set(session, left);
      else this.#asked.delete(session);
    }
    for (const run of runs) if (!isLater(run)) this.#saw.delete(run.id);
  }

  #countUnasked(workspace: string, { id, instance, began, isPrompt, isOver, hasWorked, limit }: RunRead): void {
    // One that did nothing ended before its coding agent began the turn.
    if (!this.#saw.has(id) || !isPrompt || (isOver && !hasWorked && limit === null)) return;
    const at = began - this.#ahead.get(workspace)!;
    if (at >= (this.#setUp.get(workspace) ?? 0)) this.#parts.store.countTurn(workspace, instance, at, false);
  }

  /** The setup command has just been run, so what was seen before says nothing any more. */
  forget(workspace: string): void {
    this.#parts.store.forgetTurnsAsked(workspace);
    this.#setUp.set(workspace, Date.now());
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
