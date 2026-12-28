import type { Budget, BudgetOnPool, Overview, Percent, Pool as PoolView, Time, UsedByPool, Window, Workspace as WorkspaceView } from "../interface/http-api.generated.ts";
import { elapsed, forecastOf, reaches, type BudgetOf, type Forecast } from "../pools/forecast.ts";
import { drawsOn, isShortOf, kindOf, nameOf, providerName, windowNameOf, type Corrections } from "../pools/limits.ts";
import type { MeasuredPeriod, PoolState } from "../pools/measure.ts";
import type { Pool, WhoseOf } from "../pools/pools.ts";
import { WEEK, type Interval, type Seconds } from "../pools/types.ts";
import type { HeldReset, Project, Thread, Workspace } from "../store/store.ts";

export interface Known {
  readonly now: Seconds;
  readonly pools: readonly Pool[];
  readonly corrections: Corrections;
  readonly intervals: readonly Interval[];
  readonly whoseOf: WhoseOf;
  readonly workspaces: readonly (Workspace & { readonly unreachableSince: Seconds | null })[];
  readonly projects: readonly Project[];
  readonly threads: readonly Pick<Thread, "workspace" | "id" | "project">[];
  readonly threadGroups: readonly { readonly id: string; readonly name: string }[];
  readonly heldResets: readonly HeldReset[];
  readonly xolotlSilentSince: Seconds | null;
  /** The address that the call came to. */
  readonly address: string;
}

/** Until a person divides the week, all of it is one budget's, and nothing is kept back. */
const UNASSIGNED = "unassigned";
const budgetOf: BudgetOf = () => UNASSIGNED;
const SHARE = 100;
const RESERVE = 0;

const time = (at: Seconds): Time => new Date(at * 1000).toISOString().replace(".000Z", "Z");
const timeOrNull = (at: Seconds | null): Time | null => (at === null ? null : time(at));
const tenth = (percent: number): Percent => Math.round(percent * 10) / 10;

/** Rounds the parts of a whole to a tenth so that they add up to the whole, rounded. */
export function roundedParts(whole: number, parts: readonly number[]): Percent[] {
  const exact = parts.map((part) => part * 10);
  const rounded = exact.map((part) => Math.floor(part + 1e-9));
  let missing = Math.round(whole * 10) - rounded.reduce((sum, part) => sum + part, 0);
  const byRest = exact.map((part, index) => ({ index, rest: part - rounded[index]! })).toSorted((one, other) => other.rest - one.rest);
  for (const { index } of byRest) if (missing-- > 0) rounded[index]!++;
  return rounded.map((part) => part / 10);
}

/** Adds up what each of some things used, on each weekly pool. */
class Uses {
  readonly #uses = new Map<string, Map<string, number>>();
  add(who: string, pool: string, percent: number): void {
    const own = this.#uses.getOrInsertComputed(who, () => new Map<string, number>());
    own.set(pool, (own.get(pool) ?? 0) + percent);
  }
  of(who: string): UsedByPool {
    return [...(this.#uses.get(who) ?? [])].map(([pool, percent]) => ({ pool, used: tenth(percent) })).filter(({ used }) => used > 0);
  }
  /** Everything that used something, in the order of the names. */
  names(): string[] {
    return [...this.#uses.keys()].sort();
  }
}

/** Everything on the budget page, as far as this version of Broam has it. */
export function overview(known: Known): Overview {
  const { now, pools, whoseOf, workspaces, projects, threads } = known;
  const limits = pools.map(({ limit }) => limit);
  const weekly = pools.filter(({ limit }) => kindOf(limit) === "weekly");
  const short = pools.filter(({ limit }) => kindOf(limit) === "short");
  const models = modelsInUse(known);

  const projectOf = new Map(threads.map(({ workspace, id, project }) => [key(workspace, id), project]));
  const byProject = new Uses();
  const outsideThreads = new Uses();
  const unjoined = new Uses();
  const operators = new Uses();
  for (const { id, state } of weekly) {
    for (const charge of state?.present?.charges ?? []) {
      const { workspace, thread } = whoseOf(charge);
      if (thread !== null) {
        operators.add("", id, charge.percent);
        byProject.add(key(workspace!, projectOf.get(key(workspace!, thread)) ?? ""), id, charge.percent);
      } else if (workspace !== null) outsideThreads.add(workspace, id, charge.percent);
      else if (charge.client !== null) unjoined.add(charge.client, id, charge.percent);
    }
  }

  const views = weekly.map((pool) => {
    const forecast = pool.state === null ? null : forecastOf(pool.state, budgetOf);
    return poolView(pool, forecast, now, short.filter(({ limit }) => isShortOf(limit, pool.limit)), models.some(({ provider, model }) => provider === pool.limit.provider && drawsOn(pool.limit, model, limits, known.corrections)));
  });
  const others = pools.filter((pool) => kindOf(pool.limit) === "other" || (short.includes(pool) && !weekly.some(({ limit }) => isShortOf(pool.limit, limit))));

  return {
    at: time(now),
    "limits-set": false,
    "xolotl-silent-since": timeOrNull(known.xolotlSilentSince),
    "join-command": `npx @wyrd-company/broam-hook setup ${known.address}`,
    division: {
      pools: views.map(({ pool }) => pool),
      "other-windows": others.map((pool) => ({ ...windowView(pool), name: `${providerName(pool.limit.provider)} ${windowNameOf(pool.limit)}` })),
      budgets: [unassigned(views.map(({ budget }) => budget))],
      reserve: { share: RESERVE, least: 0, most: 100, pools: weekly.map(({ id, state }) => ({ pool: id, share: RESERVE, differs: false, least: 0, most: 100, left: state === null || state.used === null ? null : RESERVE })) },
      caps: [],
    },
    planned: [],
    "work-types": [],
    workspaces: workspaces.map((workspace): WorkspaceView => ({
      id: workspace.id,
      name: workspace.name,
      address: workspace.address,
      "client-ids": workspace.clients,
      held: workspace.held,
      "unreachable-since": timeOrNull(workspace.unreachableSince),
      "covered-by": null,
      "coding-agents": [],
      projects: projects.filter((project) => project.workspace === workspace.id).map(({ id, name }) => ({ id, name, "covered-by": null, used: byProject.of(key(workspace.id, id)) })),
      "without-thread": outsideThreads.of(workspace.id),
    })),
    "thread-groups": known.threadGroups.map(({ id, name }) => ({ id, name, "covered-by": null })),
    unjoined: unjoined.names().map((client) => ({ "client-id": client, used: unjoined.of(client) })),
    "held-threads": [],
    ready: [],
    workflows: [],
    resets: known.heldResets.map(({ provider, expiresAt, count }) => ({ provider: { id: provider, name: providerName(provider) }, count, "expires-at": timeOrNull(expiresAt), "claim-by": null, because: null, pool: null })),
    overrides: [],
    operators: operators.names().map((operator) => ({ operator: null, used: operators.of(operator) })),
    models: models.filter((one) => !one["draws-on-a-pool"] || !one["has-a-price"]).map(({ provider: _, ...one }) => one),
  };
}

const key = (workspace: string, part: string): string => `${workspace}/${part}`;

function windowView({ id, limit, state, latest }: Pool): Window {
  return { id, name: windowNameOf(limit), used: state === null ? (latest?.used ?? null) : state.used === null ? null : tenth(state.used), "resets-at": timeOrNull(state === null ? (latest?.resetsAt ?? null) : (state.present?.resetsAt ?? null)) };
}

/** What Broam says of a weekly pool, and of the one budget on it. */
function poolView({ id, limit, state }: Pool, forecast: Forecast | null, now: Seconds, short: readonly Pool[], hasModels: boolean): { readonly pool: PoolView; readonly budget: BudgetOnPool } {
  const present = state?.present ?? null;
  const used = state?.used ?? null;
  const charged = present?.charges.reduce((sum, { percent }) => sum + percent, 0) ?? 0;
  const { outside, before, notDivided } = partsOf(state, present, used);
  const [own = 0, ...others] = roundedParts(used ?? 0, [charged, outside ?? 0, before, notDivided]);
  const passed = present === null ? null : elapsed(present, now);
  const course = forecast?.budgets.get(UNASSIGNED) ?? null;
  const isPast = course !== null && course.forecast > SHARE + 1;
  const all = (percent: number | null): Percent | null => (percent === null ? null : tenth(percent));

  const pool: PoolView = {
    id,
    provider: limit.provider,
    name: nameOf(limit),
    window: limit.window,
    used: all(used),
    estimated: state?.estimated ?? false,
    "read-at": timeOrNull(state?.readAt ?? null),
    "began-at": timeOrNull(present?.start ?? null),
    "resets-at": timeOrNull(present?.resetsAt ?? null),
    "even-pace": all(passed === null ? null : (100 - RESERVE) * passed),
    forecast: all(forecast?.pool.forecast ?? null),
    "above-reserve": all(forecast === null ? null : 100 - RESERVE - forecast.pool.forecast),
    "reaches-reserve-at": timeOrNull(forecast === null ? null : reaches(forecast.pool, 100 - RESERVE, forecast)),
    outside: outside === null ? null : others[0]!,
    "before-measuring": others[1]!,
    "not-divided": others[2]!,
    short: short.map(windowView),
    promotion: null,
    "is-new": false,
    "has-models": hasModels,
  };
  const budget: BudgetOnPool = {
    pool: id,
    share: SHARE,
    differs: false,
    least: null,
    most: null,
    used: own,
    forecast: all(course?.forecast ?? null),
    own: {
      share: SHARE,
      used: own,
      line: all(passed === null ? null : SHARE * passed),
      forecast: all(course?.forecast ?? null),
      leaves: course === null ? null : tenth(Math.max(0, SHARE - course.forecast)),
      state: "open",
      reasons: [],
      reopens: null,
      "runs-out-at": timeOrNull(course !== null && isPast ? reaches(course, SHARE, forecast!) : null),
      loan: null,
      lent: 0,
      "back-from-reserve": 0,
    },
  };
  return { pool, budget };
}

/** What a pool's use is made of beside the charges. The use of a week that has not begun is nobody's. */
function partsOf(state: PoolState | null, present: MeasuredPeriod | null, used: number | null): { readonly outside: number | null; readonly before: number; readonly notDivided: number } {
  if (used === null) return { outside: null, before: 0, notDivided: 0 };
  if (state === null || present === null) return { outside: 0, before: 0, notDivided: used };
  return { outside: present.outside, before: present.before, notDivided: state.notDivided };
}

const unassigned = (pools: readonly BudgetOnPool[]): Budget => ({ id: UNASSIGNED, name: "Unassigned", product: null, share: SHARE, least: null, most: null, "share-beside-epics": SHARE, lends: true, covers: [], estimate: null, pools });

/** The models of the last seven days, each with whether a limit covers it and whether it has a price. */
function modelsInUse({ now, intervals, pools, corrections }: Known): { readonly provider: string; readonly model: string; readonly requests: number; readonly "draws-on-a-pool": boolean; readonly "has-a-price": boolean }[] {
  const uses = new Map<string, { provider: string; model: string; requests: number; hasPrice: boolean }>();
  for (const { start, usage } of intervals) {
    if (start < now - WEEK) continue;
    for (const { provider, model, requests, unpricedTokens } of usage) {
      if (model === null) continue;
      const use = uses.getOrInsertComputed(key(provider, model), () => ({ provider, model, requests: 0, hasPrice: true }));
      use.requests += requests;
      if (unpricedTokens > 0) use.hasPrice = false;
    }
  }
  const limits = pools.map(({ limit }) => limit);
  return [...uses.values()]
    .toSorted((one, other) => other.requests - one.requests)
    .map(({ provider, model, requests, hasPrice }) => ({ provider, model, requests, "draws-on-a-pool": limits.some((limit) => limit.provider === provider && drawsOn(limit, model, limits, corrections)), "has-a-price": hasPrice }));
}
