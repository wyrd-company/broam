import type { ErrorAnswer, KnownProvider, Owner, PoolId, StartId, WorkType } from "../interface/v0-2/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Model } from "../turns/types.ts";

/** `waiting` has whoever asked ask again, and the thread of a `queued` one is woken when there is room. It is `admitted` then, and `expired` once it was woken in vain too often. `taken` is for good: another start got the ready work that this one had been admitted for. Whatever its command still begins is refused, and never counts as the work. */
export type StartStatus = "waiting" | "queued" | "admitted" | "withdrawn" | "expired" | "taken";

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
  /** Whether something is set aside for it. */
  readonly isReserved: boolean;
  /** What it is expected to use of combined capacity, in US dollars, or `null` while nobody knows. */
  readonly expectedUsd: number | null;
  /** The ready release that is to pay for it, in the place of its budget. */
  readonly release: string | null;
  /** How often its thread was woken for it, which makes the IDs of each message, and how often that was told and nothing began. */
  readonly wakeAttempt: number;
  readonly unusedAttempts: number;
  /** When its thread was woken last, and when T3 Code took the message. */
  readonly wokenAt: Seconds | null;
  readonly toldAt: Seconds | null;
  /** From when on it is tried again. */
  readonly nextTryAt: Seconds | null;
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
  /** Its open releases, with the weekly pool that each is for, or `null` for one of combined capacity. */
  readonly open: readonly { readonly id: string; readonly pool: PoolId | null }[];
}

export const NOT_RESERVED = { isReserved: false, expectedUsd: null, release: null } as const satisfies Partial<StoredStart>;
export const NOT_WOKEN = { wakeAttempt: 0, unusedAttempts: 0, wokenAt: null, toldAt: null, nextTryAt: null } as const satisfies Partial<StoredStart>;

export type LaunchLookup = (launchId: string) => Launch | null;

export interface StartRefusal {
  readonly status: 400 | 401 | 404 | 409 | 422;
  readonly error: ErrorAnswer["error"];
}
