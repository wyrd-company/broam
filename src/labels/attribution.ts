import { groupsOf, living, projectKey } from "../budgets/catalog.ts";
import type { Attribution, AttributionStep, BudgetRef, Places, ThreadId, Warning, WorkspaceId, WorkType } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { StoredBudget, ThreadFacts } from "../store/books.ts";
import type { Place, PrunedFor, PrunedUse, Store } from "../store/store.ts";
import { STEPS, unknownType, workTypeNames } from "../work-types/work-types.ts";
import { typeName } from "./labels.ts";

// Which one budget pays for what a thread uses. docs/technical-designs/unified-budgets-and-attribution.yml has the order.

export type FactsOf = (workspace: WorkspaceId, thread: ThreadId) => ThreadFacts;
export const NO_FACTS: ThreadFacts = { pin: null, declared: null, parent: null, group: null, repo: null, project: null, workType: null, operator: null, isScheduled: false };

/** What a start says of the thread that it is for, before there is one or before that says it itself. */
export interface StartFacts {
  /** The budget that it names, by its ID or its path of 0.2, or `null` when it names none. */
  readonly owner: string | null;
  /** The thread that it goes on in, when that is not a new one. */
  readonly thread: ThreadId | null;
  /** The thread that starts it, where T3 Code will record that one as its parent. */
  readonly parent: ThreadId | null;
  readonly project: string | null;
  readonly workType: WorkType | null;
}

/** What something counts for. */
export interface Counted {
  readonly budget: StoredBudget;
  /** The sub-slice of that budget that it is in. */
  readonly slice: StoredBudget | null;
  readonly by: AttributionStep;
}
/** Something that a fact says, with whether the thread itself or one that started it does. */
export interface Said<Value> {
  readonly value: Value | null;
  readonly from: "thread" | "ancestor" | null;
}
const NOBODY: Said<never> = { value: null, from: null };

/** A thread with those that started it, the thread itself first. */
type Chain = readonly ThreadFacts[];
function saidIn<Value>(chain: Chain, of: (facts: ThreadFacts) => Value | null): Said<Value> {
  const index = chain.findIndex((facts) => of(facts) !== null);
  return index === -1 ? NOBODY : { value: of(chain[index]!), from: index === 0 ? "thread" : "ancestor" };
}

/** What leads from what a start names to what is known of it. */
export interface KnownPlaces {
  /** Where a path of 0.2 leads. */
  readonly pathOf: (path: string) => string | null;
  /** The repository of a project. */
  readonly repoOf: (workspace: WorkspaceId, project: string) => string | null;
}

/** What leads to which budget while the same budgets are active. */
interface Leads {
  readonly isLive: (budget: StoredBudget) => boolean;
  readonly epicGroups: ReadonlyMap<string, StoredBudget>;
  readonly groups: ReadonlyMap<string, StoredBudget>;
  readonly types: ReadonlyMap<string, StoredBudget>;
  readonly repos: ReadonlyMap<string, StoredBudget>;
  readonly projects: ReadonlyMap<string, StoredBudget>;
  readonly workspaces: ReadonlyMap<string, StoredBudget>;
  readonly people: ReadonlyMap<string, StoredBudget>;
}

/**
 * What everything counts for, by the budgets, the list of types and the facts as they are when it is made. Make another one
 * after any of them has changed.
 *
 * What is known now holds for everything that a thread ever used, so a change of it reaches back. Only the end of a budget
 * does not: what was used before a budget was closed goes on counting in it by the rules that it had, and what came after
 * falls to the others. A time in the past asks for that.
 */
export class Attributions {
  readonly #facts: FactsOf;
  readonly #places: KnownPlaces;
  readonly #budgets: readonly StoredBudget[];
  readonly #byId: ReadonlyMap<string, StoredBudget>;
  readonly #slices: ReadonlyMap<string, readonly StoredBudget[]>;
  readonly #types: ReadonlySet<string>;
  /** When budgets were closed, in order. Between two of them the same ones are active. */
  readonly cuts: readonly Seconds[];
  readonly #leads = new Map<number, Leads>();
  readonly #known = new Map<string, ThreadFacts>();
  readonly #found = new Map<string, Counted>();

  constructor(budgets: readonly StoredBudget[], types: ReadonlySet<string>, facts: FactsOf, known: KnownPlaces = { pathOf: () => null, repoOf: () => null }) {
    this.#facts = facts;
    this.#places = known;
    this.#budgets = budgets.filter(({ parent }) => parent === null);
    this.#byId = new Map(budgets.map((one) => [one.id, one]));
    this.#slices = Map.groupBy(budgets.filter(({ parent }) => parent !== null).toSorted((one, other) => one.priority - other.priority || one.createdAt - other.createdAt), ({ parent }) => parent!);
    this.#types = types;
    this.cuts = [...new Set(this.#budgets.flatMap(({ status, closedAt }) => (status === "closed" && closedAt !== null ? [closedAt] : [])))].sort((one, other) => one - other);
  }

  #live = (id: string): StoredBudget | null => living(id, (one) => this.#byId.get(one));
  get unassigned(): StoredBudget {
    return this.#byId.get(UNASSIGNED_BUDGET)!;
  }

  #stretchOf = (at: Seconds): number => {
    const index = this.cuts.findIndex((cut) => at < cut);
    return index === -1 ? this.cuts.length : index;
  };
  #leadsIn(stretch: number): Leads {
    return this.#leads.getOrInsertComputed(stretch, () => {
      const from = this.cuts[stretch] ?? Infinity;
      const isLive = ({ status, closedAt }: StoredBudget): boolean => status === "active" || (status === "closed" && closedAt !== null && closedAt >= from);
      // Two active budgets never cover the same. One that was closed since covered it before the one that does now.
      const live = this.#budgets.filter((one) => one.kind !== "system" && isLive(one)).toSorted((one, other) => (one.closedAt ?? Infinity) - (other.closedAt ?? Infinity) || 0);
      const by = (keys: (one: StoredBudget) => readonly string[]): ReadonlyMap<string, StoredBudget> => {
        const found = new Map<string, StoredBudget>();
        for (const one of live) for (const key of keys(one)) found.getOrInsert(key, one);
        return found;
      };
      const of = (kind: StoredBudget["kind"], keys: (one: StoredBudget) => readonly string[]): ReadonlyMap<string, StoredBudget> => by((one) => (one.kind === kind ? keys(one) : []));
      return {
        isLive,
        epicGroups: of("epic", groupsOf),
        groups: of("ongoing", groupsOf),
        types: of("ongoing", ({ rules }) => rules["work-types"]),
        repos: by(({ rules }) => rules.repos),
        projects: by(({ rules }) => rules.projects.map(projectKey)),
        workspaces: by(({ rules }) => rules.workspaces),
        people: of("ongoing", ({ rules }) => (rules.operator === null ? [] : [rules.operator])),
      };
    });
  }

  #factsOf = (workspace: string, thread: string): ThreadFacts => this.#known.getOrInsertComputed(`${workspace}\n${thread}`, () => this.#facts(workspace, thread));
  /** The threads from one up to the first, and whether that is where they end. Threads that started each other count once. */
  #above(workspace: string, thread: string): { readonly ids: readonly string[]; readonly chain: Chain; readonly isWhole: boolean } {
    const ids = new Set<string>();
    const chain: ThreadFacts[] = [];
    let next: string | null = thread;
    while (next !== null && !ids.has(next)) {
      const facts = this.#factsOf(workspace, next);
      ids.add(next);
      chain.push(facts);
      next = facts.parent;
    }
    return { ids: [...ids], chain, isWhole: next === null };
  }

  /** What a thread counts for, or what a workspace used outside of any: now, or what it used at a time. */
  of(workspace: WorkspaceId | null, thread: ThreadId | null, at: Seconds = Infinity): Counted {
    const stretch = this.#stretchOf(at);
    if (workspace === null) return { budget: this.unassigned, slice: null, by: "unassigned" };
    if (thread === null) return this.#decide(workspace, [NO_FACTS], null, stretch);
    const keyOf = (id: string): string => JSON.stringify([workspace, id, stretch]);
    const known = this.#found.get(keyOf(thread));
    if (known !== undefined) return known;
    const { ids, chain, isWhole } = this.#above(workspace, thread);
    // What a thread inherits is found for the first one before it.
    let above: Counted | null = null;
    for (let index = chain.length - 1; index >= 0; index--) {
      const own: Counted = (isWhole ? this.#found.get(keyOf(ids[index]!)) : undefined) ?? this.#decide(workspace, chain.slice(index), above, stretch);
      if (isWhole || index === 0) this.#found.set(keyOf(ids[index]!), own);
      above = own;
    }
    return above!;
  }

  /** What a start counts for now, by what it says of its thread and by what is known of that already. */
  ofStart(workspace: WorkspaceId, start: StartFacts): Counted {
    const known = start.thread === null ? NO_FACTS : this.#factsOf(workspace, start.thread);
    const project = start.project ?? known.project;
    const owner = start.owner === null ? null : (this.#places.pathOf(start.owner) ?? (this.#byId.has(start.owner) ? start.owner : null));
    const facts: ThreadFacts = {
      ...known,
      declared: owner ?? known.declared,
      parent: start.parent ?? known.parent,
      project,
      repo: known.repo ?? (project === null ? null : this.#places.repoOf(workspace, project)),
      workType: start.workType !== null && (this.#types.has(start.workType) || known.workType === null) ? start.workType : known.workType,
    };
    if (facts.parent === null) return this.#decide(workspace, [facts], null, this.#stretchOf(Infinity));
    return this.#decide(workspace, [facts, ...this.#above(workspace, facts.parent).chain], this.of(workspace, facts.parent), this.#stretchOf(Infinity));
  }

  #decide(workspace: string, chain: Chain, above: Counted | null, stretch: number): Counted {
    const leads = this.#leadsIn(stretch);
    const live = (id: string | null): StoredBudget | null => {
      const found = id === null ? null : this.#live(id);
      return found !== null && leads.isLive(found) ? found : null;
    };
    const own = chain[0]!;

    const pin = live(own.pin);
    if (pin !== null) return { budget: pin, slice: null, by: "operator" };

    const epic = own.group === null ? undefined : leads.epicGroups.get(own.group);
    if (epic !== undefined) return { budget: epic, slice: null, by: "epic-thread-group" };

    // What the thread above inherited itself comes from the closest one that has it, so it is enough to ask that.
    if (above !== null && (above.by === "operator" || above.by === "ancestor" || above.budget.kind === "epic")) return { budget: above.budget, slice: null, by: "ancestor" };

    const declared = own.declared !== null ? live(own.declared) : (chain.slice(1).map((one) => live(one.declared)).find((one) => one !== null && one.kind !== "epic") ?? null);
    if (declared !== null) return { budget: declared, slice: null, by: "declared" };

    const group = own.group === null ? undefined : leads.groups.get(own.group);
    if (group !== undefined) return { budget: group, slice: null, by: "thread-group" };

    const type = this.#typeIn(chain).value;
    const typed = type === null ? undefined : leads.types.get(type);
    if (typed !== undefined) return { budget: typed, slice: this.#sliceOf(typed, workspace, own), by: "work-type" };

    const project = own.project === null ? undefined : leads.projects.get(projectKey({ workspace, project: own.project }));
    const place = (own.repo === null ? undefined : leads.repos.get(own.repo)) ?? project ?? leads.workspaces.get(workspace);
    if (place !== undefined) return { budget: place, slice: this.#sliceOf(place, workspace, own), by: "place" };

    const operator = chain.some(({ isScheduled }) => isScheduled) ? null : saidIn(chain, (one) => one.operator).value;
    const person = operator === null ? undefined : leads.people.get(operator);
    if (person !== undefined) return { budget: person, slice: null, by: "person" };

    return { budget: this.unassigned, slice: null, by: "unassigned" };
  }

  #typeIn = (chain: Chain): Said<WorkType> => saidIn(chain, ({ workType }) => (workType !== null && this.#types.has(workType) ? workType : null));

  /** The sub-slice that fits best. They are in the order in which the first of several that fit equally well is taken. */
  #sliceOf({ id }: StoredBudget, workspace: string, { repo, project }: ThreadFacts): StoredBudget | null {
    const fits = (is: (places: Places) => boolean): StoredBudget | undefined => this.#slices.get(id)?.find(({ rules }) => is(rules));
    return (
      fits(({ repos }) => repo !== null && repos.includes(repo)) ?? fits(({ projects }) => projects.some((one) => one.workspace === workspace && one.project === project)) ?? fits(({ workspaces }) => workspaces.includes(workspace)) ?? null
    );
  }

  /** The type of a thread's work that is on the list. Any other counts as none, and then the thread that started it has one. */
  workType = (workspace: WorkspaceId, thread: ThreadId): Said<WorkType> => this.#typeIn(this.#above(workspace, thread).chain);
  /** What the report has for a thread's work: its type, or else the step of other work that it is. */
  reportedType(workspace: WorkspaceId | null, thread: ThreadId | null): string | null {
    if (workspace === null || thread === null) return null;
    const { chain } = this.#above(workspace, thread);
    return this.#typeIn(chain).value ?? saidIn(chain, ({ workType }) => (workType !== null && STEPS.has(workType) ? workType : null)).value;
  }
  repo = (workspace: WorkspaceId | null, thread: ThreadId | null): string | null => (workspace === null || thread === null ? null : this.#factsOf(workspace, thread).repo);

  /** What a thread counts for and why, as an answer has it. `warnings` are of what was just said of it. */
  explained(workspace: WorkspaceId, thread: ThreadId, warnings: readonly Warning[] = []): Attribution {
    const { budget, slice, by } = this.of(workspace, thread);
    const { chain } = this.#above(workspace, thread);
    const own = chain[0]!;
    const [type, operator] = [this.#typeIn(chain), saidIn(chain, (one) => one.operator)];
    const declared = own.declared === null ? null : this.#live(own.declared);
    const isClosed = declared !== null && declared.status !== "active";
    const why: Record<AttributionStep, string> = {
      operator: "an operator set it",
      "epic-thread-group": "it is in its thread group",
      ancestor: "the thread that started it does",
      declared: own.declared === null ? "the thread that started it declares it" : "it declares it",
      "thread-group": "its thread group counts there",
      "work-type": `its type of work is ${typeName(type.value ?? "")}`,
      place: "its repository, its project or its environment counts there",
      person: `${operator.value} began it`,
      unassigned: "nothing says more",
    };
    return {
      budget: refOf(budget),
      "sub-slice": slice === null ? null : refOf(slice),
      by,
      text: `This thread counts ${budget.kind === "system" ? "as work without a budget" : `for ${budget.name}`}, because ${why[by]}`,
      "declared-budget": declared === null ? null : refOf(declared),
      "work-type": type,
      operator,
      warnings: [
        ...(isClosed ? [{ kind: "budget-closed", text: `${declared.name} is closed, so this thread counts for what comes next.` }] : []),
        ...warnings,
      ],
    };
  }

  /** What one type is warned of when it is named. */
  unknown = (type: WorkType): Warning | null => unknownType(type, this.#types);
}
export const refOf = ({ id, name }: StoredBudget): BudgetRef => ({ id, name });

/** `facts` can have those of a thread that is still to come, and the store the others. */
export const attributions = ({ books }: Pick<Store, "books">, facts: FactsOf = (workspace, thread) => books.factsOf({ workspace, thread })): Attributions => new Attributions(books.budgets(), workTypeNames(books), facts, { pathOf: (path) => books.alias(path)?.budget ?? null, repoOf: (workspace, project) => books.repoOfProject(workspace, project) });

/** Says which thread a conversation is of. Where nobody had its key, the workspace that has the conversation does. */
export function threadsBySession(store: Pick<Store, "threadSessions">): (use: Pick<PrunedUse, "workspace" | "session">) => { readonly workspace: string | null; readonly thread: string | null } {
  const own = new Map<string, string>();
  const anywhere = new Map<string, { readonly workspace: string; readonly thread: string }>();
  for (const { workspace, session, thread } of store.threadSessions()) {
    own.set(`${workspace}\n${session}`, thread);
    anywhere.set(session, { workspace, thread });
  }
  return ({ workspace, session }) => {
    if (session === null) return { workspace, thread: null };
    if (workspace === null) return anywhere.get(session) ?? { workspace, thread: null };
    return { workspace, thread: own.get(`${workspace}\n${session}`) ?? null };
  };
}

/** Gives the budget that a use counts in, for `Store.deleteBefore` and everything else that adds up what was used. */
export function budgetsOfUse(store: Pick<Store, "books" | "threadSessions">, by: Attributions = attributions(store)): PrunedFor {
  const whose = threadsBySession(store);
  return (use) => {
    const { workspace, thread } = whose(use);
    return by.of(workspace, thread, use.interval).budget.id;
  };
}

/** What is known of a thread, by where T3 Code shows it at this moment, which can be written down a little later. */
export const factsBy = ({ books }: Pick<Store, "books">, place: (workspace: WorkspaceId, thread: ThreadId) => Pick<Place, "project" | "parent" | "group"> | undefined): FactsOf => (workspace, thread) => {
  const [kept, now] = [books.factsOf({ workspace, thread }), place(workspace, thread)];
  if (now === undefined) return kept;
  return { ...kept, parent: now.parent, group: now.group, project: now.project, repo: kept.project === now.project && kept.repo !== null ? kept.repo : books.repoOfProject(workspace, now.project) };
};
