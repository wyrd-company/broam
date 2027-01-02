import { tenth } from "../budgets/tenths.ts";
import type { Standing } from "../decisions/standing.ts";
import type { UsedByPool } from "../interface/v0-2/http-api.generated.ts";
import { kindOf } from "../pools/limits.ts";
import type { KnownThread } from "../store/store.ts";

/** Adds up what each of some things used, on each weekly pool. */
class Uses<Who extends string | null = string> {
  readonly #uses = new Map<Who, Map<string, number>>();
  add(who: Who, pool: string, percent: number): void {
    const own = this.#uses.getOrInsertComputed(who, () => new Map<string, number>());
    own.set(pool, (own.get(pool) ?? 0) + percent);
  }
  of(who: Who): UsedByPool {
    return [...(this.#uses.get(who) ?? [])].map(([pool, percent]) => ({ pool, used: tenth(percent) })).filter(({ used }) => used > 0);
  }
  /** What something used of every pool together, to put the largest first. */
  sumOf(who: Who): number {
    return [...(this.#uses.get(who)?.values() ?? [])].reduce((sum, percent) => sum + percent, 0);
  }
  /** Everything that used something, in the order of the names, and what has none last. */
  names(): Who[] {
    return [...this.#uses.keys()].sort((one, other) => (one === null ? 1 : other === null ? -1 : one < other ? -1 : 1));
  }
}

/** The name of a thing that is in a workspace. */
export const within = (workspace: string, part: string): string => `${workspace}/${part}`;

/** What everything used in the present week of each weekly pool, whichever budget that counts in. */
export interface InUse {
  readonly owners: Uses<string | null>;
  readonly workTypes: Uses<string | null>;
  readonly operators: Uses<string | null>;
  /** By `within` of its workspace and the project. */
  readonly projects: Uses;
  /** Everything in a workspace, also what was used there outside of any thread. */
  readonly workspaces: Uses;
  readonly outsideThreads: Uses;
  readonly threadGroups: Uses;
  /** What came with a client key that no workspace has. */
  readonly clients: Uses;
}

export function inUse(standing: Pick<Standing, "measured" | "workOf">, threads: readonly Pick<KnownThread, "workspace" | "id" | "project" | "group">[]): InUse {
  const threadOf = new Map(threads.map((thread) => [within(thread.workspace, thread.id), thread]));
  const found: InUse = { owners: new Uses<string | null>(), workTypes: new Uses<string | null>(), operators: new Uses<string | null>(), projects: new Uses(), workspaces: new Uses(), outsideThreads: new Uses(), threadGroups: new Uses(), clients: new Uses() };
  for (const { id, limit, state } of standing.measured.pools) {
    if (kindOf(limit) !== "weekly") continue;
    for (const charge of state?.present?.charges ?? []) {
      const { percent, client } = charge;
      const { workspace, thread, purpose } = standing.workOf(charge);
      found.owners.add(purpose.owner, id, percent);
      found.workTypes.add(purpose["work-type"], id, percent);
      if (workspace !== null) found.workspaces.add(workspace, id, percent);
      if (thread !== null) {
        const there = threadOf.get(within(workspace!, thread));
        found.operators.add(purpose.operator, id, percent);
        found.projects.add(within(workspace!, there?.project ?? ""), id, percent);
        if (there?.group != null) found.threadGroups.add(there.group, id, percent);
      } else if (workspace !== null) found.outsideThreads.add(workspace, id, percent);
      else if (client !== null) found.clients.add(client, id, percent);
    }
  }
  return found;
}
