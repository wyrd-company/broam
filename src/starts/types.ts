import type { ErrorAnswer, KnownProvider, Owner, PoolId, StartId, WorkType } from "../interface/v0-2/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Model } from "../turns/types.ts";

/** `taken` is for good: another start got the ready work that this one had been admitted for. Whatever its command still begins is refused, and never counts as the work. */
export type StartStatus = "waiting" | "admitted" | "withdrawn" | "taken";

/** One automated start request, its admission, its reservation, and evidence of its run. */
export interface StoredStart {
  readonly id: StartId;
  readonly workspace: string;
  readonly requestId: string;
  /** What it is for, or `unassigned` for nothing that has a name. When the caller did not name that, it is what held when the start was last decided. */
  readonly owner: Owner;
  /** Whether the caller named the owner. Its thread gets only a named one as its own. */
  readonly isNamed: boolean;
  /** The T3 Code project that a new thread is for, which says the owner when nobody named one. */
  readonly project: string | null;
  readonly workType: WorkType;
  /** Models listed by the caller, in caller's order of preference. */
  readonly models: readonly Model[];
  /** Existing thread named by the caller to reuse, or `null` for a new thread. */
  readonly requestedThread: string | null;
  /** Parent/orchestrator thread named by the caller, or `null`. */
  readonly forThread: string | null;
  readonly delegated: boolean;
  readonly launchId: string | null;
  readonly workflow: string | null;
  readonly status: StartStatus;
  readonly createdAt: Seconds;
  readonly lastAskedAt: Seconds;
  readonly admittedAt: Seconds | null;
  readonly chosen: Model | null;
  /** For `caller`: `requestedThread ?? broam-<stem>` set at admission. For `delegation`: `null` until matched in T3 Code / hook. */
  readonly threadId: string | null;
  readonly commandId: string | null;
  readonly messageId: string | null;
  /** Weekly pool reservations set aside at admission (`poolId -> expected percent`). */
  readonly reserved: Readonly<Record<PoolId, number>>;
  /** The ready release that a pool is reserved against, in the place of the budget. */
  readonly releases: Readonly<Record<PoolId, string>>;
  /** Evidence that the run began and ended. */
  readonly runId: string | null;
  readonly runBeganAt: Seconds | null;
  readonly runEndedAt: Seconds | null;
  /** When the thread's label (`owner` and `work-type`) was recorded in `broam.db`, or `null` if not yet written. */
  readonly labelledAt: Seconds | null;
  readonly withdrawnAt: Seconds | null;
}

/** An open ready-work launch that `POST /v1/starts` validates against and claims (seam for ready work). */
export interface Launch {
  readonly id: string;
  readonly owner: Owner;
  /** For a workflow ready item, the workspace and workflow name; `null` for an owner item. */
  readonly workflow: { readonly workspace: string; readonly name: string } | null;
  /** Allowed providers, or `null` when any provider may be used. */
  readonly providers: readonly KnownProvider[] | null;
  /** The open release of this item on each weekly pool that it has one on. */
  readonly openPools: ReadonlyMap<PoolId, string>;
}

export type LaunchLookup = (launchId: string) => Launch | null;

export interface StartRefusal {
  readonly status: 400 | 401 | 404 | 409 | 422;
  readonly error: ErrorAnswer["error"];
}
