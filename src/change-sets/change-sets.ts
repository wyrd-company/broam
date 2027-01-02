import { inParts, list } from "../api/parts.ts";
import { time, timeOrNull } from "../api/words.ts";
import { actorView, changedSince, personActor, recordAudit } from "../audit/audit.ts";
import { Refused } from "../budgets/budgets.ts";
import { CannotApply, reserveOf } from "../budgets/catalog.ts";
import { ulid } from "../budgets/ids.ts";
import { progressOf } from "../budgets/progress.ts";
import { tenth } from "../budgets/tenths.ts";
import { Stand, type Combined } from "../decisions/combined.ts";
import type {
  BudgetId,
  Caller,
  ChangeSet,
  ChangeSetApplied,
  ChangeSetApplyPayload,
  ChangeSetDecided,
  ChangeSetDismissPayload,
  ChangeSetId,
  ChangeSetList,
  ChangeSetPreviewPayload,
  ChangeSetSavePayload,
  ChangeSetSaved,
  ChangeSetTweakPayload,
  ChangeSetWithdrawPayload,
  DivisionSummary,
  Operation,
  PendingChangeSet,
  Preview,
  ProposalRequest,
  Proposed,
  ThreadFilter,
  ThreadId,
  ThreadRef,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import { attributions } from "../labels/attribution.ts";
import { WEEK, type Seconds } from "../pools/types.ts";
import type { StoredActor, StoredChangeSet } from "../store/books.ts";
import type { Person, Store } from "../store/store.ts";
import { assertAgentAllowed, executeOperations, fingerprintOf, freezeOperations, resolveThreadFilter } from "./operations.ts";

export interface ChangeSetsParts {
  readonly store: Store;
  readonly now: () => Seconds;
  /** Recomputes combined capacity & standing on the current store state (works inside rolled-back `tried` transactions too). */
  readonly combinedNow: () => Combined;
  /** Currently held threads (`workspace\nthread`) for `ThreadFilter.held`. */
  readonly heldKeys: () => ReadonlySet<string>;
  /** Called before committing an apply when `budget.create` uses `thread-group-mode: "create"`, to verify the workspace is reachable. */
  readonly createThreadGroup?: (workspace: WorkspaceId, name: string) => Promise<string>;
  /** Called after commit when `work_type.upsert` or `work_type.merge` renames a work type, to sync `turns.db`. */
  readonly onWorkTypeRenames?: (renames: readonly (readonly [string, string])[]) => void;
}

const cents = (usd: number): number => Math.round(usd * 100) / 100;

function isSamePerson(actor: StoredActor, person: Person): boolean {
  return actor.kind === "person" && actor.issuer === person.issuer && actor.subject === person.subject;
}

/** Unified staged Change Sets for both operators and agents. */
export class ChangeSets {
  readonly #parts: ChangeSetsParts;

  constructor(parts: ChangeSetsParts) {
    this.#parts = parts;
  }

  #workspaceNames(): ReadonlyMap<string, string> {
    return new Map(this.#parts.store.workspaces().map(({ id, name }) => [id, name]));
  }

  #view(cs: StoredChangeSet, divisionRevision: number, workspaceNames: ReadonlyMap<string, string>): ChangeSet {
    const { books } = this.#parts.store;
    const isPending = cs.status === "pending";
    const overtaken = isPending && divisionRevision > cs.baseRevision;
    const waitingThreads = books.subscribers(cs.id).map(({ workspace, thread }) => ({ workspace, thread }));
    return {
      id: cs.id,
      revision: cs.revision,
      status: cs.status,
      origin: cs.origin,
      author: actorView(cs.author, workspaceNames),
      rationale: cs.rationale,
      operations: cs.operations,
      fingerprint: cs.fingerprint,
      "base-revision": cs.baseRevision,
      overtaken,
      "changed-since": overtaken ? changedSince(books, cs.createdAt, 10) : [],
      "waiting-threads": waitingThreads,
      supersedes:
        cs.supersedesChangeSetId === null || cs.supersedesRevision === null
          ? null
          : { "change-set-id": cs.supersedesChangeSetId, revision: cs.supersedesRevision },
      "superseded-by": cs.supersededBy,
      "created-at": time(cs.createdAt),
      "updated-at": time(cs.updatedAt),
      "decided-at": timeOrNull(cs.decidedAt),
      "decided-by": cs.decidedBy === null ? null : actorView(cs.decidedBy, workspaceNames),
      "decision-note": cs.decisionNote,
    };
  }

  /** Returns all pending change sets for `GET /v1/budgets` (`show_budget`). Decided change sets are never included. */
  pendingForAgent(): PendingChangeSet[] {
    const { store } = this.#parts;
    const divisionRevision = store.divisionRevision();
    const names = this.#workspaceNames();
    return store.books.changeSets("pending").map((cs) => this.#view(cs, divisionRevision, names) as PendingChangeSet);
  }

  /** Lists change sets for `change-sets` people action. */
  list(status: "pending" | "decided", person: Person, caller: Caller, after?: string): ChangeSetList {
    const { store, now } = this.#parts;
    const divisionRevision = store.divisionRevision();
    const names = this.#workspaceNames();
    let rows = store.books.changeSets(status);
    if (status === "pending") {
      const ownDrafts = rows.filter((cs) => cs.origin === "operator" && isSamePerson(cs.author, person)).reverse();
      const proposals = rows.filter((cs) => cs.origin === "agent").reverse();
      rows = [...ownDrafts, ...proposals];
    }
    const items = rows.map((cs) => this.#view(cs, divisionRevision, names));
    const beside = { at: time(now()), caller, "division-revision": divisionRevision };
    return { ...beside, ...inParts({ "change-sets": list(items, ({ id }) => id) }, after, beside) };
  }

  #resolveFilter(filter: ThreadFilter): ThreadRef[] {
    const { store, now, heldKeys } = this.#parts;
    const recent = new Map<string, Seconds>();
    const sessions = store.threadSessions();
    const bySession = new Map<string, { workspace: string; thread: string }>();
    for (const s of sessions) bySession.set(`${s.workspace}\n${s.session}`, { workspace: s.workspace, thread: s.thread });
    for (const row of store.books.worked(now() - 90 * 86400)) {
      if (row.workspace === null || row.session === null) continue;
      const found = bySession.get(`${row.workspace}\n${row.session}`);
      if (found === undefined) continue;
      const key = `${found.workspace}\n${found.thread}`;
      recent.set(key, Math.max(recent.get(key) ?? 0, row.latest));
    }
    return resolveThreadFilter(store, filter, attributions(store), heldKeys(), recent);
  }

  #divisionSummary(combined: Combined, refById: ReadonlyMap<BudgetId, string> = new Map()): DivisionSummary {
    const { store, now } = this.#parts;
    const at = now();
    const stand = new Stand(combined, []);
    const allBudgets = store.books.budgets().filter((b) => b.parent === null && b.status === "active");
    const lifetime = store.lifetimeSpend();
    return {
      "total-usd": combined.capacity === null ? null : cents(combined.capacity),
      "reserve-pct": reserveOf(allBudgets),
      budgets: allBudgets.map((b) => {
        const stood = combined.budgets.get(b.id);
        const spent7d = stood?.spent ?? 0;
        const state = !stand.isOpen(b.id) ? "closed" : stand.isNarrowed(b.id) ? "narrowed" : "open";
        const etaDays =
          b.kind !== "epic"
            ? null
            : progressOf(
                {
                  isActive: b.status === "active",
                  createdAt: b.createdAt,
                  firstUse: null,
                  estimate: b.estimateUsd,
                  spent: (lifetime.get(b.id) ?? 0) + spent7d,
                  spent7d,
                  tasksTotal: b.tasksTotal,
                  tasksDone: b.tasksDone,
                  share: b.share,
                  capacity: combined.capacity,
                },
                at,
              ).etaDays;
        return {
          budget: { id: refById.get(b.id) ?? b.id, name: b.name },
          share: tenth(b.share),
          state,
          "spent-7d-usd": cents(spent7d),
          "eta-days": etaDays,
        };
      }),
    };
  }

  /** Previews a saved change set or unsaved operation list inside a rolled-back SQLite `tried(...)` transaction. */
  preview(payload: ChangeSetPreviewPayload): Preview {
    const { store, now, combinedNow } = this.#parts;
    const at = now();
    const divisionRevision = store.divisionRevision();
    let cs: StoredChangeSet | null = null;
    let rawOps: readonly Operation[];
    if ("change-set-id" in payload) {
      cs = store.books.changeSet(payload["change-set-id"]);
      if (cs === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
      rawOps = cs.operations;
    } else {
      rawOps = payload.operations;
    }
    const frozenOps = freezeOperations(rawOps, (f) => this.#resolveFilter(f));

    return store.tried(() => {
      const beforeCombined = combinedNow();
      const beforeAttr = attributions(store);
      const beforeSummary = this.#divisionSummary(beforeCombined);
      const threads = store.threads();
      const beforeByThread = new Map(threads.map((t) => [`${t.workspace}\n${t.id}`, beforeAttr.of(t.workspace, t.id).budget]));
      const spend7dByThread = new Map<string, number>();
      const sessionToThread = new Map<string, string>();
      for (const s of store.threadSessions()) sessionToThread.set(`${s.workspace}\n${s.session}`, `${s.workspace}\n${s.thread}`);
      for (const w of store.books.worked(at - WEEK)) {
        if (w.workspace === null || w.session === null) continue;
        const tKey = sessionToThread.get(`${w.workspace}\n${w.session}`);
        if (tKey !== undefined) spend7dByThread.set(tKey, (spend7dByThread.get(tKey) ?? 0) + w.usd);
      }

      const exec = executeOperations(
        {
          store,
          now: at,
          changeSetId: cs?.id ?? "cs_preview",
          attributions: beforeAttr,
        },
        frozenOps,
      );

      const refById = new Map<BudgetId, string>();
      for (const [ref, id] of exec.createdIds) refById.set(id, ref);

      const afterCombined = combinedNow();
      const afterAttr = attributions(store);
      const afterSummary = this.#divisionSummary(afterCombined, refById);

      // Compute threads-moved summary
      const movedMap = new Map<string, { from: { id: string; name: string }; to: { id: string; name: string }; threads: number; spent: number }>();
      for (const t of threads) {
        const key = `${t.workspace}\n${t.id}`;
        const fromB = beforeByThread.get(key)!;
        const toB = afterAttr.of(t.workspace, t.id).budget;
        if (fromB.id === toB.id) continue;
        const toId = refById.get(toB.id) ?? toB.id;
        const pairKey = `${fromB.id}\n${toId}`;
        const entry = movedMap.get(pairKey) ?? {
          from: { id: fromB.id, name: fromB.name },
          to: { id: toId, name: toB.name },
          threads: 0,
          spent: 0,
        };
        entry.threads += 1;
        entry.spent += spend7dByThread.get(key) ?? 0;
        movedMap.set(pairKey, entry);
      }

      return {
        "change-set-id": cs?.id ?? null,
        "cs-revision": cs?.revision ?? null,
        "division-revision": divisionRevision,
        overtaken: cs !== null && cs.status === "pending" && divisionRevision > cs.baseRevision,
        operations: frozenOps,
        changes: exec.changes.map((c) => ({
          ...c,
          target: { ...c.target, id: c.target.id !== null && refById.has(c.target.id) ? null : c.target.id },
        })),
        before: beforeSummary,
        after: afterSummary,
        "threads-moved": [...movedMap.values()].map(({ from, to, threads: count, spent }) => ({
          from,
          to,
          threads: count,
          "spent-7d-usd": cents(spent),
        })),
        reservations: [],
      };
    });
  }

  /** Stages, edits, or deduplicates an agent proposal (`POST /v1/change-sets`). */
  propose(
    workspace: WorkspaceId,
    thread: ThreadId,
    request: ProposalRequest,
    extraActor?: Pick<Extract<StoredActor, { kind: "agent" }>, "kynes-refused">,
  ): Proposed {
    const { store, now } = this.#parts;
    assertAgentAllowed(request.operations);

    // Validate atomically via rolled-back preview before persisting anything.
    const previewResult = this.preview({ operations: request.operations });
    const at = now();
    const fingerprint = fingerprintOf(request.operations);
    const names = this.#workspaceNames();

    if (request["change-set-id"] !== undefined) {
      const existing = store.books.changeSet(request["change-set-id"]);
      if (existing === null) throw new Refused("not-found", `There is no change set ${request["change-set-id"]}.`);
      if (existing.origin !== "agent" || existing.workspace !== workspace || existing.thread !== thread) {
        throw new Refused("not-your-change-set", "Another thread made this change set. Propose what you need in one of your own.");
      }
      if (existing.status !== "pending") {
        throw new Refused("change-set-decided", `This change set was already ${existing.status}.`);
      }
      const nextRev = existing.revision + 1;
      store.transaction(() => {
        store.books.updateChangeSet(existing.id, {
          revision: nextRev,
          fingerprint,
          rationale: request.rationale,
          operations: request.operations,
          updatedAt: at,
        });
        store.books.markOtherSubscribersNotice(existing.id, { workspace, thread }, "revised", at);
      });
      const updated = store.books.changeSet(existing.id)!;
      const divisionRevision = store.divisionRevision();
      return {
        "change-set": this.#view(updated, divisionRevision, names) as PendingChangeSet,
        joined: false,
        preview: { ...previewResult, "change-set-id": updated.id, "cs-revision": updated.revision },
      };
    }

    // Fingerprint deduplication among pending agent proposals.
    const duplicate = store.books.pendingByFingerprint(fingerprint);
    if (duplicate !== null) {
      store.books.addSubscriber(duplicate.id, workspace, thread);
      const divisionRevision = store.divisionRevision();
      return {
        "change-set": this.#view(duplicate, divisionRevision, names) as PendingChangeSet,
        joined: true,
        preview: { ...previewResult, "change-set-id": duplicate.id, "cs-revision": duplicate.revision },
      };
    }

    const id: ChangeSetId = `cs_${ulid(at)}`;
    const divisionRevision = store.divisionRevision();
    const author: StoredActor = {
      kind: "agent",
      workspace,
      thread,
      authority: null,
      ...(extraActor?.["kynes-refused"] === undefined ? {} : { "kynes-refused": extraActor["kynes-refused"] }),
    };
    const stored: StoredChangeSet = {
      id,
      revision: 1,
      fingerprint,
      status: "pending",
      origin: "agent",
      author,
      workspace,
      thread,
      baseRevision: divisionRevision,
      supersedesChangeSetId: null,
      supersedesRevision: null,
      supersededBy: null,
      rationale: request.rationale,
      operations: request.operations,
      createdAt: at,
      updatedAt: at,
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
    };
    store.transaction(() => {
      store.books.addChangeSet(stored);
      store.books.addSubscriber(id, workspace, thread);
    });
    return {
      "change-set": this.#view(stored, divisionRevision, names) as PendingChangeSet,
      joined: false,
      preview: { ...previewResult, "change-set-id": id, "cs-revision": 1 },
    };
  }

  /** Withdraws an agent's own still-pending proposal (`DELETE /v1/change-sets/:id`). */
  withdrawAgent(workspace: WorkspaceId, thread: ThreadId, id: ChangeSetId): void {
    const { store, now } = this.#parts;
    const existing = store.books.changeSet(id);
    if (existing === null) throw new Refused("not-found", `There is no change set ${id}.`);
    if (existing.origin !== "agent" || existing.workspace !== workspace || existing.thread !== thread) {
      throw new Refused("not-your-change-set", "Another thread made this change set, so only that thread can take it back.");
    }
    if (existing.status === "withdrawn") return;
    if (existing.status !== "pending") {
      throw new Refused("change-set-decided", `This change set was already ${existing.status}.`);
    }
    const at = now();
    store.transaction(() => {
      store.books.updateChangeSet(id, { status: "withdrawn", updatedAt: at, decidedAt: at });
      store.books.deleteSubscriber(id, workspace, thread);
      store.books.markOtherSubscribersNotice(id, { workspace, thread }, "withdrawn", at);
    });
  }

  /** Saves or updates an operator-authored draft (`change-set.save`). */
  saveDraft(person: Person, payload: ChangeSetSavePayload): ChangeSetSaved {
    const { store, now } = this.#parts;
    const at = now();
    const frozenOps = freezeOperations(payload.operations, (f) => this.#resolveFilter(f));
    const fingerprint = fingerprintOf(frozenOps);
    const names = this.#workspaceNames();

    if (payload["change-set-id"] !== undefined) {
      const existing = store.books.changeSet(payload["change-set-id"]);
      if (existing === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
      if (existing.origin !== "operator" || !isSamePerson(existing.author, person)) {
        throw new Refused("not-your-change-set", "Only the person who made this draft can edit it.");
      }
      if (existing.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${existing.status}.`);
      if (payload["expected-cs-revision"] !== undefined && existing.revision !== payload["expected-cs-revision"]) {
        throw new Refused("change-set-changed", "This change set changed since you saw it.");
      }
      store.books.updateChangeSet(existing.id, {
        revision: existing.revision + 1,
        fingerprint,
        rationale: payload.rationale ?? existing.rationale,
        operations: frozenOps,
        updatedAt: at,
      });
      const updated = store.books.changeSet(existing.id)!;
      return { "undo-until": null, "change-set": this.#view(updated, store.divisionRevision(), names) };
    }

    const id: ChangeSetId = `cs_${ulid(at)}`;
    const divisionRevision = store.divisionRevision();
    const stored: StoredChangeSet = {
      id,
      revision: 1,
      fingerprint,
      status: "pending",
      origin: "operator",
      author: personActor(person),
      workspace: null,
      thread: null,
      baseRevision: divisionRevision,
      supersedesChangeSetId: null,
      supersedesRevision: null,
      supersededBy: null,
      rationale: payload.rationale ?? "",
      operations: frozenOps,
      createdAt: at,
      updatedAt: at,
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
    };
    store.books.addChangeSet(stored);
    return { "undo-until": null, "change-set": this.#view(stored, divisionRevision, names) };
  }

  /** Forks a pending agent proposal into an operator draft (`change-set.tweak`). */
  tweak(person: Person, payload: ChangeSetTweakPayload): ChangeSetSaved {
    const { store, now } = this.#parts;
    const proposal = store.books.changeSet(payload["change-set-id"]);
    if (proposal === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
    if (proposal.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${proposal.status}.`);
    if (proposal.revision !== payload["expected-cs-revision"]) {
      throw new Refused("change-set-changed", "This proposal changed since you saw it.");
    }
    const at = now();
    const ops = payload.operations === undefined ? proposal.operations : freezeOperations(payload.operations, (f) => this.#resolveFilter(f));
    const id: ChangeSetId = `cs_${ulid(at)}`;
    const divisionRevision = store.divisionRevision();
    const stored: StoredChangeSet = {
      id,
      revision: 1,
      fingerprint: fingerprintOf(ops),
      status: "pending",
      origin: "operator",
      author: personActor(person),
      workspace: null,
      thread: null,
      baseRevision: divisionRevision,
      supersedesChangeSetId: proposal.id,
      supersedesRevision: proposal.revision,
      supersededBy: null,
      rationale: proposal.rationale,
      operations: ops,
      createdAt: at,
      updatedAt: at,
      decidedAt: null,
      decidedBy: null,
      decisionNote: null,
    };
    store.books.addChangeSet(stored);
    return { "undo-until": null, "change-set": this.#view(stored, divisionRevision, this.#workspaceNames()) };
  }

  /** Applies a pending change set atomically (`change-set.apply`). */
  async apply(person: Person, payload: ChangeSetApplyPayload): Promise<ChangeSetApplied> {
    const { store, now, createThreadGroup, onWorkTypeRenames } = this.#parts;
    const pre = store.books.changeSet(payload["change-set-id"]);
    if (pre === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
    if (pre.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${pre.status}.`);
    if (pre.revision !== payload["expected-cs-revision"]) throw new Refused("change-set-changed", "This change set changed since you saw it.");
    if (store.divisionRevision() !== payload["expected-division-revision"]) throw new Refused("division-changed", "Budgets changed since you previewed this.");

    // Create any requested T3 Code thread groups before opening the SQLite write lock.
    const createdGroups = new Map<number, string>();
    for (let i = 0; i < pre.operations.length; i++) {
      const op = pre.operations[i]!;
      if (op.op === "budget.create" && op["thread-group-mode"] === "create") {
        if (op.workspace === undefined) throw new CannotApply(["budget.create with thread-group-mode 'create' requires workspace"]);
        if (!store.isJoined(op.workspace)) throw new CannotApply([`Workspace ${op.workspace} has not joined Broam`]);
        if (createThreadGroup !== undefined) {
          createdGroups.set(i, await createThreadGroup(op.workspace, op.name));
        } else {
          createdGroups.set(i, `grp_${ulid(now())}`);
        }
      }
    }

    const at = now();
    const actor = personActor(person);
    let workTypeRenames: readonly (readonly [string, string])[] = [];
    const { applied, divisionRevision } = store.transaction(() => {
      const cs = store.books.changeSet(payload["change-set-id"]);
      if (cs === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
      if (cs.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${cs.status}.`);
      if (cs.revision !== payload["expected-cs-revision"]) throw new Refused("change-set-changed", "This change set changed since you saw it.");
      if (store.divisionRevision() !== payload["expected-division-revision"]) throw new Refused("division-changed", "Budgets changed since you previewed this.");
      if (cs.origin === "operator" && !isSamePerson(cs.author, person)) {
        throw new Refused("not-your-change-set", "Only the person who made this draft can apply it.");
      }

      // Atomically verify superseded proposal if this is an operator Tweak draft.
      let superseded: StoredChangeSet | null = null;
      if (cs.supersedesChangeSetId !== null) {
        superseded = store.books.changeSet(cs.supersedesChangeSetId);
        if (superseded === null || superseded.status !== "pending" || superseded.revision !== cs.supersedesRevision) {
          throw new Refused("change-set-changed", "The proposal this draft was made from changed since you tweaked it.");
        }
      }

      const exec = executeOperations(
        {
          store,
          now: at,
          changeSetId: cs.id,
          attributions: attributions(store),
          createdGroups,
        },
        cs.operations,
      );
      workTypeRenames = exec.workTypeRenames;

      store.books.updateChangeSet(cs.id, {
        status: "applied",
        operations: exec.resolvedOperations,
        updatedAt: at,
        decidedAt: at,
        decidedBy: actor,
      });
      store.books.queueSubscribersForDecision(cs.id, at);

      if (superseded !== null) {
        store.books.updateChangeSet(superseded.id, {
          status: "applied-with-edits",
          supersededBy: cs.id,
          updatedAt: at,
          decidedAt: at,
          decidedBy: actor,
        });
        store.books.queueSubscribersForDecision(superseded.id, at);
      }

      store.bumpDivisionRevision();
      const summary =
        superseded !== null
          ? `Applied change set ${cs.id} (with edits to ${superseded.id})${cs.rationale ? `: ${cs.rationale}` : ""}`
          : `Applied change set ${cs.id}${cs.rationale ? `: ${cs.rationale}` : ""}`;
      recordAudit(store.books, {
        at,
        actor,
        origin: "operator",
        changeSet: cs.id,
        summary,
        changes: exec.changes,
      });

      return { applied: store.books.changeSet(cs.id)!, divisionRevision: store.divisionRevision() };
    });

    if (workTypeRenames.length > 0) onWorkTypeRenames?.(workTypeRenames);
    return {
      "undo-until": null,
      "division-revision": divisionRevision,
      "change-set": this.#view(applied, divisionRevision, this.#workspaceNames()),
    };
  }

  /** Dismisses a pending agent proposal (`change-set.dismiss`). */
  dismiss(person: Person, payload: ChangeSetDismissPayload): ChangeSetDecided {
    const { store, now } = this.#parts;
    const at = now();
    const actor = personActor(person);
    store.transaction(() => {
      const cs = store.books.changeSet(payload["change-set-id"]);
      if (cs === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
      if (cs.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${cs.status}.`);
      if (cs.revision !== payload["expected-cs-revision"]) throw new Refused("change-set-changed", "This change set changed since you saw it.");
      store.books.updateChangeSet(cs.id, {
        status: "dismissed",
        updatedAt: at,
        decidedAt: at,
        decidedBy: actor,
        decisionNote: payload.note ?? null,
      });
      store.books.queueSubscribersForDecision(cs.id, at);
      recordAudit(store.books, {
        at,
        actor,
        origin: "operator",
        changeSet: cs.id,
        summary: `Dismissed change set ${cs.id}${payload.note ? `: ${payload.note}` : ""}`,
        changes: [{ target: { kind: "change-set", id: cs.id, name: cs.id }, field: "status", before: "pending", after: "dismissed" }],
      });
    });
    return { "undo-until": null, "change-set-id": payload["change-set-id"] };
  }

  /** Withdraws an operator's own pending draft (`change-set.withdraw`). */
  withdrawDraft(person: Person, payload: ChangeSetWithdrawPayload): ChangeSetDecided {
    const { store, now } = this.#parts;
    const at = now();
    store.transaction(() => {
      const cs = store.books.changeSet(payload["change-set-id"]);
      if (cs === null) throw new Refused("not-found", `There is no change set ${payload["change-set-id"]}.`);
      if (cs.origin !== "operator" || !isSamePerson(cs.author, person)) {
        throw new Refused("not-your-change-set", "Only the person who made this draft can take it back.");
      }
      if (cs.status === "withdrawn") return;
      if (cs.status !== "pending") throw new Refused("change-set-decided", `This change set was already ${cs.status}.`);
      store.books.updateChangeSet(cs.id, { status: "withdrawn", updatedAt: at, decidedAt: at });
    });
    return { "undo-until": null, "change-set-id": payload["change-set-id"] };
  }
}
