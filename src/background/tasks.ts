import { budgetList, epicStanding } from "../api/budgets.ts";
import { heldCounts } from "../api/held.ts";
import { inParts, list } from "../api/parts.ts";
import { peopleActions, type Front } from "../api/people.ts";
import { attributionView, threadPage } from "../api/threads.ts";
import { readyItems, type ReadyItem } from "../allowances/ready.ts";
import { KynesVerifier } from "../auth/kynes.ts";
import { betOf, sendEstimate, sendEstimateByPath } from "../budgets/bets.ts";
import { Budgets, COVERING, Refused, unsound } from "../budgets/budgets.ts";
import { CannotApply } from "../budgets/catalog.ts";
import { closeEpic, finishEpicByPath, type CloseError } from "../budgets/closing.ts";
import { Combining } from "../budgets/combining.ts";
import { Counting } from "../budgets/counting.ts";
import { Reporting, weekOf } from "../budgets/reporting.ts";
import { applyDue } from "../budgets/schedules.ts";
import { Changes } from "../changes/changes.ts";
import { ChangeSets } from "../change-sets/change-sets.ts";
import { OperationNotAllowed } from "../change-sets/operations.ts";
import { readSecret } from "../configuration/secrets.ts";
import type { Configuration } from "../configuration/service.ts";
import { blockersOf } from "../decisions/blockers.ts";
import type { Stands as Decidable } from "../decisions/decisions.ts";
import { nextReset, Standings } from "../decisions/standing.ts";
import type {
  After,
  Attribution,
  BudgetId,
  BudgetList,
  ChangeSetId,
  CloseAnswer,
  CloseRequest,
  Day,
  EpicFinished,
  EpicStanding,
  EstimateRequest,
  FinishRequest,
  LabelRequest,
  PathEstimateRequest,
  PeopleActions,
  ProposalRequest,
  Proposed,
  Refusal,
  Report,
  SignedCall,
  ThreadFilter,
  ThreadId,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import { attributions } from "../labels/attribution.ts";
import { declareOwner, followPlaces, label as declareLabel } from "../labels/declaring.ts";
import { Labels, type Covers } from "../labels/labels.ts";
import type { Corrections } from "../pools/limits.ts";
import { Pools, type Measured } from "../pools/pools.ts";
import { DAY, WEEK, type Seconds } from "../pools/types.ts";
import type { AccountsThere } from "../sources/t3code.ts";
import { Xolotl, type AccountNow } from "../sources/xolotl.ts";
import { KEPT, Store, type Joining, type Project, type Thread } from "../store/store.ts";
import type { StoredChangeSet, StoredSubscriber } from "../store/books.ts";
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
  readonly #combining: Combining;
  readonly #standings: Standings;
  readonly #changeSets: ChangeSets;
  readonly #kynes: KynesVerifier;
  readonly #actions: ReturnType<typeof peopleActions>;
  #front: Front = { workspaces: [], held: [], running: [], going: { held: [], claims: [] } };
  #pendingWorkTypeRenames: (readonly [string, string])[] = [];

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
    const pruning = (at: Seconds): ReturnType<Reporting["pruning"]> => new Reporting(store, combining.capacities).pruning(at);
    const pools = new Pools(store, xolotl, configuration.pools, purposes, counting, combining, time, (until, onlyFrom) => settleRemovals(store, labels, until, onlyFrom), pruning);
    const standings: Standings = new Standings({
      pools,
      budgets,
      labels,
      combining,
      store,
      purposes,
      going: () => this.#front.going,
      corrections: configuration.pools,
      clock: time,
      refreshed: () => {
        const { workOf: _, measured: __, estimates: ___, ...standing } = standings.now;
        stands({ ...standing, covers: budgets.now().covers, isPresent: pools.isPresent, ready: readyItems(store) });
      },
    });
    labels.follow();
    followPlaces(store, placesOf(store), now);
    const changes = new Changes(
      store,
      {
        problem: () => unsound(budgets.now(), (workspace) => store.isJoined(workspace)),
        follow: (change, action) => {
          labels.follow(change, COVERING.includes(action));
          if (action === "workspace.remove") pools.settleRemovals();
        },
        nextReset: () => nextReset(standings.now),
        lastWeekEnd: () => pools.lastWeekEnd(),
        isChangedSince: (change) => labels.history().isChangedSince(change),
      },
      time,
    );
    const changeSets = new ChangeSets({
      store,
      now: time,
      combinedNow: () => standings.work().combined,
      heldKeys: () => new Set(this.#front.held.map(({ after }) => `${after.workspace}\n${after.thread}`)),
      onWorkTypeRenames: (renames) => {
        this.#pendingWorkTypeRenames.push(...renames);
      },
    });
    const kynes = new KynesVerifier({
      config: configuration.kynes,
      stateDir: configuration["state-dir"],
      ...(configuration["ca-file"] === undefined ? {} : { caFile: configuration["ca-file"] }),
    });
    [this.#store, this.#pools, this.#budgets, this.#labels, this.#changes, this.#combining, this.#standings, this.#changeSets, this.#kynes] = [
      store,
      pools,
      budgets,
      labels,
      changes,
      combining,
      standings,
      changeSets,
      kynes,
    ];
    this.#actions = peopleActions({
      store,
      changes,
      changeSets,
      combining,
      standings,
      drawn: () => ({ now: this.now, corrections: configuration.pools }),
      front: () => this.#front,
      isPresent: () => pools.isPresent,
    });
  }

  close(): void {
    this.#store.close();
  }

  read(): Promise<readonly AccountNow[]> {
    return this.#pools.read();
  }

  pass(front?: Front): Pick<Measured, "accountsLeftOut"> {
    if (front !== undefined) this.#front = this.#filteredFront(front);
    this.#changes.forget();
    this.#store.forgetWorkflows(this.now - KEPT);
    applyDue(this.#store, this.now);
    this.#pools.pass();
    if (this.#store.state("old-limits-since") === null && this.#budgets.now().division.caps.size > 0) this.#store.setState("old-limits-since", this.now);
    this.#standings.refresh();
    return { accountsLeftOut: this.#pools.latest.accountsLeftOut };
  }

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

  saveProjects(projects: readonly Project[]): void {
    this.#store.saveProjects(projects);
    followPlaces(this.#store, placesOf(this.#store), this.now);
  }

  saveThreads(threads: readonly Thread[], drivers?: Readonly<Record<string, "claude" | "codex" | "antigravity">>): void {
    if (!this.#store.saveThreads(threads, drivers)) return;
    this.#labels.follow();
    followPlaces(this.#store, placesOf(this.#store), this.now);
  }

  saveSessions(workspace: string, thread: string, run: string, sessions: readonly string[]): void {
    this.#store.saveSessions(workspace, thread, run, sessions, this.now);
  }

  saveScheduled(workspace: string, thread: string, isScheduled: boolean): void {
    this.#store.saveScheduled(workspace, thread, isScheduled);
  }

  setSilent(workspace: string, since: Seconds | null): void {
    this.#store.setSilent(workspace, since);
  }

  endMove(number: number, endedAt: Seconds): boolean {
    return this.#store.endMove(number, endedAt);
  }

  endMovesOf(workspace: string, thread: string, endedAt: Seconds, upTo?: number): number {
    return this.#store.endMovesOf(workspace, thread, endedAt, upTo);
  }

  markNeedRun(number: number, askRun: string, askBeganAt: Seconds): boolean {
    return this.#store.markNeedRun(number, askRun, askBeganAt);
  }

  recordNeedAnswer(number: number, askRun: string, askBeganAt: Seconds, answeredAt: Seconds, answer: ParsedNeed): boolean {
    return this.#store.recordNeedAnswer(number, askRun, askBeganAt, answeredAt, answer);
  }

  meet(workspace: string, id: string, session: string, thread: Thread | null): void {
    if (thread !== null && this.#store.thread(workspace, id) === undefined) this.saveThreads([thread]);
    this.#store.saveSession(workspace, session, id, this.now);
  }

  join(joining: Joining): void {
    this.#store.join(joining, this.now);
  }

  workspaceOf(token: string): ReturnType<Store["workspaceOf"]> {
    return this.#store.workspaceOf(token, this.now);
  }

  renewSession(number: number, previous: string, renewed: string): boolean {
    return this.#store.renewSession(number, previous, renewed);
  }

  // 0.3 Automation endpoints

  budgets(workspace: WorkspaceId, thread: ThreadId | null, front: Front): BudgetList | null {
    this.#front = this.#filteredFront(front);
    const standing = { ...this.#standings.now, claims: this.#front.going.claims };
    const byAttr = attributions(this.#store);
    let threadInfo: Parameters<typeof budgetList>[0]["thread"] = null;
    if (thread !== null) {
      const known = this.#store.thread(workspace, thread);
      if (known === undefined) return null;
      const ws = this.#front.workspaces.find((w) => w.id === workspace);
      const provider = known.model == null ? null : (ws?.drivers[known.model.instance] ?? null);
      const heldWs = new Set(this.#store.workspaces().filter((w) => w.held).map((w) => w.id));
      const decision = blockersOf(
        { standing: { ...standing, narrowedHolders: this.#front.narrowedHolders ?? [] }, now: this.now, held: standing.isLimited ? heldWs : new Set(), place: (w, id) => this.#store.thread(w, id), by: byAttr, corrections: this.#corrections },
        { workspace, thread, provider, model: known.model?.model ?? null },
      );
      threadInfo = {
        workspace,
        thread,
        attribution: attributionView(this.#store, byAttr, workspace, thread),
        reasons: decision.reasons,
        reopens: decision.reopens,
      };
    }
    return budgetList({
      store: this.#store,
      standing,
      corrections: this.#corrections,
      heldByBudget: heldCounts(this.#front.held, byAttr),
      pendingChangeSets: this.#changeSets.pendingForAgent(),
      thread: threadInfo,
      now: this.now,
    });
  }

  threads(filter: ThreadFilter, limit: number, after: After | undefined, front: Front): ReturnType<typeof threadPage> {
    this.#front = this.#filteredFront(front);
    const heldKeys = new Set(this.#front.held.map(({ after: a }) => `${a.workspace}\n${a.thread}`));
    return threadPage({ store: this.#store, filter, heldKeys, now: this.now, limit, ...(after === undefined ? {} : { after }) });
  }

  report(from?: Day, to?: Day, after?: After): Report {
    const fromSec = from === undefined ? weekOf(this.now) - 5 * WEEK : Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
    const toSec = to === undefined ? Math.floor(this.now / DAY) * DAY + DAY : Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000);
    const full = new Reporting(this.#store, this.#combining.capacities).report({ from: fromSec, to: toSec, now: this.now });
    const beside = { at: full.at, from: full.from, to: full.to, ongoing: full.ongoing, epics: full.epics, leakage: full.leakage, "old-weeks": full["old-weeks"] };
    const paged = inParts({ weeks: list(full.weeks, (w) => w["week-start"]) }, after, beside);
    return { ...full, weeks: paged.weeks, next: paged.next };
  }

  label(workspace: WorkspaceId, thread: ThreadId, request: LabelRequest): Attribution | CloseError {
    try {
      const warnings = declareLabel(
        this.#store,
        { workspace, thread },
        {
          ...(request["declared-epic"] === undefined ? {} : { epic: request["declared-epic"] }),
          ...(request["work-type"] === undefined ? {} : { workType: request["work-type"] }),
          ...(request.operator === undefined ? {} : { operator: request.operator }),
        },
        { workspace },
        this.now,
      );
      this.#standings.refresh();
      return attributionView(this.#store, attributions(this.#store), workspace, thread, warnings);
    } catch (error) {
      if (error instanceof CannotApply) {
        return { status: 422, error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  }

  /** Used by `Starts` when an admitted start begins its run to record its declared owner & work-type. */
  labelStart(workspace: WorkspaceId, thread: ThreadId, parts: { readonly owner?: string; readonly "work-type"?: string }): void {
    if (!this.#store.isJoined(workspace)) return;
    this.#store.transaction(() => {
      if (parts.owner !== undefined) {
        try {
          declareOwner(this.#store, { workspace, thread }, parts.owner, this.now);
        } catch {
          // ignore unknown budget on already-admitted start
        }
      }
      if (parts["work-type"] !== undefined && parts["work-type"] !== "") {
        declareLabel(this.#store, { workspace, thread }, { workType: parts["work-type"] }, { workspace }, this.now);
      }
    });
    this.#standings.refresh();
  }

  estimate(workspace: WorkspaceId, budget: BudgetId, request: EstimateRequest): EpicStanding | CloseError {
    if (this.#store.thread(workspace, request.thread) === undefined) {
      return { status: 404, error: { code: "unknown-thread", message: "Broam does not know this thread yet. Ask again in a minute." } };
    }
    try {
      sendEstimate({ store: this.#store, attributions: attributions(this.#store), workspace, bet: betOf(request), now: this.now }, budget, request.thread);
      this.#standings.refresh();
      return epicStanding(this.#store, this.#standings.now, budget, this.now)!;
    } catch (error) {
      if (error instanceof CannotApply) {
        const status = error.code === "unknown-budget" ? 404 : error.code === "epic-closed" ? 409 : error.code === "epic-not-this-thread" ? 403 : 422;
        return { status: status as CloseError["status"], error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  }

  estimateByPath(workspace: WorkspaceId, owner: string, request: PathEstimateRequest): CloseError | null {
    try {
      sendEstimateByPath({ store: this.#store, attributions: attributions(this.#store), workspace, bet: betOf(request), now: this.now }, owner);
      this.#standings.refresh();
      return null;
    } catch (error) {
      if (error instanceof CannotApply) {
        const status = error.code === "no-epic-budget" ? 404 : error.code === "epic-not-this-workspace" ? 403 : error.code === "epic-closed" ? 409 : 422;
        return { status: status as CloseError["status"], error: { code: error.code, message: error.message } };
      }
      throw error;
    }
  }

  async closeEpic(workspace: WorkspaceId, budget: BudgetId, request: CloseRequest, front: Front): Promise<CloseAnswer | CloseError> {
    this.#front = this.#filteredFront(front);
    const answer = await closeEpic(
      {
        store: this.#store,
        changeSets: this.#changeSets,
        kynes: this.#kynes,
        now: () => this.now,
        hasThread: (w, t) => this.#store.thread(w, t) !== undefined,
      },
      workspace,
      budget,
      request,
    );
    if (!("status" in answer) && answer.outcome === "closed") this.#standings.refresh();
    return answer;
  }

  async finishByPath(workspace: WorkspaceId, owner: string, request: FinishRequest, front: Front): Promise<EpicFinished | CloseError> {
    this.#front = this.#filteredFront(front);
    const byAttr = attributions(this.#store);
    const answer = await finishEpicByPath(
      {
        store: this.#store,
        changeSets: this.#changeSets,
        kynes: this.#kynes,
        now: () => this.now,
        hasThread: (w, t) => this.#store.thread(w, t) !== undefined,
        countsFor: (id) => ({
          running: this.#front.running.filter((r) => byAttr.of(r.workspace, r.thread).budget.id === id).length,
          waiting: this.#front.held.filter((h) => byAttr.of(h.seen.workspace, h.seen.id).budget.id === id).length,
        }),
      },
      workspace,
      owner,
      request,
    );
    if (!("status" in answer)) this.#standings.refresh();
    return answer;
  }

  proposeChangeSet(workspace: WorkspaceId, request: ProposalRequest, front: Front): Proposed | CloseError {
    this.#front = this.#filteredFront(front);
    if (this.#store.thread(workspace, request.thread) === undefined) {
      return { status: 404, error: { code: "unknown-thread", message: "Broam does not know this thread yet. Ask again in a minute." } };
    }
    try {
      return this.#changeSets.propose(workspace, request.thread, request);
    } catch (error) {
      if (error instanceof OperationNotAllowed) {
        return { status: 403 as CloseError["status"], error: { code: error.code, message: error.message } };
      }
      if (error instanceof CannotApply) {
        return { status: 422, error: { code: "cannot-apply", message: error.message, problems: error.problems.map((text) => ({ operation: null, text })) } };
      }
      if (error instanceof Refused) {
        const status = error.refusal.code === "not-your-change-set" ? 403 : error.refusal.code === "change-set-decided" ? 409 : 404;
        return { status: status as CloseError["status"], error: { code: error.refusal.code === "not-found" ? "unknown-change-set" : error.refusal.code, message: error.refusal.message } };
      }
      throw error;
    }
  }

  withdrawChangeSet(workspace: WorkspaceId, changeSetId: ChangeSetId, thread: ThreadId): CloseError | null {
    try {
      this.#changeSets.withdrawAgent(workspace, thread, changeSetId);
      return null;
    } catch (error) {
      if (error instanceof Refused) {
        const status = error.refusal.code === "not-your-change-set" ? 403 : error.refusal.code === "change-set-decided" ? 409 : 404;
        return { status: status as CloseError["status"], error: { code: error.refusal.code === "not-found" ? "unknown-change-set" : error.refusal.code, message: error.refusal.message } };
      }
      throw error;
    }
  }

  /** Subscriber wakeup helpers so `broam.db` keeps a single writer (the background worker). */
  dueSubscribers(): { readonly sub: StoredSubscriber; readonly cs: StoredChangeSet }[] {
    return this.#store.books.dueSubscribers(this.now).flatMap((sub) => {
      const cs = this.#store.books.changeSet(sub.changeSetId);
      return cs === null ? [] : [{ sub, cs }];
    });
  }

  settleSubscriber(
    changeSetId: ChangeSetId,
    workspace: WorkspaceId,
    thread: ThreadId,
    outcome: { readonly kind: "delete" } | { readonly kind: "clear-notice" } | { readonly kind: "notified"; readonly at: Seconds } | { readonly kind: "retry"; readonly attempt: number; readonly nextTryAt: Seconds },
  ): void {
    const { books } = this.#store;
    if (outcome.kind === "delete") books.deleteSubscriber(changeSetId, workspace, thread);
    else if (outcome.kind === "clear-notice") books.clearSubscriberNotice(changeSetId, workspace, thread);
    else if (outcome.kind === "notified") books.markSubscriberNotified(changeSetId, workspace, thread, outcome.at);
    else books.updateSubscriberRetry(changeSetId, workspace, thread, outcome.attempt, outcome.nextTryAt);
  }

  recordWorkflow(workspace: string, workflow: string, owner: string, at?: Seconds): void {
    this.#store.recordWorkflow(workspace, workflow, owner, at ?? this.now);
  }

  actions(): readonly string[] {
    return Object.keys(this.#actions);
  }

  async act(
    name: string,
    payload: unknown,
    call: SignedCall,
    address: string,
    front: Front,
  ): Promise<{ readonly result: object; readonly workTypeRenames?: readonly (readonly [string, string])[] } | { readonly refused: Refusal }> {
    this.#front = this.#filteredFront(front);
    try {
      const action = this.#actions[name as keyof PeopleActions] as (payload: unknown, call: SignedCall, address: string) => object | Promise<object>;
      const result = await action(payload, call, address);
      const renames = this.#pendingWorkTypeRenames.splice(0);
      return { result, ...(renames.length === 0 ? {} : { workTypeRenames: renames }) };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.refusal as Refusal };
      if (error instanceof CannotApply) {
        return { refused: { code: "cannot-apply", message: error.message, problems: error.problems.map((text) => ({ operation: null, text })) } };
      }
      throw error;
    }
  }
}

const placesOf = (store: Pick<Store, "projects">): Parameters<typeof followPlaces>[1] =>
  store.projects().flatMap(({ workspace, id, repo }) => (repo == null ? [] : [{ workspace, id, name: repo }]));
