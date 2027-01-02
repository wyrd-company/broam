import { createHash } from "node:crypto";

import { readyItems, type ReadyMark } from "../allowances/ready.ts";
import { CannotApply, Edit, living, problemsOf, reserveOf } from "../budgets/catalog.ts";
import { ulid } from "../budgets/ids.ts";
import { schedule } from "../budgets/schedules.ts";
import { tenth } from "../budgets/tenths.ts";
import type {
  AgentOperation,
  BudgetId,
  BudgetTarget,
  FieldChanges,
  Operation,
  ReadyItemId,
  ReservationId,
  ThreadFilter,
  ThreadRef,
} from "../interface/http-api.generated.ts";
import type { Attributions } from "../labels/attribution.ts";
import { attribute } from "../labels/declaring.ts";
import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { StoredBudget } from "../store/books.ts";
import { READY, READY_ORDER, type Store } from "../store/store.ts";
import { overCap } from "../time-reservations/overlap.ts";
import type { Reservation } from "../time-reservations/schedule.ts";
import { WorkTypeEdit, workTypeNames } from "../work-types/work-types.ts";

/** Refusal when an agent attempts a forbidden operation or field. */
export class OperationNotAllowed extends Error {
  readonly code = "operation-not-allowed" as const;
  constructor(message: string) {
    super(message);
  }
}

const AGENT_ALLOWED_OPS: ReadonlySet<Operation["op"]> = new Set([
  "budget.create",
  "budget.update",
  "budget.close",
  "share.schedule",
  "sub_slice.upsert",
  "sub_slice.delete",
  "work_type.upsert",
  "thread.reattribute",
  "reservation.upsert",
  "reservation.delete",
]);

/** Enforces the agent allow-list strictly (403 `operation-not-allowed` on forbidden ops or fields). */
export function assertAgentAllowed(operations: readonly Operation[]): asserts operations is readonly AgentOperation[] {
  for (let index = 0; index < operations.length; index++) {
    const op = operations[index] as Operation & Record<string, unknown>;
    if (!AGENT_ALLOWED_OPS.has(op.op)) {
      throw new OperationNotAllowed(`Only an operator can run ${op.op}, so an agent cannot propose it.`);
    }
    if (op.op === "budget.create") {
      if (op["auto-close-grant"] !== undefined) {
        throw new OperationNotAllowed(`Only an operator can set auto-close-grant. Leave it out of operation ${index + 1}.`);
      }
    } else if (op.op === "budget.update") {
      for (const forbidden of ["auto-close-grant", "lends", "never-borrows", "tasks-total", "tasks-done"] as const) {
        if (op[forbidden] !== undefined) {
          throw new OperationNotAllowed(`Only an operator can set ${forbidden}. Leave it out of operation ${index + 1}.`);
        }
      }
    } else if (op.op === "thread.reattribute") {
      if (op["filter"] !== undefined) {
        throw new OperationNotAllowed(`Only an operator can reattribute by filter. Name explicit threads in operation ${index + 1}.`);
      }
      if (op["expected-budget"] !== undefined) {
        throw new OperationNotAllowed(`Only an operator can set expected-budget. Leave it out of operation ${index + 1}.`);
      }
      if (!Array.isArray(op["threads"]) || op["threads"].length === 0) {
        throw new OperationNotAllowed(`Name at least one thread in operation ${index + 1}.`);
      }
    }
  }
}

/** Deterministic JSON serialization with sorted keys for canonical fingerprinting. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

/** Canonical SHA-256 fingerprint of a change set's operation list for deduplication. */
export function fingerprintOf(operations: readonly Operation[]): string {
  return createHash("sha256").update(JSON.stringify(canonical(operations))).digest("hex");
}

/** Validates an IANA timezone name so unknown zones are refused cleanly instead of throwing `RangeError` later. */
export function isValidTimeZone(tz: string): boolean {
  try {
    Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(tz);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a `ThreadFilter` against current store state into a frozen list of explicit `ThreadRef`s. */
export function resolveThreadFilter(
  store: Pick<Store, "threads" | "projects" | "books">,
  filter: ThreadFilter,
  by: Attributions,
  heldKeys: ReadonlySet<string>,
  recentUsage: ReadonlyMap<string, Seconds>,
): ThreadRef[] {
  const from = filter.from === undefined ? null : Math.floor(Date.parse(filter.from) / 1000);
  const to = filter.to === undefined ? null : Math.floor(Date.parse(filter.to) / 1000);
  const projectsByKey = new Map(store.projects().map((p) => [`${p.workspace}\n${p.id}`, p]));
  const explicitSet = filter.threads === undefined ? null : new Set(filter.threads.map(({ workspace, thread }) => `${workspace}\n${thread}`));
  const search = filter.search?.toLowerCase();

  return store.threads()
    .filter((t) => {
      const key = `${t.workspace}\n${t.id}`;
      if (explicitSet !== null && !explicitSet.has(key)) return false;
      if (filter.workspace !== undefined && t.workspace !== filter.workspace) return false;
      if (search !== undefined && !(t.title ?? "").toLowerCase().includes(search)) return false;
      if (filter["thread-group"] !== undefined && t.group !== filter["thread-group"]) return false;
      const proj = t.project === null ? undefined : projectsByKey.get(`${t.workspace}\n${t.project}`);
      if (filter.project !== undefined && t.project !== filter.project && proj?.name !== filter.project) return false;
      const repo = by.repo(t.workspace, t.id);
      if (filter.repo !== undefined && repo !== filter.repo.toLowerCase()) return false;
      const attr = by.of(t.workspace, t.id);
      if (filter.budget !== undefined && attr.budget.id !== filter.budget && attr.slice?.id !== filter.budget) return false;
      if (filter.held !== undefined && heldKeys.has(key) !== filter.held) return false;
      const facts = store.books.factsOf({ workspace: t.workspace, thread: t.id });
      if (filter.scheduled !== undefined && facts.isScheduled !== filter.scheduled) return false;
      if (from !== null || to !== null) {
        const last = recentUsage.get(key) ?? null;
        if (last === null) return false;
        if (from !== null && last < from) return false;
        if (to !== null && last >= to) return false;
      }
      return true;
    })
    .map(({ workspace, id }) => ({ workspace, thread: id }));
}

/** Replaces any `thread.reattribute` filter with its frozen explicit thread list. */
export function freezeOperations(
  operations: readonly Operation[],
  resolveFilter: (filter: ThreadFilter) => ThreadRef[],
): Operation[] {
  return operations.map((op) => {
    if (op.op !== "thread.reattribute" || op.filter === undefined) return op;
    const { filter, ...rest } = op;
    return { ...rest, threads: resolveFilter(filter) };
  });
}

export interface ExecutionContext {
  readonly store: Store;
  readonly now: Seconds;
  readonly changeSetId: string;
  readonly attributions: Attributions;
  /** Pre-created T3 Code thread group IDs keyed by operation index for `budget.create` with `thread-group-mode: "create"`. */
  readonly createdGroups?: ReadonlyMap<number, string>;
  /** Whether a budget has retained usage in `broam.db` (for `budget.delete`). */
  readonly hasRetainedUse?: (budgetId: BudgetId) => boolean;
}

export interface ExecutionResult {
  readonly changes: FieldChanges;
  /** Map from `new:<ref>` to the real created `BudgetId`. */
  readonly createdIds: ReadonlyMap<string, BudgetId>;
  /** Operations rewritten with real IDs in place of `new:<ref>` and created `thread-group`. */
  readonly resolvedOperations: readonly Operation[];
  /** Work-type renames (`[before, after]`) so `TurnStore` can update `start.work_type` after commit. */
  readonly workTypeRenames: readonly (readonly [string, string])[];
}

function resolveTarget(target: BudgetTarget, refs: ReadonlyMap<string, BudgetId>): BudgetId {
  if (target.startsWith("new:")) {
    const found = refs.get(target);
    if (found === undefined) throw new CannotApply([`No earlier operation creates ${target}`]);
    return found;
  }
  return target;
}

/**
 * Executes a change set's operation list inside an already-open SQLite transaction (either `tried(...)` for preview
 * or `transaction(...)` for commit). Validates all invariants and throws `CannotApply` on any violation.
 */
export function executeOperations(ctx: ExecutionContext, operations: readonly Operation[]): ExecutionResult {
  const { store, now, changeSetId, attributions, createdGroups = new Map(), hasRetainedUse = () => false } = ctx;
  const { books } = store;
  const edit = new Edit(books, now);
  const wtEdit = new WorkTypeEdit(books, now);
  const refs = new Map<string, BudgetId>();
  const changes: FieldChanges[number][] = [];
  const resolvedOps: Operation[] = [];
  const workTypeRenames: [string, string][] = [];

  const budgetName = (id: BudgetId | null): string => (id === null ? "Unassigned" : (books.budget(id)?.name ?? id));

  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    switch (op.op) {
      case "budget.create": {
        const groupId = op["thread-group-mode"] === "create" ? (createdGroups.get(i) ?? `grp_${ulid(now)}`) : (op["thread-group"] ?? null);
        const beforeUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        const id = edit.create({
          kind: op.kind,
          name: op.name,
          share: op.share,
          ...(op.description === undefined ? {} : { description: op.description }),
          ...(op.lends === undefined ? {} : { lends: op.lends }),
          ...(op["never-borrows"] === undefined ? {} : { neverBorrows: op["never-borrows"] }),
          ...(op.rules === undefined ? {} : { rules: op.rules }),
          ...(groupId === null ? {} : { threadGroup: groupId }),
          ...(op.outcomes === undefined ? {} : { outcomes: op.outcomes }),
          ...(op["github-url"] === undefined ? {} : { githubUrl: op["github-url"] }),
          ...(op["estimate-usd"] === undefined ? {} : { estimateUsd: op["estimate-usd"] }),
          ...(op["tasks-total"] === undefined ? {} : { tasksTotal: op["tasks-total"] }),
          ...(op["auto-close-grant"] === undefined ? {} : { autoCloseGrant: op["auto-close-grant"] }),
        });
        if (op.ref !== undefined) refs.set(`new:${op.ref}`, id);
        const afterUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        changes.push({ target: { kind: "budget", id, name: op.name }, field: "share", before: null, after: tenth(op.share) });
        if (afterUnassigned !== beforeUnassigned) {
          changes.push({ target: { kind: "budget", id: UNASSIGNED_BUDGET, name: "Unassigned" }, field: "share", before: beforeUnassigned, after: afterUnassigned });
        }
        if (op["estimate-usd"] !== undefined) {
          changes.push({ target: { kind: "budget", id, name: op.name }, field: "epic.estimate-usd", before: null, after: op["estimate-usd"] });
        }
        const { ref: _ref, ...withoutRef } = op;
        resolvedOps.push({ ...withoutRef, ...(groupId !== null ? { "thread-group": groupId } : {}) });
        break;
      }

      case "budget.update": {
        const id = resolveTarget(op.budget, refs);
        const before = living(id, (one) => books.budget(one));
        if (before === null) throw new CannotApply([`There is no budget ${id}`], "unknown-budget");
        const beforeUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        edit.update(before.id, {
          ...(op.name === undefined ? {} : { name: op.name }),
          ...(op.description === undefined ? {} : { description: op.description }),
          ...(op.share === undefined ? {} : { share: op.share }),
          ...(op.lends === undefined ? {} : { lends: op.lends }),
          ...(op["never-borrows"] === undefined ? {} : { neverBorrows: op["never-borrows"] }),
          ...(op.rules === undefined ? {} : { rules: op.rules }),
          ...(op["thread-group"] === undefined ? {} : { threadGroup: op["thread-group"] }),
          ...(op.outcomes === undefined ? {} : { outcomes: op.outcomes }),
          ...(op["github-url"] === undefined ? {} : { githubUrl: op["github-url"] }),
          ...(op["estimate-usd"] === undefined ? {} : { estimateUsd: op["estimate-usd"] }),
          ...(op["tasks-total"] === undefined ? {} : { tasksTotal: op["tasks-total"] }),
          ...(op["tasks-done"] === undefined ? {} : { tasksDone: op["tasks-done"] }),
          ...(op["auto-close-grant"] === undefined ? {} : { autoCloseGrant: op["auto-close-grant"] }),
        });
        const after = books.budget(before.id)!;
        const target = { kind: "budget" as const, id: after.id, name: after.name };
        if (before.name !== after.name) changes.push({ target, field: "name", before: before.name, after: after.name });
        if (before.share !== after.share) {
          changes.push({ target, field: "share", before: before.share, after: after.share });
          const afterUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
          if (afterUnassigned !== beforeUnassigned) {
            changes.push({ target: { kind: "budget", id: UNASSIGNED_BUDGET, name: "Unassigned" }, field: "share", before: beforeUnassigned, after: afterUnassigned });
          }
        }
        if (before.lends !== after.lends) changes.push({ target, field: "lends", before: before.lends, after: after.lends });
        if (before.neverBorrows !== after.neverBorrows) changes.push({ target, field: "never-borrows", before: before.neverBorrows, after: after.neverBorrows });
        if (before.threadGroup !== after.threadGroup) changes.push({ target, field: "thread-group", before: before.threadGroup, after: after.threadGroup });
        if (before.estimateUsd !== after.estimateUsd) changes.push({ target, field: "epic.estimate-usd", before: before.estimateUsd, after: after.estimateUsd });
        if (before.tasksTotal !== after.tasksTotal) changes.push({ target, field: "epic.tasks-total", before: before.tasksTotal, after: after.tasksTotal });
        if (before.tasksDone !== after.tasksDone) changes.push({ target, field: "epic.tasks-done", before: before.tasksDone, after: after.tasksDone });
        if (JSON.stringify(before.autoCloseGrant) !== JSON.stringify(after.autoCloseGrant)) {
          changes.push({ target, field: "epic.auto-close-grant", before: before.autoCloseGrant?.thread ?? null, after: after.autoCloseGrant?.thread ?? null });
        }
        resolvedOps.push({ ...op, budget: before.id });
        break;
      }

      case "budget.convert": {
        const id = resolveTarget(op.budget, refs);
        const before = living(id, (one) => books.budget(one));
        if (before === null) throw new CannotApply([`There is no budget ${id}`], "unknown-budget");
        edit.convert(before.id, op.to);
        if (before.kind !== op.to) {
          changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "kind", before: before.kind, after: op.to });
        }
        resolvedOps.push({ ...op, budget: before.id });
        break;
      }

      case "budget.merge": {
        const into = resolveTarget(op.into, refs);
        const from = living(op.budget, (one) => books.budget(one));
        const dest = living(into, (one) => books.budget(one));
        if (from === null) throw new CannotApply([`There is no budget ${op.budget}`], "unknown-budget");
        if (dest === null) throw new CannotApply([`There is no budget ${into}`], "unknown-budget");
        edit.merge(from.id, dest.id);
        changes.push({ target: { kind: "budget", id: from.id, name: from.name }, field: "merged-into", before: null, after: dest.id });
        changes.push({ target: { kind: "budget", id: dest.id, name: dest.name }, field: "share", before: dest.share, after: tenth(dest.share + from.share) });
        resolvedOps.push({ ...op, budget: from.id, into: dest.id });
        break;
      }

      case "budget.close": {
        const before = living(op.budget, (one) => books.budget(one));
        if (before === null) throw new CannotApply([`There is no budget ${op.budget}`], "unknown-budget");
        const beforeUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        edit.close(before.id);
        const afterUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "status", before: "active", after: "closed" });
        if (before.share !== 0) {
          changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "share", before: before.share, after: 0 });
          changes.push({ target: { kind: "budget", id: UNASSIGNED_BUDGET, name: "Unassigned" }, field: "share", before: beforeUnassigned, after: afterUnassigned });
        }
        resolvedOps.push({ ...op, budget: before.id });
        break;
      }

      case "budget.reopen": {
        const before = books.budget(op.budget);
        if (before === null) throw new CannotApply([`There is no budget ${op.budget}`], "unknown-budget");
        const beforeUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        edit.reopen(before.id, op.share);
        const afterUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "status", before: "closed", after: "active" });
        changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "share", before: 0, after: tenth(op.share) });
        if (afterUnassigned !== beforeUnassigned) {
          changes.push({ target: { kind: "budget", id: UNASSIGNED_BUDGET, name: "Unassigned" }, field: "share", before: beforeUnassigned, after: afterUnassigned });
        }
        resolvedOps.push(op);
        break;
      }

      case "budget.delete": {
        const before = books.budget(op.budget);
        if (before === null) throw new CannotApply([`There is no budget ${op.budget}`], "unknown-budget");
        edit.delete(before.id, hasRetainedUse);
        changes.push({ target: { kind: "budget", id: before.id, name: before.name }, field: "status", before: before.status, after: "deleted" });
        resolvedOps.push(op);
        break;
      }

      case "share.schedule": {
        const id = resolveTarget(op.budget, refs);
        const found = living(id, (one) => books.budget(one));
        if (found === null) throw new CannotApply([`There is no budget ${id}`], "unknown-budget");
        const isSpared = op["grandfather-spent"] ?? false;
        if (op["effective-at"] === null) {
          if (op.share === null) throw new CannotApply(["Name a share to set now"]);
          const beforeShare = found.share;
          edit.setShare(found.id, op.share, isSpared);
          changes.push({ target: { kind: "budget", id: found.id, name: found.name }, field: "share", before: beforeShare, after: tenth(op.share) });
        } else {
          const effectiveAt = Math.floor(Date.parse(op["effective-at"]) / 1000);
          if (!Number.isFinite(effectiveAt)) throw new CannotApply([`Invalid effective-at time ${op["effective-at"]}`]);
          schedule(books, { budget: found.id, share: op.share, at: effectiveAt, isSpared, changeSet: changeSetId });
          changes.push({ target: { kind: "share-schedule", id: found.id, name: found.name }, field: "share", before: found.share, after: op.share });
        }
        resolvedOps.push({ ...op, budget: found.id });
        break;
      }

      case "sub_slice.upsert": {
        const parent = resolveTarget(op.budget, refs);
        const before = op["sub-slice"] === undefined ? null : books.budget(op["sub-slice"]);
        const sliceId = edit.upsertSubSlice({
          ...(op["sub-slice"] === undefined ? {} : { id: op["sub-slice"] }),
          parent,
          name: op.name,
          share: op.share,
          rules: op.rules,
          ...(op.description === undefined ? {} : { description: op.description }),
          ...(op.priority === undefined ? {} : { priority: op.priority }),
        });
        changes.push({ target: { kind: "sub-slice", id: sliceId, name: op.name }, field: "share", before: before?.share ?? null, after: tenth(op.share) });
        resolvedOps.push({ ...op, budget: parent, "sub-slice": sliceId });
        break;
      }

      case "sub_slice.delete": {
        const before = books.budget(op["sub-slice"]);
        edit.deleteSubSlice(op["sub-slice"]);
        changes.push({ target: { kind: "sub-slice", id: op["sub-slice"], name: before?.name ?? op["sub-slice"] }, field: "status", before: "active", after: "deleted" });
        resolvedOps.push(op);
        break;
      }

      case "reserve.set": {
        const before = reserveOf(books.budgets());
        const beforeUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        edit.setReserve(op["reserve-pct"]);
        const afterUnassigned = books.budget(UNASSIGNED_BUDGET)!.share;
        changes.push({ target: { kind: "reserve", id: null, name: "Reserve" }, field: "reserve-pct", before, after: tenth(op["reserve-pct"]) });
        if (afterUnassigned !== beforeUnassigned) {
          changes.push({ target: { kind: "budget", id: UNASSIGNED_BUDGET, name: "Unassigned" }, field: "share", before: beforeUnassigned, after: afterUnassigned });
        }
        resolvedOps.push(op);
        break;
      }

      case "old_limit.end": {
        if (!books.hasOldLimit(op["work-type"])) throw new CannotApply([`There is no old limit for ${op["work-type"]}`]);
        books.endOldLimit(op["work-type"]);
        changes.push({ target: { kind: "old-limit", id: op["work-type"], name: op["work-type"] }, field: "active", before: true, after: false });
        resolvedOps.push(op);
        break;
      }

      case "ready.upsert": {
        const storedWork: ReadyMark["work"] =
          op.work.kind === "budget"
            ? { kind: "owner", owner: resolveTarget(op.work.budget, refs) }
            : op.work;
        if (storedWork.kind === "owner") {
          const b = books.budget(storedWork.owner);
          if (b === null || b.closedAt !== null) throw new CannotApply([`Budget ${storedWork.owner} is not active`]);
        }
        const current = readyItems(store);
        const existing = current.find((item) => JSON.stringify(item.work) === JSON.stringify(storedWork));
        const itemId: ReadyItemId = existing?.id ?? `ready_${ulid(now)}`;
        const mark: ReadyMark = {
          work: storedWork,
          providers: op.providers === undefined ? (existing?.providers ?? null) : (op.providers === null ? null : [...new Set(op.providers)]),
        };
        books.setSetting(READY(itemId), mark, changeSetId);
        const order = current.map((one) => one.id).filter((id) => id !== itemId);
        if (op.before !== undefined) {
          if (op.before === null) order.push(itemId);
          else {
            const idx = order.indexOf(op.before);
            if (idx === -1) throw new CannotApply([`Ready item ${op.before} is not in the order`]);
            order.splice(idx, 0, itemId);
          }
          books.setSetting(READY_ORDER, order, changeSetId);
        } else if (existing === undefined) {
          order.push(itemId);
          books.setSetting(READY_ORDER, order, changeSetId);
        }
        changes.push({ target: { kind: "ready-work", id: itemId, name: storedWork.kind === "workflow" ? storedWork.workflow : storedWork.owner }, field: "ready", before: existing !== undefined, after: true });
        resolvedOps.push(op.work.kind === "budget" ? { ...op, work: { kind: "budget", budget: storedWork.kind === "owner" ? storedWork.owner : op.work.budget } } : op);
        break;
      }

      case "ready.delete": {
        const current = readyItems(store);
        const existing = current.find((item) => item.id === op.item);
        if (existing === undefined) throw new CannotApply([`Ready item ${op.item} is not in the order`]);
        books.setSetting(READY(op.item), null, changeSetId);
        books.setSetting(READY_ORDER, current.map((one) => one.id).filter((id) => id !== op.item), changeSetId);
        changes.push({ target: { kind: "ready-work", id: op.item, name: op.item }, field: "ready", before: true, after: false });
        resolvedOps.push(op);
        break;
      }

      case "work_type.upsert": {
        const of = op["work-type"];
        wtEdit.upsert({ ...(of === undefined ? {} : { of }), name: op.name, ...(op.description === undefined ? {} : { description: op.description }) });
        if (of !== undefined && of !== op.name) workTypeRenames.push([of, op.name]);
        changes.push({ target: { kind: "work-type", id: op.name, name: op.name }, field: "name", before: of ?? null, after: op.name });
        resolvedOps.push(op);
        break;
      }

      case "work_type.merge": {
        wtEdit.merge(op["work-type"], op.into);
        workTypeRenames.push([op["work-type"], op.into]);
        changes.push({ target: { kind: "work-type", id: op["work-type"], name: op["work-type"] }, field: "merged-into", before: null, after: op.into });
        resolvedOps.push(op);
        break;
      }

      case "work_type.delete": {
        wtEdit.delete(op["work-type"]);
        changes.push({ target: { kind: "work-type", id: op["work-type"], name: op["work-type"] }, field: "archived", before: false, after: true });
        resolvedOps.push(op);
        break;
      }

      case "thread.reattribute": {
        const threads = op.threads ?? [];
        if (threads.length === 0) throw new CannotApply(["thread.reattribute must name at least one thread"]);
        const targetBudget = op.budget === null ? null : resolveTarget(op.budget, refs);
        if (targetBudget !== null) {
          const found = living(targetBudget, (one) => books.budget(one));
          if (found === null) throw new CannotApply([`There is no budget ${targetBudget}`], "unknown-budget");
          if (found.status !== "active") throw new CannotApply([`${found.name} is closed`]);
        }
        if (op["expected-budget"] !== undefined) {
          for (const ref of threads) {
            const actual = attributions.of(ref.workspace, ref.thread).budget.id;
            if (actual !== op["expected-budget"]) {
              throw new CannotApply([`Thread ${ref.thread} counts in ${budgetName(actual)} rather than ${budgetName(op["expected-budget"])}`]);
            }
          }
        }
        for (const ref of threads) {
          const beforeBudget = attributions.of(ref.workspace, ref.thread).budget;
          const known = store.thread(ref.workspace, ref.thread);
          changes.push({
            target: { kind: "thread", id: ref.thread, name: known?.title ?? ref.thread },
            field: "budget",
            before: beforeBudget.name,
            after: targetBudget === null ? null : budgetName(targetBudget),
          });
        }
        attribute(store, threads, targetBudget, changeSetId, now);
        resolvedOps.push({ ...op, budget: targetBudget });
        break;
      }

      case "reservation.upsert": {
        const budgetId = resolveTarget(op.budget, refs);
        const targetBudget = living(budgetId, (one) => books.budget(one));
        if (targetBudget === null) throw new CannotApply([`There is no budget ${budgetId}`], "unknown-budget");
        if (targetBudget.status !== "active") throw new CannotApply([`${targetBudget.name} is closed`]);
        if (!isValidTimeZone(op.tz)) throw new CannotApply([`Unknown IANA time zone "${op.tz}"`]);
        if (op["reserved-pct"] < 1 || op["reserved-pct"] > 80) throw new CannotApply([`Reserved percent for ${op.name} must be between 1 and 80`]);
        if (op["duration-min"] < 1) throw new CannotApply([`Duration for ${op.name} must be at least 1 minute`]);

        let reservation: Reservation;
        const id: ReservationId = op.reservation ?? `res_${ulid(now)}`;
        if (op.kind === "once") {
          if (op["start-at"] === undefined) throw new CannotApply([`One-off reservation ${op.name} requires start-at`]);
          const startAt = Math.floor(Date.parse(op["start-at"]) / 1000);
          if (!Number.isFinite(startAt)) throw new CannotApply([`Invalid start-at time for ${op.name}`]);
          reservation = {
            id,
            budget: targetBudget.id,
            name: op.name,
            providers: op.providers,
            reservedPct: op["reserved-pct"],
            tz: op.tz,
            durationMin: op["duration-min"],
            releaseIdleMin: op["release-idle-min"] ?? null,
            enabled: op.enabled ?? true,
            kind: "once",
            startAt,
          };
        } else {
          if (!op.days || op.days.length === 0 || op["start-local"] === undefined) {
            throw new CannotApply([`Recurring reservation ${op.name} requires days and start-local`]);
          }
          reservation = {
            id,
            budget: targetBudget.id,
            name: op.name,
            providers: op.providers,
            reservedPct: op["reserved-pct"],
            tz: op.tz,
            durationMin: op["duration-min"],
            releaseIdleMin: op["release-idle-min"] ?? null,
            enabled: op.enabled ?? true,
            kind: "recurring",
            days: op.days,
            startLocal: op["start-local"],
          };
        }
        const before = op.reservation === undefined ? null : books.reservation(op.reservation);
        books.upsertReservation(reservation, now);
        changes.push({ target: { kind: "reservation", id, name: op.name }, field: "reserved-pct", before: before?.reservedPct ?? null, after: op["reserved-pct"] });
        resolvedOps.push({ ...op, budget: targetBudget.id, reservation: id });
        break;
      }

      case "reservation.delete": {
        const before = books.reservation(op.reservation);
        if (before === null) throw new CannotApply([`There is no time reservation ${op.reservation}`]);
        books.deleteReservation(op.reservation);
        changes.push({ target: { kind: "reservation", id: op.reservation, name: before.name }, field: "enabled", before: before.enabled, after: null });
        resolvedOps.push(op);
        break;
      }
    }
  }

  // Final atomic invariant checks across all budgets, work types, and reservations.
  const budgetProblems = problemsOf(books.budgets(), workTypeNames(books));
  const overlaps = overCap(books.reservations(), now);
  const overlapProblems = overlaps.map(
    ({ provider, reservedPct, at }) =>
      `Time reservations on ${provider} overlap to ${tenth(reservedPct)}% at ${new Date(at * 1000).toISOString().replace(".000Z", "Z")}, above the 80% cap`,
  );
  const allProblems = [...budgetProblems, ...overlapProblems];
  if (allProblems.length > 0) throw new CannotApply(allProblems);

  return { changes, createdIds: refs, resolvedOperations: resolvedOps, workTypeRenames };
}
