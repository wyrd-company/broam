import { time } from "../api/words.ts";
import { recordAudit } from "../audit/audit.ts";
import type { KynesVerifier } from "../auth/kynes.ts";
import type { ChangeSets } from "../change-sets/change-sets.ts";
import type {
  BudgetId,
  CloseAnswer,
  CloseRequest,
  EpicFinished,
  ErrorAnswer,
  FinishRequest,
  KynesAuthority,
  ThreadGrantAuthority,
  ThreadId,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { Edit, living, resolve } from "./catalog.ts";

export interface CloseError {
  readonly status: 404 | 409 | 422;
  readonly error: ErrorAnswer["error"];
}

export interface ClosingParts {
  readonly store: Store;
  readonly changeSets: ChangeSets;
  readonly kynes: KynesVerifier;
  readonly now: () => Seconds;
  /** Checks whether Broam knows `thread` in `workspace`. */
  readonly hasThread: (workspace: WorkspaceId, thread: ThreadId) => boolean;
  /** Counts running and waiting threads of an epic (for legacy 0.2 `EpicFinished` response). */
  readonly countsFor?: (budgetId: BudgetId) => { readonly running: number; readonly waiting: number };
}

const matchesThreadGrant = (budget: StoredBudget, workspace: WorkspaceId, thread: ThreadId): boolean =>
  budget.autoCloseGrant !== null && budget.autoCloseGrant.kind === "thread" && budget.autoCloseGrant.workspace === workspace && budget.autoCloseGrant.thread === thread;

/**
 * Handles `POST /v1/budgets/:budget/close` (delegated epic closure via thread grant or Kynes token,
 * staging a proposal otherwise, or returning `not-checked` when Kynes verification is unavailable).
 */
export async function closeEpic(
  parts: ClosingParts,
  workspace: WorkspaceId,
  budgetId: BudgetId,
  request: CloseRequest,
): Promise<CloseAnswer | CloseError> {
  const { store, changeSets, kynes, now, hasThread } = parts;
  if (!hasThread(workspace, request.thread)) {
    return { status: 404, error: { code: "unknown-thread", message: "Broam does not know this thread yet. Ask again in a minute." } };
  }
  const initial = living(budgetId, (id) => store.books.budget(id));
  if (initial === null) {
    return { status: 404, error: { code: "unknown-budget", message: `Broam has no budget ${budgetId}. Take its ID from show_budget.` } };
  }
  if (initial.kind !== "epic") {
    return { status: 422, error: { code: "not-an-epic", message: `${initial.name} is not an epic, so it cannot be closed here.` } };
  }
  const ref = { id: initial.id, name: initial.name };
  if (initial.status === "closed") {
    return {
      outcome: "closed",
      budget: ref,
      already: true,
      "closed-at": time(initial.closedAt ?? now()),
      "freed-share": null,
      kynes: null,
    };
  }

  // 1. Thread-bound auto-close grant takes precedence (token is not checked).
  if (matchesThreadGrant(initial, workspace, request.thread)) {
    return commitClose(store, now(), initial.id, workspace, request.thread, request.rationale, { kind: "thread-grant" }, null);
  }

  // 2. No token -> stage a closure change set.
  if (request["kynes-token"] === undefined) {
    const proposed = changeSets.propose(workspace, request.thread, {
      thread: request.thread,
      rationale: request.rationale,
      operations: [{ op: "budget.close", budget: initial.id }],
    });
    return { outcome: "proposed", budget: ref, "change-set-id": proposed["change-set"].id, kynes: null };
  }

  // 3. Verify Kynes token outside any SQLite transaction so no lock waits on the network.
  const verified = await kynes.verify({
    token: request["kynes-token"],
    workspace,
    thread: request.thread,
    budgetId: initial.id,
    budgetName: initial.name,
    closeAuthorityFrom: initial.closeAuthorityFrom,
  });

  if (verified.outcome === "unavailable") {
    return { outcome: "not-checked", budget: ref, kynes: verified.check };
  }

  if (verified.outcome === "refused") {
    const proposed = changeSets.propose(
      workspace,
      request.thread,
      {
        thread: request.thread,
        rationale: request.rationale,
        operations: [{ op: "budget.close", budget: initial.id }],
      },
      { "kynes-refused": verified.check.result },
    );
    return { outcome: "proposed", budget: ref, "change-set-id": proposed["change-set"].id, kynes: verified.check };
  }

  // 4. Token accepted: re-read inside BEGIN IMMEDIATE and verify state + close_authority_from again.
  return commitClose(
    store,
    now(),
    initial.id,
    workspace,
    request.thread,
    request.rationale,
    verified.authority,
    { issuedAt: verified.issuedAt, check: verified.check },
    () => {
      const proposed = changeSets.propose(
        workspace,
        request.thread,
        {
          thread: request.thread,
          rationale: request.rationale,
          operations: [{ op: "budget.close", budget: initial.id }],
        },
        { "kynes-refused": "issued-too-early" },
      );
      return {
        outcome: "proposed",
        budget: ref,
        "change-set-id": proposed["change-set"].id,
        kynes: {
          result: "issued-too-early",
          message: `The token was issued before an operator last reopened or converted ${initial.name}, so it gives no authority any more.`,
        },
      };
    },
  );
}

function commitClose(
  store: Store,
  at: Seconds,
  targetId: BudgetId,
  workspace: WorkspaceId,
  thread: ThreadId,
  rationale: string,
  authority: ThreadGrantAuthority | KynesAuthority,
  kynesAccepted: { readonly issuedAt: Seconds; readonly check: { readonly result: "accepted"; readonly message: string } } | null,
  onIssuedTooEarly?: () => CloseAnswer,
): CloseAnswer | CloseError {
  return store.transaction((): CloseAnswer | CloseError => {
    const current = living(targetId, (id) => store.books.budget(id));
    if (current === null || current.id !== targetId) {
      return { status: 404, error: { code: "unknown-budget", message: `Broam has no budget ${targetId}.` } };
    }
    if (current.kind !== "epic") {
      return { status: 422, error: { code: "not-an-epic", message: `${current.name} is not an epic, so it cannot be closed here.` } };
    }
    const ref = { id: current.id, name: current.name };
    if (current.status === "closed") {
      return {
        outcome: "closed",
        budget: ref,
        already: true,
        "closed-at": time(current.closedAt ?? at),
        "freed-share": null,
        kynes: null,
      };
    }
    if (authority.kind === "thread-grant" && !matchesThreadGrant(current, workspace, thread)) {
      // Grant was cleared concurrently; fall through to caller or refuse cleanly
      return { status: 409, error: { code: "change-set-changed", message: `${current.name} changed while closing; try again.` } };
    }
    if (kynesAccepted !== null && current.closeAuthorityFrom !== null && kynesAccepted.issuedAt <= current.closeAuthorityFrom) {
      if (onIssuedTooEarly !== undefined) return onIssuedTooEarly();
    }

    const freedShare = current.share;
    const beforeGrant = current.autoCloseGrant?.thread ?? null;
    new Edit(store.books, at).close(current.id);
    store.bumpDivisionRevision();
    recordAudit(store.books, {
      at,
      actor: { kind: "agent", workspace, thread, authority },
      origin: "agent",
      summary: `Closed epic ${current.name}${rationale ? `: ${rationale}` : ""}`,
      changes: [
        { target: { kind: "budget", id: current.id, name: current.name }, field: "status", before: "active", after: "closed" },
        { target: { kind: "budget", id: current.id, name: current.name }, field: "share", before: freedShare, after: 0 },
        { target: { kind: "budget", id: current.id, name: current.name }, field: "closed-at", before: null, after: time(at) },
        ...(beforeGrant !== null
          ? [{ target: { kind: "budget" as const, id: current.id, name: current.name }, field: "epic.auto-close-grant", before: beforeGrant, after: null }]
          : []),
      ],
    });
    return {
      outcome: "closed",
      budget: ref,
      already: false,
      "closed-at": time(at),
      "freed-share": freedShare,
      kynes: kynesAccepted?.check ?? null,
    };
  });
}

/**
 * Legacy 0.2 compatibility route: `POST /v1/owners/:product/:epic/finish`.
 * Acts ONLY when `budget_alias.is_direct = 1` and the target budget has `kind = "epic"`.
 * Takes no Kynes token. Closes directly when `auto_close_grant` matches; otherwise stages a proposal and returns 409 `closure-proposed`.
 */
export async function finishEpicByPath(
  parts: ClosingParts,
  workspace: WorkspaceId,
  ownerPath: string,
  request: FinishRequest,
): Promise<EpicFinished | CloseError> {
  const { store, hasThread, countsFor } = parts;
  if (!hasThread(workspace, request.thread)) {
    return { status: 404, error: { code: "unknown-thread", message: "Broam does not know this thread yet. Ask again in a minute." } };
  }
  const found = resolve(store.books, ownerPath);
  if (found === null || !found.isDirect || found.budget.kind !== "epic") {
    return {
      status: 404,
      error: {
        code: "no-epic-budget",
        message: `${ownerPath} has no budget of its own, so there is none to estimate or to close. Propose one with propose_change_set.`,
      },
    };
  }
  const result = await closeEpic(parts, workspace, found.budget.id, {
    thread: request.thread,
    rationale: `Reported finished via legacy finish_epic (${ownerPath}).`,
  });
  if ("status" in result) return result;
  if (result.outcome === "proposed") {
    return {
      status: 409,
      error: {
        code: "closure-proposed",
        message: `The closure of ${found.budget.name} is now proposed to an operator, as ${result["change-set-id"]}. Do not report it again.`,
      },
    };
  }
  if (result.outcome === "not-checked") {
    return { status: 409, error: { code: "closure-proposed", message: "The closure could not be checked." } };
  }
  const { running, waiting } = countsFor?.(found.budget.id) ?? { running: 0, waiting: 0 };
  return {
    epic: ownerPath,
    name: found.budget.name,
    finished: { at: result["closed-at"], by: "agent" },
    already: result.already,
    "put-back-at": null,
    returned: result["freed-share"] === null ? null : { share: result["freed-share"], exceptions: [] },
    "counts-in": { id: "unassigned", name: "Unassigned" },
    running,
    waiting,
  };
}
