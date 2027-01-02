import type { CodingAgent } from "../interface/v0-2/http-api.generated.ts";
import { providerName } from "../pools/limits.ts";
import type { Seconds } from "../pools/types.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Milliseconds, ThreadRead, ThreadSeen } from "./types.ts";

/** How long a run goes on before it counts although it is not over, and how late T3 Code can tell that it began. */
const MINUTE = 60_000;

/** Whether the turns of a provider instance ask Broam. */
export interface InstanceSeen {
  readonly instance: string;
  readonly name: string;
  readonly provider: string;
  readonly state: "waiting" | "holding" | "not-asking";
  readonly unasked: number;
  /** When the first and the last of these began. */
  readonly since: Seconds | null;
  readonly latest: Seconds | null;
  /** When its hook asked last, or `null` when it has not since the setup command ran. */
  readonly askedAt: Seconds | null;
}

export interface Parts {
  readonly store: Pick<TurnStore, "hookAsked" | "setupRan" | "wentAhead" | "lastAsked" | "asking" | "workspaceDrivers">;
  readonly server: (workspace: string) => { readonly agentOf: T3Code["agentOf"]; readonly instances: readonly Pick<T3Code["instances"][number], "instance" | "name" | "provider">[] } | undefined;
  readonly read: (workspace: string, thread: string) => Promise<ThreadRead | null>;
}

/** The run in progress of a thread, the provider instance that it is set to, and when Broam saw it begin. That is `null` for one that can have begun while Broam was away, and for one that was looked at. For one that T3 Code still prepares it is when Broam saw it first. */
interface Running {
  readonly workspace: string;
  readonly thread: string;
  readonly run: string;
  readonly instance: string;
  readonly hasBegun: boolean;
  readonly saw: Milliseconds | null;
}

/**
 * Sees whether the hooks of each provider instance ask. A question always counts, whatever it is for. A run counts as one
 * that did not ask when its instance was silent around it, because a hook that is gone asks for none of its threads.
 */
export class Asking {
  readonly #parts: Parts;
  readonly #running = new Map<string, Running>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** A hook asked. `instance` is the one that its thread is set to. While that is not known, it can be any of its coding agent's. */
  asked(workspace: string, agent: CodingAgent, instance: string | null, at: Milliseconds): void {
    const server = this.#parts.server(workspace);
    const all = instance === null ? (server?.instances ?? []).map((one) => one.instance).filter((one) => server!.agentOf(one) === agent) : [instance];
    for (const one of all) this.#parts.store.hookAsked(workspace, one, at);
  }

  /** The setup command has just been run, so what was seen before says nothing any more. */
  setUp(workspace: string): void {
    this.#parts.store.setupRan(workspace, Date.now());
  }

  /** T3 Code says what a thread does now. `isWhole` is for the list that comes when Broam begins to follow a server. */
  async heard({ workspace, id: thread, active, latest, isGone, model: { instance } }: ThreadSeen, isWhole: boolean): Promise<void> {
    const key = `${workspace}\n${thread}`;
    const run = isGone ? null : active;
    const hasBegun = latest?.id !== run || latest.hasBegun;
    const before = this.#running.get(key);
    if (before?.run === run && (before.hasBegun || !hasBegun)) return;
    if (run === null) this.#running.delete(key);
    else this.#running.set(key, { workspace, thread, run, instance, hasBegun, saw: isWhole ? null : Date.now() });
    if (before !== undefined && before.run !== run) await this.#look(before);
  }

  /** Looks at the runs that have been going for a minute. T3 Code says nothing then. */
  async tick(): Promise<void> {
    const long = [...this.#running].filter(([, { hasBegun, saw }]) => hasBegun && saw !== null && Date.now() - saw >= MINUTE);
    for (const [key, running] of long) this.#running.set(key, { ...running, saw: null });
    await Promise.all(long.map(([, running]) => this.#look(running)));
  }

  /** Counts a run when its instance was silent from a minute before Broam saw it begin until now. Only then is its thread read. */
  async #look({ workspace, thread, run, instance, saw }: Running): Promise<void> {
    if (saw === null) return;
    const isSilent = (one: string): boolean => this.#parts.store.lastAsked(workspace, one) < saw - MINUTE;
    if (this.#parts.server(workspace)?.agentOf(instance) == null || !isSilent(instance)) return;
    const found = (await this.#parts.read(workspace, thread))?.run(run) ?? null;
    // Only a message that is not a command always runs the hook.
    if (found === null || !found.isPrompt) return;
    // One that did nothing ended before its coding agent began the turn, and one that is not over can still ask until a minute has passed.
    const isDue = found.isOver ? found.hasWorked || found.limit !== null : found.hasBegun && Date.now() - saw >= MINUTE;
    if (isDue && isSilent(found.instance)) this.#parts.store.wentAhead(workspace, found.instance, Math.floor(saw / 1000));
  }

  /** Every provider instance of a workspace that Broam can hold, as its server has them now. Until that has said so, such as after a start, those of which something is kept, by the name of their provider. */
  of(workspace: string): InstanceSeen[] {
    const known = new Map(this.#parts.store.asking(workspace).map((one) => [one.instance, one]));
    const there = this.#parts.server(workspace)?.instances ?? [];
    const kept = (): typeof there => Object.entries(this.#parts.store.workspaceDrivers(workspace)).filter(([instance]) => known.has(instance)).map(([instance, provider]) => ({ instance, provider, name: providerName(provider) }));
    return (there.length > 0 ? there : kept()).map((one) => {
      const { unasked = 0, since = null, latest = null, at = 0 } = known.get(one.instance) ?? {};
      return { ...one, state: !known.has(one.instance) ? "waiting" : unasked === 0 ? "holding" : "not-asking", unasked, since, latest, askedAt: at === 0 ? null : Math.floor(at / 1000) };
    });
  }

  /** The runs in progress that Broam currently keeps for a workspace. */
  runningOf(workspace: string): string[] {
    return [...this.#running.values()].filter((one) => one.workspace === workspace).map(({ run }) => run);
  }
}
