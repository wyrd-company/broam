import type { AuditOrigin, BudgetId, ChangeSetId, FieldChanges, KnownProvider, KynesAuthority, KynesRefusal, Operation, ReservationId, Rules, ThreadGrant, ThreadGrantAuthority, ThreadId, WorkspaceId, WorkType } from "../interface/http-api.generated.ts";
import { DAY, type Limit, type Seconds } from "../pools/types.ts";
import type { Reservation } from "../time-reservations/schedule.ts";
import type { Database, Row } from "./database.ts";

// What the store keeps for budgets, types of work, what threads count for and the report of 0.3. It reads and writes rows, and
// the rules are in `budgets`, `work-types` and `labels`.

export interface StoredBudget {
  readonly id: BudgetId;
  readonly kind: "system" | "ongoing" | "epic";
  readonly status: "active" | "closed" | "merged";
  readonly name: string;
  readonly description: string;
  /** The ongoing budget that a sub-slice is in. `null` for a budget. */
  readonly parent: BudgetId | null;
  readonly priority: number;
  /** In percent of combined capacity, or of its parent for a sub-slice. */
  readonly share: number;
  readonly lends: boolean;
  readonly neverBorrows: boolean;
  readonly rules: Rules;
  readonly outcomes: string | null;
  readonly githubUrl: string | null;
  /** Its own thread group. `rules` has those that it covers beside that. */
  readonly threadGroup: string | null;
  readonly estimateUsd: number | null;
  readonly tasksTotal: number | null;
  readonly tasksDone: number | null;
  readonly autoCloseGrant: ThreadGrant | null;
  /** A Kynes token that was not issued later than this closes nothing. */
  readonly closeAuthorityFrom: Seconds | null;
  readonly mergedInto: BudgetId | null;
  readonly createdAt: Seconds;
  readonly closedAt: Seconds | null;
}
export const NO_RULES: Rules = { "work-types": [], "thread-groups": [], repos: [], projects: [], workspaces: [], operator: null };

const COLUMNS = {
  id: "id", kind: "kind", status: "status", name: "name", description: "description", parent: "parent_id", priority: "priority", share: "share", lends: "lends", neverBorrows: "never_borrows",
  rules: "rules_json", outcomes: "outcomes", githubUrl: "github_url", threadGroup: "thread_group", estimateUsd: "estimate_usd", tasksTotal: "tasks_total", tasksDone: "tasks_done",
  autoCloseGrant: "auto_close_grant", closeAuthorityFrom: "close_authority_from", mergedInto: "merged_into", createdAt: "created_at", closedAt: "closed_at",
} as const satisfies Record<keyof StoredBudget, string>;
const written = (value: StoredBudget[keyof StoredBudget]): string | number | null => (typeof value === "boolean" ? Number(value) : typeof value === "object" && value !== null ? JSON.stringify(value) : value);
function budgetOf(row: Row): StoredBudget {
  const own = Object.fromEntries(Object.entries(COLUMNS).map(([key, column]) => [key, row[column]])) as unknown as StoredBudget;
  return {
    ...own,
    lends: row["lends"] === 1,
    neverBorrows: row["never_borrows"] === 1,
    rules: { ...NO_RULES, ...(JSON.parse(row["rules_json"] as string) as Partial<Rules>) },
    autoCloseGrant: JSON.parse((row["auto_close_grant"] as string | null) ?? "null") as ThreadGrant | null,
  };
}

/** A share that is to change later. */
export interface Scheduled {
  readonly id: string;
  readonly budget: BudgetId;
  readonly share: number;
  readonly at: Seconds;
  /** Whether what was used before a cut goes on counting by the share from then. */
  readonly isSpared: boolean;
  readonly changeSet: string;
  readonly status: "pending" | "blocked";
}

/** Who did something, stored as JSON in `audit_event.actor_json` or `change_set.author_json` / `decided_by_json`. */
export type StoredActor =
  | { readonly kind: "broam" }
  | { readonly kind: "person"; readonly issuer?: string; readonly subject?: string; readonly name: string }
  | {
      readonly kind: "agent";
      readonly workspace: string;
      readonly thread: string | null;
      readonly authority: ThreadGrantAuthority | KynesAuthority | null;
      readonly "kynes-refused"?: KynesRefusal;
    };
export interface StoredEvent {
  readonly id: string;
  readonly at: Seconds;
  readonly actor: StoredActor;
  readonly origin?: AuditOrigin;
  readonly changeSet: string | null;
  readonly summary: string;
  readonly changes: FieldChanges;
}

export type StoredChangeSetStatus = "pending" | "applied" | "applied-with-edits" | "dismissed" | "withdrawn";
export interface StoredChangeSet {
  readonly id: ChangeSetId;
  readonly revision: number;
  readonly fingerprint: string;
  readonly status: StoredChangeSetStatus;
  readonly origin: "operator" | "agent";
  readonly author: StoredActor;
  readonly workspace: WorkspaceId | null;
  readonly thread: ThreadId | null;
  readonly baseRevision: number;
  readonly supersedesChangeSetId: ChangeSetId | null;
  readonly supersedesRevision: number | null;
  readonly supersededBy: ChangeSetId | null;
  readonly rationale: string;
  readonly operations: readonly Operation[];
  readonly createdAt: Seconds;
  readonly updatedAt: Seconds;
  readonly decidedAt: Seconds | null;
  readonly decidedBy: StoredActor | null;
  readonly decisionNote: string | null;
}

export interface StoredSubscriber {
  readonly changeSetId: ChangeSetId;
  readonly workspace: WorkspaceId;
  readonly thread: ThreadId;
  readonly pendingNotice: "withdrawn" | "revised" | null;
  readonly wakeAttempt: number;
  readonly notifiedAt: Seconds | null;
  readonly nextTryAt: Seconds | null;
}

export interface ManagedType {
  readonly name: WorkType;
  /** When a thread has this type, or an empty text. */
  readonly description: string;
  /** Whether the update from 0.2 took it over and nobody has looked at it since. */
  readonly reviewNeeded: boolean;
}

/** What is known of a thread. Nothing of it says which budget, but for the first two. */
export interface ThreadFacts {
  /** The budget that an operator set for it. */
  readonly pin: BudgetId | null;
  /** The budget that it declares. */
  readonly declared: BudgetId | null;
  readonly parent: ThreadId | null;
  readonly group: string | null;
  readonly repo: string | null;
  readonly project: string | null;
  /** As it was said, also when it is not on the list. */
  readonly workType: WorkType | null;
  readonly operator: string | null;
  /** Whether a workflow or a scheduled task began it. */
  readonly isScheduled: boolean;
}
type Of = { readonly workspace: WorkspaceId; readonly thread: ThreadId };
/** Where a thread is, with what was written down of that before. */
export interface Placed extends Of {
  readonly project: string;
  readonly group: string | null;
  readonly before: { readonly repo: string | null; readonly project: string | null; readonly group: string | null } | null;
}

/** What one conversation used of one provider on one day, or in one interval of a day on which a budget was closed. */
export interface StoredUse {
  /** The start of its first interval. */
  readonly first: Seconds;
  readonly workspace: WorkspaceId | null;
  readonly session: string | null;
  readonly provider: string;
  readonly usd: number;
  /** What allowances paid of it, and what of that overrides did. */
  readonly paid: number;
  readonly override: number;
}

/** What one conversation used with one model in one interval, of an account that is measured. */
export interface Spent {
  readonly interval: Seconds;
  readonly provider: KnownProvider;
  readonly workspace: WorkspaceId | null;
  readonly client: string | null;
  readonly session: string | null;
  readonly model: string | null;
  /** In US dollars, without the tokens that have no price. */
  readonly price: number;
  readonly tokens: number;
  readonly unpriced: number;
}
/** What paid for a part of that and is no budget's share and no loan. */
export interface Payment extends Pick<Spent, "interval" | "provider" | "client" | "session" | "model"> {
  /** The week that it was paid on, which is inside no other. */
  readonly window: string;
  readonly budget: BudgetId;
  readonly kind: "override" | "need" | "windfall" | "release" | "returning";
  /** The override, the question or the release, or which windfall: `expiring` or `refill`. */
  readonly allowance: string | null;
  readonly usd: number;
}
/** What was written down of an interval once it was counted. */
export interface CountedInterval {
  readonly start: Seconds;
  readonly capacity: number | null;
  readonly lent: Readonly<Record<BudgetId, number>>;
}
/** A cut of a share after which what was used before goes on counting by the larger one. */
export interface Spared {
  readonly budget: BudgetId;
  readonly at: Seconds;
  readonly share: number;
}

/** How a budget stood in some time. */
export interface WeekOfBudget {
  readonly budget: BudgetId;
  readonly name: string;
  readonly kind: StoredBudget["kind"];
  readonly share: number;
  readonly used: number;
  readonly lent: number;
  readonly borrowed: number;
  readonly expired: number;
  readonly override: number;
}
export interface WeekPart {
  readonly dimension: "repo" | "provider" | "work_type";
  /** Empty for what has none. */
  readonly key: string;
  readonly used: number;
  readonly unassigned: number;
  readonly override: number;
}
export interface StoredWeek {
  readonly capacity: number | null;
  readonly budgets: readonly WeekOfBudget[];
  readonly parts: readonly WeekPart[];
}
/** A settled week of one pool. */
export interface SettledWeek extends Limit {
  readonly start: Seconds;
  readonly end: Seconds;
  readonly used: number;
}

export class Books {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  transaction<Result>(work: () => Result): Result {
    return this.#db.transaction(work);
  }
  #has = (sql: string, ...values: (string | number)[]): boolean => this.#db.get(`SELECT 1 FROM ${sql}`, ...values) !== undefined;

  // Budgets.

  /** Every budget and sub-slice there ever was, in the order in which they were made and Unassigned last. */
  budgets(): StoredBudget[] {
    return this.#db.all("SELECT * FROM budget ORDER BY kind = 'system', created_at, rowid").map(budgetOf);
  }
  /** One by its ID, as it is: one that was merged stays itself. */
  budget(id: BudgetId): StoredBudget | null {
    const row = this.#db.get("SELECT * FROM budget WHERE id = ?", id);
    return row === undefined ? null : budgetOf(row);
  }
  /** Where a path of 0.2 leads. */
  alias(path: string): { readonly budget: BudgetId; readonly isDirect: boolean } | null {
    const row = this.#db.get("SELECT budget_id, is_direct FROM budget_alias WHERE legacy_owner = ?", path);
    return row === undefined ? null : { budget: row["budget_id"] as string, isDirect: row["is_direct"] === 1 };
  }

  /** The paths of 0.2 that are budgets of their own, and all of them with where they lead. */
  directAliases(): { readonly owner: string; readonly budget: BudgetId }[] {
    return this.#db.all("SELECT legacy_owner AS owner, budget_id AS budget FROM budget_alias WHERE is_direct = 1") as unknown as { owner: string; budget: string }[];
  }
  paths(): ReadonlyMap<string, BudgetId> {
    return new Map(this.#db.all("SELECT legacy_owner, budget_id FROM budget_alias").map(({ legacy_owner: owner, budget_id: id }) => [owner as string, id as string]));
  }
  /** The same with each that became a part of another leading to that one. */
  livingPaths(): ReadonlyMap<string, BudgetId> {
    const into = new Map(this.#db.all("SELECT id, merged_into FROM budget WHERE merged_into IS NOT NULL").map(({ id, merged_into: to }) => [id as string, to as string]));
    return new Map([...this.paths()].map(([path, id]) => {
      while (into.has(id)) id = into.get(id)!;
      return [path, id];
    }));
  }
  /** The path by which 0.2 knew a budget, or its ID when it had none. */
  pathOf(id: BudgetId): string {
    return (this.#db.get("SELECT legacy_owner AS path FROM budget_alias WHERE budget_id = ? AND is_direct = 1 ORDER BY rowid LIMIT 1", id)?.["path"] as string | undefined) ?? id;
  }
  setAlias(path: string, budget: BudgetId, isDirect: boolean): void {
    this.#db.run("INSERT INTO budget_alias VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET budget_id = excluded.budget_id, is_direct = excluded.is_direct", path, budget, Number(isDirect));
  }

  addBudget(budget: StoredBudget): void {
    const keys = Object.keys(COLUMNS) as (keyof StoredBudget)[];
    this.#db.run(`INSERT INTO budget (${keys.map((key) => COLUMNS[key]).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((key) => written(budget[key])));
  }
  /** Changes some of a budget, but never its share, which has a history. */
  setBudget(id: BudgetId, patch: Partial<Omit<StoredBudget, "id" | "share">>): void {
    for (const [key, value] of Object.entries(patch) as [keyof StoredBudget, StoredBudget[keyof StoredBudget] | undefined][]) {
      if (value !== undefined) this.#db.run(`UPDATE budget SET ${COLUMNS[key]} = ? WHERE id = ?`, written(value), id);
    }
  }
  setShare(id: BudgetId, share: number, at: Seconds): void {
    this.#db.run("UPDATE budget SET share = ? WHERE id = ?", share, id);
    this.#db.run("INSERT INTO share_history VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET share = excluded.share", id, at, share);
  }
  setSliceShare(id: BudgetId, share: number): void {
    this.#db.run("UPDATE budget SET share = ? WHERE id = ?", share, id);
  }
  /** Every share that budgets had, each from a time until the next, in their order. */
  shares(): { readonly budget: BudgetId; readonly at: Seconds; readonly share: number }[] {
    return this.#db.all("SELECT budget_id AS budget, effective_at AS at, share FROM share_history ORDER BY effective_at") as unknown as { budget: string; at: number; share: number }[];
  }
  /** The last share that a budget had before a time. */
  shareBefore(id: BudgetId, at: Seconds): number | null {
    return (this.#db.get("SELECT share FROM share_history WHERE budget_id = ? AND effective_at < ? ORDER BY effective_at DESC LIMIT 1", id, at)?.["share"] as number | undefined) ?? null;
  }
  /** Has what a budget used before a cut go on counting by the larger share. */
  spareCut({ id, budget, at, before, after }: { readonly id: string; readonly budget: BudgetId; readonly at: Seconds; readonly before: number; readonly after: number }): void {
    this.#db.run("INSERT INTO budget_grandfather VALUES (?, ?, ?, ?, ?)", id, budget, at, before, after);
  }

  spared(): Spared[] {
    return this.#db.all("SELECT budget_id AS budget, cut_at AS at, new_share AS share FROM budget_grandfather ORDER BY cut_at") as unknown as Spared[];
  }

  /** Has everything that names one budget name another, with what the first used in intervals that are deleted. */
  redirect(from: BudgetId, to: BudgetId): void {
    for (const table of ["thread_attribution", "budget_alias", "time_reservation"]) this.#db.run(`UPDATE ${table} SET budget_id = ? WHERE budget_id = ?`, to, from);
    this.#db.run("UPDATE thread_meta SET declared_budget = ? WHERE declared_budget = ?", to, from);
    this.#db.run("INSERT INTO budget_lifetime_spend SELECT ?, pre_retention_usd FROM budget_lifetime_spend WHERE budget_id = ? ON CONFLICT DO UPDATE SET pre_retention_usd = pre_retention_usd + excluded.pre_retention_usd", to, from);
    this.#db.run("DELETE FROM budget_lifetime_spend WHERE budget_id = ?", from);
  }
  hasReservation = (id: BudgetId): boolean => this.#has("time_reservation WHERE budget_id = ?", id);
  /** Whether anything that is no longer kept interval by interval counted in a budget. */
  hasHistory = (id: BudgetId): boolean =>
    this.#has("budget_lifetime_spend WHERE budget_id = ? AND pre_retention_usd > 0", id) || this.#has("weekly_snapshot WHERE budget_id = ? AND frozen = 1 AND used_usd > 0", id) || this.#has("period_charge JOIN budget_alias ON legacy_owner = owner WHERE budget_id = ?", id);
  /** Deletes a budget with everything that names it. */
  deleteBudget(id: BudgetId): void {
    this.#db.run("UPDATE thread_meta SET declared_budget = NULL WHERE declared_budget = ?", id);
    for (const table of ["thread_attribution", "budget_alias", "budget_lifetime_spend", "budget_grandfather", "share_schedule", "share_history", "weekly_snapshot"]) this.#db.run(`DELETE FROM ${table} WHERE budget_id = ?`, id);
    this.#db.run("DELETE FROM budget WHERE id = ?", id);
  }

  /** The shares that are to change, the next one first. */
  scheduled(): Scheduled[] {
    return this.#db.all("SELECT id, budget_id AS budget, target_share AS share, effective_at AS at, grandfather_spent, change_set_id AS changeSet, status FROM share_schedule WHERE status IN ('pending', 'blocked') ORDER BY effective_at, rowid")
      .map(({ grandfather_spent: spared, ...row }) => ({ ...(row as unknown as Omit<Scheduled, "isSpared">), isSpared: spared === 1 }));
  }
  addScheduled({ id, budget, share, at, isSpared, changeSet }: Omit<Scheduled, "status">): void {
    this.#db.run("INSERT INTO share_schedule (id, budget_id, target_share, effective_at, grandfather_spent, change_set_id) VALUES (?, ?, ?, ?, ?, ?)", id, budget, share, at, Number(isSpared), changeSet);
  }
  setScheduled(id: string, status: "applied" | "blocked" | "cancelled", appliedAt: Seconds | null): void {
    this.#db.run("UPDATE share_schedule SET status = ?, applied_at = ? WHERE id = ?", status, appliedAt, id);
  }

  /** Writes down what was changed, by whom and with what was there before. */
  addEvent({ id, at, actor, origin, changeSet, summary, changes }: StoredEvent): void {
    const resolvedOrigin: AuditOrigin = origin ?? (actor.kind === "person" ? "operator" : actor.kind);
    this.#db.run("INSERT INTO audit_event VALUES (?, ?, ?, ?, ?, ?, ?)", id, at, JSON.stringify(actor), resolvedOrigin, changeSet, summary, JSON.stringify(changes));
  }

  /** Reads immutable audit events, newest first. */
  auditEvents(filter: {
    readonly from?: Seconds;
    readonly to?: Seconds;
    readonly origin?: AuditOrigin;
    readonly changeSetId?: ChangeSetId;
    readonly since?: Seconds;
    readonly limit?: number;
  } = {}): (StoredEvent & { readonly origin: AuditOrigin })[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.from !== undefined) {
      clauses.push("at >= ?");
      params.push(filter.from);
    }
    if (filter.to !== undefined) {
      clauses.push("at < ?");
      params.push(filter.to);
    }
    if (filter.since !== undefined) {
      clauses.push("at > ?");
      params.push(filter.since);
    }
    if (filter.origin !== undefined) {
      clauses.push("origin = ?");
      params.push(filter.origin);
    }
    if (filter.changeSetId !== undefined) {
      clauses.push("change_set_id = ?");
      params.push(filter.changeSetId);
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    const limit = filter.limit === undefined ? "" : ` LIMIT ${Math.max(1, Math.floor(filter.limit))}`;
    return this.#db.all(`SELECT id, at, actor_json, origin, change_set_id, summary, diff_json FROM audit_event${where} ORDER BY at DESC, rowid DESC${limit}`, ...params).map((row) => ({
      id: row["id"] as string,
      at: row["at"] as number,
      actor: JSON.parse(row["actor_json"] as string) as StoredActor,
      origin: row["origin"] as AuditOrigin,
      changeSet: row["change_set_id"] as string | null,
      summary: row["summary"] as string,
      changes: JSON.parse(row["diff_json"] as string) as FieldChanges,
    }));
  }

  // Change sets and subscribers.

  #changeSetOf(row: Row): StoredChangeSet {
    return {
      id: row["id"] as string,
      revision: row["revision"] as number,
      fingerprint: row["fingerprint"] as string,
      status: (row["status"] as string).replaceAll("_", "-") as StoredChangeSetStatus,
      origin: row["origin"] as "operator" | "agent",
      author: JSON.parse(row["author_json"] as string) as StoredActor,
      workspace: row["workspace"] as string | null,
      thread: row["thread"] as string | null,
      baseRevision: row["base_revision"] as number,
      supersedesChangeSetId: row["supersedes_change_set_id"] as string | null,
      supersedesRevision: row["supersedes_revision"] as number | null,
      supersededBy: row["superseded_by"] as string | null,
      rationale: row["rationale"] as string,
      operations: JSON.parse(row["operations_json"] as string) as Operation[],
      createdAt: row["created_at"] as number,
      updatedAt: row["updated_at"] as number,
      decidedAt: row["decided_at"] as number | null,
      decidedBy: row["decided_by_json"] === null ? null : (JSON.parse(row["decided_by_json"] as string) as StoredActor),
      decisionNote: row["decision_note"] as string | null,
    };
  }

  changeSet(id: ChangeSetId): StoredChangeSet | null {
    const row = this.#db.get("SELECT * FROM change_set WHERE id = ?", id);
    return row === undefined ? null : this.#changeSetOf(row);
  }

  changeSets(status?: "pending" | "decided"): StoredChangeSet[] {
    const where = status === "pending" ? "WHERE status = 'pending'" : status === "decided" ? "WHERE status != 'pending'" : "";
    const order = status === "decided" ? "ORDER BY decided_at DESC, updated_at DESC, rowid DESC" : "ORDER BY created_at DESC, rowid DESC";
    return this.#db.all(`SELECT * FROM change_set ${where} ${order}`).map((row) => this.#changeSetOf(row));
  }

  pendingByFingerprint(fingerprint: string): StoredChangeSet | null {
    const row = this.#db.get("SELECT * FROM change_set WHERE status = 'pending' AND origin = 'agent' AND fingerprint = ? ORDER BY created_at ASC, rowid ASC LIMIT 1", fingerprint);
    return row === undefined ? null : this.#changeSetOf(row);
  }

  addChangeSet(cs: StoredChangeSet): void {
    this.#db.run(
      `INSERT INTO change_set (id, revision, fingerprint, status, origin, author_json, workspace, thread, base_revision, supersedes_change_set_id, supersedes_revision, superseded_by, rationale, operations_json, created_at, updated_at, decided_at, decided_by_json, decision_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      cs.id, cs.revision, cs.fingerprint, cs.status, cs.origin, JSON.stringify(cs.author), cs.workspace, cs.thread, cs.baseRevision,
      cs.supersedesChangeSetId, cs.supersedesRevision, cs.supersededBy, cs.rationale, JSON.stringify(cs.operations),
      cs.createdAt, cs.updatedAt, cs.decidedAt, cs.decidedBy === null ? null : JSON.stringify(cs.decidedBy), cs.decisionNote,
    );
  }

  updateChangeSet(id: ChangeSetId, patch: Partial<Pick<StoredChangeSet, "revision" | "fingerprint" | "status" | "supersededBy" | "rationale" | "operations" | "updatedAt" | "decidedAt" | "decidedBy" | "decisionNote">>): void {
    const map: Record<string, unknown> = {
      ...(patch.revision === undefined ? {} : { revision: patch.revision }),
      ...(patch.fingerprint === undefined ? {} : { fingerprint: patch.fingerprint }),
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.supersededBy === undefined ? {} : { superseded_by: patch.supersededBy }),
      ...(patch.rationale === undefined ? {} : { rationale: patch.rationale }),
      ...(patch.operations === undefined ? {} : { operations_json: JSON.stringify(patch.operations) }),
      ...(patch.updatedAt === undefined ? {} : { updated_at: patch.updatedAt }),
      ...(patch.decidedAt === undefined ? {} : { decided_at: patch.decidedAt }),
      ...(patch.decidedBy === undefined ? {} : { decided_by_json: patch.decidedBy === null ? null : JSON.stringify(patch.decidedBy) }),
      ...(patch.decisionNote === undefined ? {} : { decision_note: patch.decisionNote }),
    };
    for (const [col, val] of Object.entries(map)) this.#db.run(`UPDATE change_set SET ${col} = ? WHERE id = ?`, val as string | number | null, id);
  }

  subscribers(changeSetId: ChangeSetId): StoredSubscriber[] {
    return this.#db.all("SELECT * FROM change_set_subscriber WHERE change_set_id = ? ORDER BY rowid", changeSetId).map((row) => ({
      changeSetId: row["change_set_id"] as string,
      workspace: row["workspace"] as string,
      thread: row["thread"] as string,
      pendingNotice: row["pending_notice"] as "withdrawn" | "revised" | null,
      wakeAttempt: row["wake_attempt"] as number,
      notifiedAt: row["notified_at"] as number | null,
      nextTryAt: row["next_try_at"] as number | null,
    }));
  }

  addSubscriber(changeSetId: ChangeSetId, workspace: WorkspaceId, thread: ThreadId): void {
    this.#db.run("INSERT INTO change_set_subscriber (change_set_id, workspace, thread) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", changeSetId, workspace, thread);
  }

  /** Marks other subscribers with a pending notice ('withdrawn' or 'revised') so they are woken and only removed once delivered. */
  markOtherSubscribersNotice(changeSetId: ChangeSetId, exclude: { readonly workspace: WorkspaceId; readonly thread: ThreadId }, notice: "withdrawn" | "revised", now: Seconds): void {
    this.#db.run(
      "UPDATE change_set_subscriber SET pending_notice = ?, wake_attempt = 0, notified_at = NULL, next_try_at = ? WHERE change_set_id = ? AND NOT (workspace = ? AND thread = ?)",
      notice, now, changeSetId, exclude.workspace, exclude.thread,
    );
  }

  /** Schedules all subscribers of a decided change set for immediate wakeup delivery. */
  queueSubscribersForDecision(changeSetId: ChangeSetId, now: Seconds): void {
    this.#db.run("UPDATE change_set_subscriber SET pending_notice = NULL, wake_attempt = 0, notified_at = NULL, next_try_at = ? WHERE change_set_id = ?", now, changeSetId);
  }

  /** Returns all subscribers that have a due wakeup (either a decided change set or a pending_notice) and have not yet been delivered. */
  dueSubscribers(now: Seconds): (StoredSubscriber & { readonly changeSetStatus: StoredChangeSetStatus })[] {
    return this.#db.all(
      `SELECT s.*, c.status AS cs_status FROM change_set_subscriber s JOIN change_set c ON c.id = s.change_set_id
       WHERE s.notified_at IS NULL AND (s.pending_notice IS NOT NULL OR c.status != 'pending') AND (s.next_try_at IS NULL OR s.next_try_at <= ?)
       ORDER BY coalesce(s.next_try_at, 0), s.rowid`,
      now,
    ).map((row) => ({
      changeSetId: row["change_set_id"] as string,
      workspace: row["workspace"] as string,
      thread: row["thread"] as string,
      pendingNotice: row["pending_notice"] as "withdrawn" | "revised" | null,
      wakeAttempt: row["wake_attempt"] as number,
      notifiedAt: row["notified_at"] as number | null,
      nextTryAt: row["next_try_at"] as number | null,
      changeSetStatus: (row["cs_status"] as string).replaceAll("_", "-") as StoredChangeSetStatus,
    }));
  }

  updateSubscriberRetry(changeSetId: ChangeSetId, workspace: WorkspaceId, thread: ThreadId, wakeAttempt: number, nextTryAt: Seconds): void {
    this.#db.run("UPDATE change_set_subscriber SET wake_attempt = ?, next_try_at = ? WHERE change_set_id = ? AND workspace = ? AND thread = ?", wakeAttempt, nextTryAt, changeSetId, workspace, thread);
  }

  clearSubscriberNotice(changeSetId: ChangeSetId, workspace: WorkspaceId, thread: ThreadId): void {
    this.#db.run("UPDATE change_set_subscriber SET pending_notice = NULL, wake_attempt = 0, next_try_at = NULL WHERE change_set_id = ? AND workspace = ? AND thread = ?", changeSetId, workspace, thread);
  }

  markSubscriberNotified(changeSetId: ChangeSetId, workspace: WorkspaceId, thread: ThreadId, at: Seconds): void {
    this.#db.run("UPDATE change_set_subscriber SET pending_notice = NULL, notified_at = ?, next_try_at = NULL WHERE change_set_id = ? AND workspace = ? AND thread = ?", at, changeSetId, workspace, thread);
  }

  deleteSubscriber(changeSetId: ChangeSetId, workspace: WorkspaceId, thread: ThreadId): void {
    this.#db.run("DELETE FROM change_set_subscriber WHERE change_set_id = ? AND workspace = ? AND thread = ?", changeSetId, workspace, thread);
  }

  // What was used of combined capacity.

  /** What the accounts that are measured were used for in intervals from one time until another. */
  spent(from: Seconds, until: Seconds): Spent[] {
    return this.#db.all(
      `SELECT start AS interval, usage.provider, workspace, client, session, model, sum(price) AS price, sum(tokens) AS tokens, sum(unpriced_tokens) AS unpriced
       FROM account JOIN usage ON usage.provider = account.provider AND usage.account IN (account.id, '') WHERE start >= ? AND start < ? GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1`,
      from, until,
    ) as unknown as Spent[];
  }
  payments(from: Seconds): Payment[] {
    return this.#db.all("SELECT interval, provider, window, client, session, model, budget_id AS budget, kind, allowance, usd FROM paid WHERE usd IS NOT NULL AND interval >= ?", from) as unknown as Payment[];
  }
  /** What each override and release has paid in all, by its kind and ID. */
  paidBy(kind: "override" | "release"): ReadonlyMap<string, number> {
    return new Map(this.#db.all("SELECT allowance, sum(usd) AS usd FROM paid WHERE kind = ? AND usd IS NOT NULL GROUP BY 1", kind).map(({ allowance, usd }) => [allowance as string, usd as number]));
  }
  /** The last interval of which an allowance paid something, also before combined capacity was counted. */
  lastPaid(): Seconds | null {
    return this.#db.get("SELECT max(interval) AS interval FROM paid")!["interval"] as number | null;
  }
  /** What each conversation used with each model since a time, in US dollars, and its last interval. */
  worked(from: Seconds): (Pick<Spent, "workspace" | "session" | "model"> & { readonly usd: number; readonly latest: Seconds })[] {
    return this.#db.all(
      `SELECT workspace, session, model, sum(price + unpriced_tokens * coalesce(average, 0)) AS usd, max(start) AS latest
       FROM usage LEFT JOIN (SELECT provider AS of, sum(price) / nullif(sum(tokens - unpriced_tokens), 0) AS average FROM usage GROUP BY provider) ON of = usage.provider
       WHERE start >= ? AND session IS NOT NULL GROUP BY 1, 2, 3`, from) as unknown as (Pick<Spent, "workspace" | "session" | "model"> & { usd: number; latest: number })[];
  }
  countedIntervals(from: Seconds): CountedInterval[] {
    return this.#db.all("SELECT start, capacity_usd AS capacity, lent_json FROM combined_interval WHERE start >= ? ORDER BY start", from).map(({ lent_json: lent, ...row }) => ({ ...(row as unknown as Omit<CountedInterval, "lent">), lent: JSON.parse(lent as string) as CountedInterval["lent"] }));
  }
  lastCounted(): Seconds | null {
    return this.#db.get("SELECT max(start) AS start FROM combined_interval")!["start"] as number | null;
  }
  keepInterval({ start, capacity, lent }: CountedInterval): void {
    this.#db.run("INSERT INTO combined_interval VALUES (?, ?, ?)", start, capacity, JSON.stringify(lent));
  }
  /** When each week of a limit ended that did so since a time and is settled, with when it was to end. */
  endsOf({ provider, account, window }: Pick<Limit, "provider" | "account" | "window">, since: Seconds): { readonly end: Seconds; readonly resetsAt: Seconds }[] {
    return this.#db.all("SELECT end, resets_at AS resetsAt FROM period WHERE provider = ? AND account = ? AND window = ? AND end >= ? ORDER BY end", provider, account, window, since) as unknown as { end: number; resetsAt: number }[];
  }

  reservations(): Reservation[] {
    return this.#db.all("SELECT * FROM time_reservation ORDER BY created_at, rowid").map((row) => ({
      id: row["id"] as string, budget: row["budget_id"] as string, name: row["name"] as string, providers: JSON.parse(row["providers_json"] as string) as Reservation["providers"], reservedPct: row["reserved_pct"] as number,
      tz: row["tz"] as string, durationMin: row["duration_min"] as number, releaseIdleMin: row["release_idle_min"] as number | null, enabled: row["enabled"] === 1,
      ...(row["kind"] === "once" ? { kind: "once", startAt: row["start_at"] as number } : { kind: "recurring", days: JSON.parse(row["days_json"] as string) as number[], startLocal: row["start_local"] as string }),
    }));
  }

  reservation(id: ReservationId): Reservation | null {
    const row = this.#db.get("SELECT * FROM time_reservation WHERE id = ?", id);
    if (row === undefined) return null;
    return {
      id: row["id"] as string, budget: row["budget_id"] as string, name: row["name"] as string, providers: JSON.parse(row["providers_json"] as string) as Reservation["providers"], reservedPct: row["reserved_pct"] as number,
      tz: row["tz"] as string, durationMin: row["duration_min"] as number, releaseIdleMin: row["release_idle_min"] as number | null, enabled: row["enabled"] === 1,
      ...(row["kind"] === "once" ? { kind: "once", startAt: row["start_at"] as number } : { kind: "recurring", days: JSON.parse(row["days_json"] as string) as number[], startLocal: row["start_local"] as string }),
    };
  }

  upsertReservation(reservation: Reservation, at: Seconds): void {
    this.#db.run(
      `INSERT INTO time_reservation (id, budget_id, name, providers_json, reserved_pct, kind, tz, days_json, start_local, start_at, duration_min, release_idle_min, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         budget_id = excluded.budget_id, name = excluded.name, providers_json = excluded.providers_json, reserved_pct = excluded.reserved_pct,
         kind = excluded.kind, tz = excluded.tz, days_json = excluded.days_json, start_local = excluded.start_local, start_at = excluded.start_at,
         duration_min = excluded.duration_min, release_idle_min = excluded.release_idle_min, enabled = excluded.enabled`,
      reservation.id, reservation.budget, reservation.name, JSON.stringify(reservation.providers), reservation.reservedPct, reservation.kind, reservation.tz,
      reservation.kind === "recurring" ? JSON.stringify(reservation.days) : null,
      reservation.kind === "recurring" ? reservation.startLocal : null,
      reservation.kind === "once" ? reservation.startAt : null,
      reservation.durationMin, reservation.releaseIdleMin, Number(reservation.enabled), at,
    );
  }

  deleteReservation(id: ReservationId): void {
    this.#db.run("DELETE FROM time_reservation WHERE id = ?", id);
  }

  // Types of work.

  workTypes(): ManagedType[] {
    return this.#db.all("SELECT name, description, review_needed AS needed FROM work_type WHERE archived_at IS NULL ORDER BY name").map(({ name, description, needed }) => ({ name: name as string, description: description as string, reviewNeeded: needed === 1 }));
  }
  /** Puts a type on the list, also one that was on it before. */
  addWorkType(id: string, name: WorkType, description: string, at: Seconds): void {
    this.#db.run("INSERT INTO work_type (id, name, description, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET description = excluded.description, review_needed = 0, archived_at = NULL", id, name, description, at);
  }
  /** Changes one. A name that is off the list is free for it. */
  setWorkType(of: WorkType, name: WorkType, description: string | null): void {
    this.#db.run("DELETE FROM work_type WHERE name = ? AND archived_at IS NOT NULL", name);
    this.#db.run("UPDATE work_type SET name = ?, description = coalesce(?, description), review_needed = 0 WHERE name = ?", name, description, of);
  }
  archiveWorkType(name: WorkType, at: Seconds): void {
    this.#db.run("UPDATE work_type SET archived_at = ?, review_needed = 0 WHERE name = ?", at, name);
  }
  /** Gives every thread that is said to have a type another one. */
  relabel(before: WorkType, after: WorkType): void {
    this.#db.run("UPDATE label_event SET value = ? WHERE kind = 'said' AND part = 'work-type' AND value = ?", after, before);
  }
  /** Whether a limit from 0.1 holds for a type, on all pools or on one. */
  hasOldLimit = (name: WorkType): boolean => this.#has("setting WHERE value IS NOT NULL AND (name = ?1 OR substr(name, 1, length(?1) + 1) = ?1 || '@')", `share:cap:${name}`);
  renameOldLimit(before: WorkType, after: WorkType): void {
    const oldPrefix = `share:cap:${before}`;
    const newPrefix = `share:cap:${after}`;
    this.#db.run("DELETE FROM setting WHERE value IS NULL AND (name = ?1 OR substr(name, 1, length(?1) + 1) = ?1 || '@')", newPrefix);
    this.#db.run("UPDATE setting SET name = ?2 || substr(name, length(?1) + 1) WHERE value IS NOT NULL AND (name = ?1 OR substr(name, 1, length(?1) + 1) = ?1 || '@')", oldPrefix, newPrefix);
  }
  endOldLimit(name: WorkType): void {
    const prefix = `share:cap:${name}`;
    this.#db.run("UPDATE setting SET value = NULL WHERE name = ?1 OR substr(name, 1, length(?1) + 1) = ?1 || '@'", prefix);
  }
  setSetting(name: string, value: unknown, change: string): void {
    this.#db.run("INSERT INTO setting (name, value, change) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, change = excluded.change", name, value === null ? null : JSON.stringify(value), change);
  }

  // Threads.

  /** What was said last of a part of a thread's label. */
  said({ workspace, thread }: Of, part: "work-type" | "operator"): string | null {
    return (this.#db.get("SELECT value FROM label_event WHERE workspace = ? AND thread = ? AND part = ? AND kind = 'said' AND undone_at IS NULL ORDER BY number DESC LIMIT 1", workspace, thread, part)?.["value"] as string | null | undefined) ?? null;
  }
  /** What is known of a thread, whether or not T3 Code has shown it. Its own list comes before what was written down beside it. */
  factsOf(of: Of): ThreadFacts {
    const { scheduled, ...row } = this.#db.get(
      `SELECT budget_id AS pin, declared_budget AS declared, parent, coalesce(thread_meta.repo, project.repo) AS repo, scheduled,
         iif(thread.id IS NULL, thread_meta.project, thread.project) AS project, iif(thread.id IS NULL, thread_meta.thread_group, thread.thread_group) AS "group"
       FROM (SELECT ?1 AS workspace, ?2 AS id) AS own
       LEFT JOIN thread ON thread.workspace = own.workspace AND thread.id = own.id
       LEFT JOIN thread_meta ON thread_meta.workspace = own.workspace AND thread_meta.thread = own.id
       LEFT JOIN project ON project.workspace = own.workspace AND project.id = iif(thread.id IS NULL, thread_meta.project, thread.project)
       LEFT JOIN thread_attribution ON thread_attribution.workspace = own.workspace AND thread_attribution.thread = own.id`,
      of.workspace, of.thread,
    )!;
    return { ...(row as unknown as Omit<ThreadFacts, "isScheduled" | "workType" | "operator">), isScheduled: scheduled === 1, workType: this.said(of, "work-type"), operator: this.said(of, "operator") };
  }
  /** The repository of a project, as T3 Code said last. */
  repoOfProject(workspace: WorkspaceId, project: string): string | null {
    return (this.#db.get("SELECT repo FROM project WHERE workspace = ? AND id = ?", workspace, project)?.["repo"] as string | null | undefined) ?? null;
  }
  declare({ workspace, thread }: Of, budget: BudgetId | null, at: Seconds): void {
    this.#db.run("INSERT INTO thread_meta (workspace, thread, declared_budget, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET declared_budget = excluded.declared_budget, updated_at = excluded.updated_at", workspace, thread, budget, at);
  }
  /** What was said last of whom each thread is for, or one thread, and whether a person said it. */
  saidOwners(of?: Of): (Of & { readonly owner: string | null; readonly isPerson: boolean })[] {
    return this.#db.all(
      `SELECT workspace, thread, value AS owner, json_extract(by, '$.issuer') IS NOT NULL AS person FROM label_event AS own WHERE kind = 'said' AND part = 'owner' AND undone_at IS NULL ${of === undefined ? "" : "AND workspace = ?1 AND thread = ?2"}
       AND NOT EXISTS (SELECT 1 FROM label_event AS later WHERE later.kind = 'said' AND later.part = 'owner' AND later.undone_at IS NULL AND later.workspace = own.workspace AND later.thread = own.thread AND later.number > own.number)`,
      ...(of === undefined ? [] : [of.workspace, of.thread]),
    ).map(({ person, ...row }) => ({ ...(row as unknown as Of & { owner: string | null }), isPerson: person === 1 }));
  }
  hasPin = ({ workspace, thread }: Of): boolean => this.#has("thread_attribution WHERE workspace = ? AND thread = ?", workspace, thread);
  /** The same without a change set, for what the routes of 0.2 say. */
  setPin = (of: Of, budget: BudgetId | null, at: Seconds): void => this.pin(of, budget, null, at);
  /** Keeps the budget that an operator set for a thread, or with `null` takes it away. */
  pin({ workspace, thread }: Of, budget: BudgetId | null, changeSet: string | null, at: Seconds): void {
    if (budget === null) this.#db.run("DELETE FROM thread_attribution WHERE workspace = ? AND thread = ?", workspace, thread);
    else this.#db.run("INSERT INTO thread_attribution VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET budget_id = excluded.budget_id, set_at = excluded.set_at, change_set_id = excluded.change_set_id", workspace, thread, budget, at, changeSet);
  }
  placed(): Placed[] {
    return this.#db.all('SELECT thread.workspace, id AS thread, thread.project, thread.thread_group AS "group", repo, thread_meta.project AS was_project, thread_meta.thread_group AS was_group, thread_meta.thread IS NOT NULL AS known FROM thread LEFT JOIN thread_meta ON thread_meta.workspace = thread.workspace AND thread_meta.thread = id')
      .map(({ repo, was_project: project, was_group: group, known, ...row }) => ({ ...(row as unknown as Omit<Placed, "before">), before: known === 1 ? ({ repo, project, group } as Placed["before"]) : null }));
  }
  place({ workspace, thread }: Of, { repo, project, group }: NonNullable<Placed["before"]>, at: Seconds): void {
    this.#db.run("INSERT INTO thread_meta (workspace, thread, repo, project, thread_group, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET repo = excluded.repo, project = excluded.project, thread_group = excluded.thread_group, updated_at = excluded.updated_at", workspace, thread, repo, project, group, at);
  }
  /** The threads of a workspace that ran since a time. */
  threadsSince(workspace: WorkspaceId, since: Seconds): ThreadId[] {
    return this.#db.all("SELECT id FROM thread WHERE workspace = ? AND latest_run_at >= ?", workspace, since).map(({ id }) => id as string);
  }

  // The report.

  /**
   * What was used in intervals that began at a time or after it, added up by conversation, provider and day. On the days of
   * `cuts` each interval stands by itself. A request without a price costs what the others of its provider do on average,
   * as in what is kept of deleted intervals.
   */
  uses(from: Seconds, cuts: readonly Seconds[]): StoredUse[] {
    const averages = new Map(this.#db.all("SELECT provider, sum(price) / nullif(sum(tokens - unpriced_tokens), 0) AS average FROM usage GROUP BY provider").map(({ provider, average }) => [provider, (average as number | null) ?? 0]));
    const days = JSON.stringify([...new Set(cuts.map((cut) => cut - (cut % DAY)))]);
    const stretch = (start: string): string => `iif(${start} - ${start} % ${DAY} IN (SELECT value FROM json_each(?1)), ${start}, ${start} - ${start} % ${DAY})`;
    const keyOf = (row: Row): string => JSON.stringify([row["stretch"], row["client"], row["session"], row["provider"]]);
    const paid = new Map(
      this.#db.all(`SELECT ${stretch("interval")} AS stretch, client, session, provider, sum(usd) AS usd, sum(iif(kind = 'override', usd, 0)) AS override FROM paid WHERE usd IS NOT NULL AND interval >= ?2 GROUP BY 1, 2, 3, 4`, days, from)
        .map((row) => [keyOf(row), { usd: row["usd"] as number, override: row["override"] as number }]),
    );
    return this.#db.all(`SELECT ${stretch("start")} AS stretch, min(start) AS first, workspace, client, session, provider, sum(price) AS price, sum(unpriced_tokens) AS unpriced FROM usage WHERE start >= ?2 GROUP BY 1, 3, 4, 5, 6`, days, from).map((row): StoredUse => {
      const usd = (row["price"] as number) + (row["unpriced"] as number) * averages.get(row["provider"]!)!;
      const allowed = paid.get(keyOf(row)) ?? { usd: 0, override: 0 };
      // What a percent takes is learned, so what was paid can come to a little more than the price.
      return { first: row["first"] as number, workspace: row["workspace"] as string | null, session: row["session"] as string | null, provider: row["provider"] as string, usd, paid: Math.min(allowed.usd, usd), override: Math.min(allowed.override, usd) };
    });
  }

  /** The weeks that nothing changes any more, by their Monday. */
  frozenWeeks(): ReadonlySet<Seconds> {
    return new Set(this.#db.all("SELECT DISTINCT week_start AS week FROM weekly_snapshot WHERE frozen = 1").map(({ week }) => week as number));
  }
  week(start: Seconds): StoredWeek {
    const rows = this.#db.all("SELECT budget_id AS budget, name, kind, share, capacity_usd, used_usd AS used, lent_usd AS lent, borrowed_usd AS borrowed, expired_usd AS expired, override_usd AS override FROM weekly_snapshot WHERE week_start = ?", start);
    return {
      capacity: (rows[0]?.["capacity_usd"] as number | null | undefined) ?? null,
      budgets: rows.map(({ capacity_usd: _, ...row }) => row as unknown as WeekOfBudget),
      parts: this.#db.all("SELECT dimension, key, used_usd AS used, unassigned_usd AS unassigned, override_usd AS override FROM weekly_breakdown WHERE week_start = ?", start) as unknown as WeekPart[],
    };
  }
  /** Puts a week in the place of what was written down of it. */
  setWeek(start: Seconds, { capacity, budgets, parts }: StoredWeek): void {
    for (const table of ["weekly_snapshot", "weekly_breakdown"]) this.#db.run(`DELETE FROM ${table} WHERE week_start = ? AND frozen = 0`, start);
    for (const { budget, name, kind, share, used, lent, borrowed, expired, override } of budgets) this.#db.run("INSERT INTO weekly_snapshot VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)", start, budget, name, kind, share, capacity, used, lent, borrowed, expired, override);
    for (const { dimension, key, used, unassigned, override } of parts) this.#db.run("INSERT INTO weekly_breakdown VALUES (?, ?, ?, ?, ?, ?, 0)", start, dimension, key, used, unassigned, override);
  }

  /** The settled weeks of single pools that were in some time at least in part and ended by `until`, the newest first. */
  settledWeeks(from: Seconds, to: Seconds, until: Seconds): SettledWeek[] {
    return this.#db.all("SELECT provider, account, window, length, period.start, period.end, period.used FROM period LEFT JOIN usage_limit USING (provider, account, window) WHERE resets_at - start > ? AND end > ? AND start < ? AND end <= ? ORDER BY end DESC, provider, window", DAY, from, to, until) as unknown as SettledWeek[];
  }
}
