import { Finishing, type ReportRefused } from "../api/finishing.ts";
import { peopleActions, type Front } from "../api/people.ts";
import { readyItems, type ReadyItem } from "../allowances/ready.ts";
import { Budgets, COVERING, unsound, Refused } from "../budgets/budgets.ts";
import { Counting } from "../budgets/counting.ts";
import { Combining } from "../budgets/combining.ts";
import { followDivision, followLabels } from "../budgets/from-owners.ts";
import { Reporting } from "../budgets/reporting.ts";
import { applyDue } from "../budgets/schedules.ts";
import { estimateFrom, estimatesBy, problemWith } from "../budgets/estimates.ts";
import { Changes } from "../changes/changes.ts";
import { readSecret } from "../configuration/secrets.ts";
import type { Configuration } from "../configuration/service.ts";
import type { Stands as Decidable } from "../decisions/decisions.ts";
import { nextReset, Standings } from "../decisions/standing.ts";
import type { EpicFinished, EstimateRequest, FinishRequest, Label, LabelRequest, Owner, PeopleActions, Refusal, SignedCall } from "../interface/v0-2/http-api.generated.ts";
import { followPlaces } from "../labels/declaring.ts";
import { Labels, type Covers } from "../labels/labels.ts";
import type { Corrections } from "../pools/limits.ts";
import { Pools, type Measured } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { AccountsThere } from "../sources/t3code.ts";
import { Xolotl, type AccountNow } from "../sources/xolotl.ts";
import { KEPT, Store, type Joining, type Project, type Thread } from "../store/store.ts";
import type { ParsedNeed } from "../turns/need.ts";
import { purposesOf, settleRemovals } from "../workspaces/whose.ts";

/** What the thread in the background is started with. */
export interface Setup {
  readonly configuration: Configuration;
  /** The folder that a relative path of the key for Xolotl starts at. */
  readonly keyFolder: string;
}

/** What a decision about a turn or a gate reads. It is all that leaves the background of what was worked out there. */
export interface Stands extends Decidable {
  readonly covers: Covers;
  /** Whether what Xolotl says is known as it is now, and not only remembered. */
  readonly isPresent: boolean;
  /** The ready work in its order. */
  readonly ready: readonly ReadyItem[];
}

/**
 * Everything that takes long: reading and adding up what was used, dividing it, and what people read and change. It is
 * the only part of Broam that writes what was measured and set.
 */
export class Tasks {
  /** The time by which a task goes, which comes with it. */
  now: Seconds;
  readonly #store: Store;
  readonly #corrections: Corrections;
  readonly #pools: Pools;
  readonly #budgets: Budgets;
  readonly #labels: Labels;
  readonly #changes: Changes;
  readonly #standings: Standings;
  readonly #finishing: Finishing;
  readonly #actions: ReturnType<typeof peopleActions>;
  #front: Front = { workspaces: [], held: [], running: [], going: { held: [], claims: [] } };

  constructor({ configuration, keyFolder }: Setup, now: Seconds, stands: (stands: Stands) => void) {
    this.now = now;
    this.#corrections = configuration.pools;
    const time = (): Seconds => this.now;
    const store = new Store(configuration["state-dir"]);
    const xolotl = new Xolotl(configuration.xolotl.url, () => readSecret(configuration.xolotl.key, configuration.vault, keyFolder));
    const budgets = new Budgets(store);
    const labels = new Labels(store, () => budgets.now().covers, time);
    const purposes = purposesOf(store, labels);
    const combining = new Combining({
      store,
      corrections: configuration.pools,
      runSpans: () => this.#front.going.runSpans ?? [],
      releases: () => this.#front.going.releases ?? [],
      limitedSince: () => budgets.limitedSince(),
    });
    const counting = new Counting(store, {
      budgets,
      lent: (from, to) => new Map([...combining.capacities.lent(from, to)].map(([id, usd]) => [store.books.pathOf(id), usd])),
    });
    /** What is deleted stays in the report, and in what its budgets used in all. */
    const pruning = (at: Seconds): ReturnType<Reporting["pruning"]> => new Reporting(store, combining.capacities).pruning(at);
    const pools = new Pools(store, xolotl, configuration.pools, purposes, counting, combining, time, (until, onlyFrom) => settleRemovals(store, labels, until, onlyFrom), pruning);
    const standings: Standings = new Standings({ pools, budgets, labels, combining, store, purposes, going: () => this.#front.going, corrections: configuration.pools, clock: time, refreshed: () => {
      const { workOf: _, measured: __, estimates: ___, ...standing } = standings.now;
      stands({ ...standing, covers: budgets.now().covers, isPresent: pools.isPresent, ready: readyItems(store) });
    } });
    // A stop can have come between a thread and what it is for.
    labels.follow();
    followPlaces(store, placesOf(store), now);
    const changes = new Changes(store, {
      problem: () => unsound(budgets.now(), (workspace) => store.isJoined(workspace)),
      follow: (change, action) => {
        labels.follow(change, COVERING.includes(action));
        if (action === "workspace.remove") pools.settleRemovals();
      },
      mirror: () => {
        const { division, covers } = budgets.now();
        followDivision(store, division, covers, estimatesBy(store.estimates()), this.now);
      },
      nextReset: () => nextReset(standings.now),
      lastWeekEnd: () => pools.lastWeekEnd(),
      isChangedSince: (change) => labels.history().isChangedSince(change),
    }, time);
    const finishing = new Finishing({ store, budgets, labels, changes, standings, front: () => this.#front, now: time });
    [this.#store, this.#pools, this.#budgets, this.#labels, this.#changes, this.#standings, this.#finishing] = [store, pools, budgets, labels, changes, standings, finishing];
    this.#actions = peopleActions({
      store,
      budgets,
      labels,
      standings,
      changes,
      finishing,
      drawn: () => ({ now: this.now, corrections: configuration.pools }),
      front: () => this.#front,
      isPresent: () => pools.isPresent,
    });
  }
  close(): void {
    this.#store.close();
  }

  /** Asks Xolotl for everything since the last time. */
  read(): Promise<readonly AccountNow[]> {
    return this.#pools.read();
  }

  /** Works out where the pools stand, and then what every budget has of them. `front` is what is known where the servers are followed and turns are decided. */
  pass(front?: Front): Pick<Measured, "accountsLeftOut"> {
    if (front !== undefined) this.#front = this.#filteredFront(front);
    this.#changes.forget();
    this.#store.forgetWorkflows(this.now - KEPT);
    applyDue(this.#store, this.now);
    this.#pools.pass();
    // Limits by type of work are from before 0.2.0, so the first pass that finds one is that of the update.
    if (this.#store.state("old-limits-since") === null && this.#budgets.now().division.caps.size > 0) this.#store.setState("old-limits-since", this.now);
    this.#standings.refresh();
    return { accountsLeftOut: this.#pools.latest.accountsLeftOut };
  }

  /** Works out what every budget has of the pools again with what changed in the front, such as a workspace that was held, measured only or removed. */
  refresh(front: Front): void {
    this.#front = this.#filteredFront(front);
    this.#standings.refresh();
  }

  #filteredFront(front: Front): Front {
    const heldByWorkspace = new Map(this.#store.workspaces().map(({ id, held }) => [id, held]));
    return {
      ...front,
      going: {
        ...front.going,
        held: front.going.held.filter(({ id, workspace }) => (id === undefined ? heldByWorkspace.has(workspace) : heldByWorkspace.get(workspace) === true)),
      },
    };
  }

  takeLimits(workspace: string, there: AccountsThere): void {
    this.#pools.takeLimits(workspace, there);
  }

  // What comes from the T3 Code servers and the workspaces.

  saveProjects(projects: readonly Project[]): void {
    this.#store.saveProjects(projects);
    followPlaces(this.#store, placesOf(this.#store), this.now);
  }

  /** Keeps threads, and since when each is for something else. */
  saveThreads(threads: readonly Thread[], drivers?: Readonly<Record<string, "claude" | "codex" | "antigravity">>): void {
    if (!this.#store.saveThreads(threads, drivers)) return;
    this.#labels.follow();
    followPlaces(this.#store, placesOf(this.#store), this.now);
  }

  saveSessions(workspace: string, thread: string, run: string, sessions: readonly string[]): void {
    this.#store.saveSessions(workspace, thread, run, sessions, this.now);
  }

  /** Keeps whether a workflow or a scheduled task began a thread. */
  saveScheduled(workspace: string, thread: string, isScheduled: boolean): void {
    this.#store.saveScheduled(workspace, thread, isScheduled);
  }

  /** Keeps since when the T3 Code server of a workspace has not answered, or with `null` that it does. */
  setSilent(workspace: string, since: Seconds | null): void {
    this.#store.setSilent(workspace, since);
  }

  /** Ends one unrun move. */
  endMove(number: number, endedAt: Seconds): boolean {
    return this.#store.endMove(number, endedAt);
  }

  /** Ends unrun moves of a thread (archived, deleted, or measured-only), bounded by `upTo` when given. */
  endMovesOf(workspace: string, thread: string, endedAt: Seconds, upTo?: number): number {
    return this.#store.endMovesOf(workspace, thread, endedAt, upTo);
  }

  /** Records the run ID and begin time of a question turn for history/paying only. */
  markNeedRun(number: number, askRun: string, askBeganAt: Seconds): boolean {
    return this.#store.markNeedRun(number, askRun, askBeganAt);
  }

  /** Records the parsed bounded answer of a question turn once read from T3 Code (display/paying only). */
  recordNeedAnswer(number: number, askRun: string, askBeganAt: Seconds, answeredAt: Seconds, answer: ParsedNeed): boolean {
    return this.#store.recordNeedAnswer(number, askRun, askBeganAt, answeredAt, answer);
  }

  /** Keeps whose a conversation is, as its hook says. `thread` is one that nothing has shown before. */
  meet(workspace: string, id: string, session: string, thread: Thread | null): void {
    if (thread !== null && this.#store.thread(workspace, id) === undefined) this.saveThreads([thread]);
    this.#store.saveSession(workspace, session, id, this.now);
  }

  join(joining: Joining): void {
    this.#store.join(joining, this.now);
  }

  /** The workspace that a token belongs to. The first use of a new one puts what came with it into effect. */
  workspaceOf(token: string): ReturnType<Store["workspaceOf"]> {
    return this.#store.workspaceOf(token, this.now);
  }

  renewSession(number: number, previous: string, renewed: string): boolean {
    return this.#store.renewSession(number, previous, renewed);
  }

  // What agents and people ask.

  /** Changes what a thread of a joined workspace says it is for, and gives what it is for then. */
  label(workspace: string, thread: string, parts: LabelRequest): Label {
    if (this.#store.isJoined(workspace)) {
      this.#store.transaction(() => {
        this.#labels.say(workspace, thread, parts, { workspace });
        if (parts.owner !== undefined) followLabels(this.#store, this.now, { workspace, thread });
      });
      this.#standings.refresh();
    }
    return this.#labels.labelOf(workspace, thread);
  }

  /** Finishes an epic for the agent that runs it, or says why not. */
  finish(workspace: string, epic: Owner, request: FinishRequest, front: Front): EpicFinished | ReportRefused {
    this.#front = front;
    const answer = this.#finishing.report(workspace, epic, request);
    if (!("status" in answer)) this.#standings.refresh();
    return answer;
  }

  /** Keeps what an epic takes, or says what is wrong with it and keeps nothing. */
  estimate(workspace: string, owner: Owner, request: EstimateRequest): ReturnType<typeof problemWith> {
    const end = this.#store.finished().find(({ epic }) => epic === owner);
    if (end !== undefined) return { code: "epic-finished", message: `${end.name} is finished, so it takes no estimate. A person can open it again on the Budgets page.` };
    const estimate = estimateFrom(request);
    const problem = problemWith(estimate, this.#store.limits(), this.#corrections);
    if (problem !== null) return problem;
    this.#store.transaction(() => {
      this.#store.setEstimate(owner, estimate, workspace, this.now);
      const { division, covers } = this.#budgets.now();
      followDivision(this.#store, division, covers, estimatesBy(this.#store.estimates()), this.now);
    });
    this.#standings.refresh();
    return null;
  }

  /** Records a workflow that named itself in a start, updating its owner to the latest start's. */
  recordWorkflow(workspace: string, workflow: string, owner: Owner, at?: Seconds): void {
    this.#store.recordWorkflow(workspace, workflow, owner, at ?? this.now);
  }

  /** The actions that this version of Broam has. */
  actions(): readonly string[] {
    return Object.keys(this.#actions);
  }

  /** What a person's call gives, or why it is refused. */
  act(name: string, payload: unknown, call: SignedCall, address: string, front: Front): { readonly result: object } | { readonly refused: Refusal } {
    this.#front = front;
    try {
      const action = this.#actions[name as keyof PeopleActions] as (payload: unknown, call: SignedCall, address: string) => object;
      return { result: action(payload, call, address) };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.refusal };
      throw error;
    }
  }
}

/** The projects with their repositories, as T3 Code said last. */
const placesOf = (store: Pick<Store, "projects">): Parameters<typeof followPlaces>[1] => store.projects().flatMap(({ workspace, id, repo }) => (repo == null ? [] : [{ workspace, id, name: repo }]));
