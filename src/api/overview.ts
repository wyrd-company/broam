import type { EventsStopped } from "../allowances/ready.ts";
import { budgetFor } from "../budgets/division.ts";
import { tenth } from "../budgets/tenths.ts";
import { typeName } from "../decisions/decisions.ts";
import type { FinishedEpic, HeldThread as HeldView, KnownProvider, Label, Need, Override, Overview, ReadyItem, Source, UsedByPool, Workspace as WorkspaceView, WorkType } from "../interface/http-api.generated.ts";
import { sourceKey } from "../labels/labels.ts";
import type { dueResets } from "../pools/held-resets.ts";
import { drawsOn, kindOf, nameOf, providerName } from "../pools/limits.ts";
import type { Seconds } from "../pools/types.ts";
import type { ProviderInstanceInfo } from "../sources/t3code.ts";
import type { HeldReset, Project, StoredWorkflow, Thread, Workspace } from "../store/store.ts";
import type { InstanceSeen } from "../turns/asking.ts";
import type { HeldThread } from "../turns/turns.ts";
import { divisionView, type Drawn } from "./division.ts";
import { estimateViews, plannedEpics } from "./estimates.ts";
import { time, timeOrNull, unreadView } from "./words.ts";

export interface Known extends Drawn {
  readonly workspaces: readonly (Workspace & { readonly unreachableSince: Seconds | null; readonly instances: readonly InstanceSeen[]; readonly drivers: Readonly<Record<string, KnownProvider>>; readonly catalog?: readonly ProviderInstanceInfo[] })[];
  readonly projects: readonly Project[];
  readonly threads: readonly Pick<Thread, "workspace" | "id" | "project">[];
  readonly threadGroups: readonly { readonly id: string; readonly name: string }[];
  /** Every work type that a thread was ever said to have. */
  readonly workTypes: readonly string[];
  /** The resets that providers hold, the first to expire first, each with when to claim it. */
  readonly heldResets: ReturnType<typeof dueResets<HeldReset>>;
  /** The threads that are held, in the order in which they go on, each with what it is for and any stated need. */
  readonly held: readonly (HeldThread & { readonly label: Label; readonly need?: Need | null })[];
  /** The overrides of the present periods, newest first. */
  readonly overrides: readonly Override[];
  /** Workflows that have named themselves in a start, to offer as ready work. */
  readonly workflows?: readonly StoredWorkflow[];
  /** The ready work in its order. */
  readonly ready?: readonly ReadyItem[];
  readonly readyRevision: number;
  /** The ends of epics that a person can still undo. */
  readonly finished?: readonly FinishedEpic[];
  readonly xolotlSilentSince: Seconds | null;
  readonly eventsStopped: EventsStopped | null;
  /** The address that the call came to. */
  readonly address: string;
  /** The opaque key for the signed-in person. */
  readonly caller: string;
}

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
  /** Everything that used something, in the order of the names, and what has none last. */
  names(): Who[] {
    return [...this.#uses.keys()].sort((one, other) => (one === null ? 1 : other === null ? -1 : one < other ? -1 : 1));
  }
}

/** Everything on the budget page, as far as this version of Broam has it. */
export function overview(known: Known): Overview {
  const { now, standing, covers, workspaces, projects, threads } = known;
  const { measured } = standing;
  const models = modelsInUse(known);
  const estimates = estimateViews(known);

  const projectOf = new Map(threads.map(({ workspace, id, project }) => [key(workspace, id), project]));
  const byProject = new Uses();
  const outsideThreads = new Uses();
  const unjoined = new Uses();
  const operators = new Uses<string | null>();
  for (const { id, limit, state } of measured.pools) {
    if (kindOf(limit) !== "weekly") continue;
    for (const charge of state?.present?.charges ?? []) {
      const { workspace, thread, purpose } = standing.workOf(charge);
      if (thread !== null) {
        operators.add(purpose.operator, id, charge.percent);
        byProject.add(key(workspace!, projectOf.get(key(workspace!, thread)) ?? ""), id, charge.percent);
      } else if (workspace !== null) outsideThreads.add(workspace, id, charge.percent);
      else if (charge.client !== null) unjoined.add(charge.client, id, charge.percent);
    }
  }
  const usedAs = (type: string): UsedByPool => [...standing.pools.values()].map(({ id, types }) => ({ pool: id, used: tenth(types.get(type)?.used ?? 0) })).filter(({ used }) => used > 0);
  const coveredBy = (source: Source): string | null => covers.get(sourceKey(source)) ?? null;

  return {
    at: time(now),
    caller: known.caller,
    "limits-set": standing.isLimited,
    "xolotl-silent-since": timeOrNull(known.xolotlSilentSince),
    "events-stopped": known.eventsStopped === null ? null : { since: timeOrNull(known.eventsStopped.since) },
    "join-command": `npx @wyrd-company/broam-hook setup ${known.address}`,
    division: divisionView(known, estimates),
    planned: plannedEpics(known, estimates),
    finished: known.finished ?? [],
    "work-types": typesOf(known).map((type) => ({ "work-type": type, used: usedAs(type) })),
    workspaces: workspaces.map((workspace): WorkspaceView => ({
      id: workspace.id,
      name: workspace.name,
      address: workspace.address,
      "client-ids": workspace.clients,
      held: workspace.held,
      "unreachable-since": timeOrNull(workspace.unreachableSince),
      "covered-by": coveredBy({ kind: "workspace", workspace: workspace.id }),
      "coding-agents": workspace.instances.map(({ instance, name, provider, state, unasked, since }) => ({ "provider-instance": instance, name, provider, state, "turns-without-asking": unasked, since: timeOrNull(since) })),
      projects: projects.filter((project) => project.workspace === workspace.id).map(({ id, name }) => ({ id, name, "covered-by": coveredBy({ kind: "project", workspace: workspace.id, project: id }), used: byProject.of(key(workspace.id, id)) })),
      "without-thread": outsideThreads.of(workspace.id),
    })),
    "thread-groups": known.threadGroups.map(({ id, name }) => ({ id, name, "covered-by": coveredBy({ kind: "thread-group", "thread-group": id }) })),
    unjoined: unjoined.names().map((client) => ({ "client-id": client, used: unjoined.of(client) })),
    "held-threads": known.held.flatMap((one) => heldView(known, one)),
    ready: known.ready ?? [],
    "ready-revision": known.readyRevision,
    workflows: (known.workflows ?? []).flatMap(({ workspace: id, workflow, owner }) => {
      const found = workspaces.find((one) => one.id === id);
      return found === undefined ? [] : [{ workspace: { id: found.id, name: found.name }, workflow, owner }];
    }),
    resets: known.heldResets.map(({ provider, expiresAt, count, name, pools, due }) => ({ provider: { id: provider, name: providerName(provider) }, name, refills: pools, count, "expires-at": timeOrNull(expiresAt), "claim-by": timeOrNull(due?.claimBy ?? null), because: due?.because ?? null, pool: due?.because === "runs-out" ? due.pool : null })),
    overrides: known.overrides,
    "unread-providers": unreadView(measured.unread),
    "accounts-left-out": measured.accountsLeftOut.map(({ provider, accounts }) => ({ provider: { id: provider, name: providerName(provider) }, accounts })),
    operators: operators.names().map((operator) => ({ operator, used: operators.of(operator) })),
    models: models.filter((one) => !one["draws-on-a-pool"] || !one["has-a-price"]).map(({ provider: _, ...one }) => one),
  };
}

/** The usual work types that Broam always lists alongside any it has seen or that have a cap. */
export const USUAL_WORK_TYPES: readonly WorkType[] = ["building", "review", "orchestration", "dependency-updates"];

/** The usual work types together with every work type that Broam has seen or that has a cap, in the order in which a page names them. */
export const typesOf = ({ workTypes, standing }: Pick<Known, "workTypes" | "standing">): WorkType[] =>
  [...new Set([...USUAL_WORK_TYPES, ...workTypes, ...standing.division.caps.keys()])].sort((one, other) => typeName(one).localeCompare(typeName(other), "en"));

/** A held thread as the page lists it. Its pool, provider and state come from the record of its hold; one that nothing blocks is about to go on unless Broam left it to a person. */
function heldView({ standing }: Pick<Known, "standing">, { seen, hold, after: { pool: poolId, reasons, reopens, since }, label, need = null }: Known["held"][number]): HeldView[] {
  const found = standing.pools.get(poolId);
  const provider = (found?.limit.provider ?? poolId.slice(0, poolId.indexOf("/"))) as KnownProvider;
  const pool = { id: poolId, provider, name: found === undefined ? providerName(provider) : nameOf(found.limit) };
  const range = need?.state === "given" ? { low: need.low, high: need.high } : null;
  const base = { thread: { workspace: seen.workspace, thread: seen.id }, title: seen.title, budget: budgetFor(standing.division, label.owner.value), "work-type": label["work-type"].value, pool, since: time(since), need: range };
  if (hold.kind === "after-run" && hold.isLeft) return [{ ...base, state: "needs-person", reasons: [], reopens: null }];
  if (reasons.length === 0) return [];
  return [{ ...base, state: "waiting", reasons, reopens }];
}

const key = (workspace: string, part: string): string => `${workspace}/${part}`;

/** The models of the last seven days, each with whether a limit covers it, or `null` while nobody knows, and whether it has a price. */
function modelsInUse({ standing: { measured: { models, pools, unread } }, corrections }: Known): { readonly provider: string; readonly model: string; readonly requests: number; readonly "draws-on-a-pool": boolean | null; readonly "has-a-price": boolean }[] {
  const limits = pools.map(({ limit }) => limit);
  return models.map(({ provider, model, requests, hasPrice }) => ({ provider, model, requests, "draws-on-a-pool": unread.some((one) => one.provider === provider) ? null : limits.some((limit) => limit.provider === provider && drawsOn(limit, model, limits, corrections)), "has-a-price": hasPrice }));
}
