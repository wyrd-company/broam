import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { budgetFor } from "../budgets/division.ts";
import type { Held } from "../budgets/waiting.ts";
import { isCurrentStanding, type TurnStartContext } from "../decisions/blockers.ts";
import { isOfPeriod, liveClaims } from "../decisions/claims.ts";
import { decide, drawnOn, furthestBehind, reserveFor, type Stands } from "../decisions/decisions.ts";
import type { GoingClaim } from "../decisions/standing.ts";
import type {
  AdmittedDelegation,
  AdmittedStart,
  Blocker,
  CodingAgent,
  KnownProvider,
  Label,
  Owner,
  PoolId,
  Reopening,
  StartAnswer,
  StartId,
  StartRequest,
  WaitingStart,
  WorkType,
} from "../interface/http-api.generated.ts";
import { ancestorsFrom } from "../labels/labels.ts";
import type { Log } from "../log.ts";
import { providerName, type Corrections } from "../pools/limits.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import { DRIVERS, providerOf } from "../sources/sessions.ts";
import type { Place, Store, Thread } from "../store/store.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Model, Run, RunRead, ThreadRead, ThreadSeen } from "../turns/types.ts";
import type { Launch, LaunchLookup, StartRefusal, StoredStart } from "./types.ts";

/** How long a waiting start stays active after its caller last asked. Asking again puts it back. */
export const WAITING_FOR = 10 * MINUTE;
/** How long an admitted start's reservation stays live when no run has begun. */
export const BEGINS_WITHIN = 10 * MINUTE;
/** How long T3 Code can take when inspecting a thread for an unbegun start's run. */
const PATIENCE = 30_000;

const DELEGATED_PREFIX = "thread:delegated-task:";
const listed = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);

/** Whether an admitted start's reservation expired before its run began (never resurrected by a late run). */
const isExpiredBeforeBegin = (start: Pick<StoredStart, "admittedAt" | "runId">, beganAt: Seconds, now: Seconds): boolean =>
  start.runId === null && start.admittedAt !== null && Math.min(now, beganAt) >= start.admittedAt + BEGINS_WITHIN;

/** Derives T3 Code thread, command, and message IDs deterministically from a start's ID. */
export function idsOfStart(id: StartId, requestedThread: string | null): { readonly threadId: string; readonly commandId: string; readonly messageId: string } {
  const stem = id.startsWith("start-") ? id.slice("start-".length) : id;
  return {
    threadId: requestedThread ?? `broam-${stem}`,
    commandId: `broam-${stem}-command`,
    messageId: `broam-${stem}-message`,
  };
}

/**
 * Extracts the `clientRequestId` embedded by T3 Code in a delegated task's thread ID
 * (`thread:delegated-task:command%3Amcp%3A<ns>%3Adelegate-task%3A<doubleEncRequestId>`), or `null`.
 */
export function delegatedRequestIdOf(threadId: string): string | null {
  if (!threadId.startsWith(DELEGATED_PREFIX)) return null;
  const rest = threadId.slice(DELEGATED_PREFIX.length);
  try {
    const commandId = rest.startsWith("command:mcp:") ? rest : decodeURIComponent(rest);
    const parts = commandId.split(":");
    if (parts.length !== 5 || parts[0] !== "command" || parts[1] !== "mcp" || parts[3] !== "delegate-task") return null;
    const requestId = decodeURIComponent(parts[4]!);
    return requestId.length > 0 ? requestId : null;
  } catch {
    return null;
  }
}

/** Active waiting ordinary starts as `Held[]` for `going.held` (lending spare and borrowing turns), also right after a restart. */
export function waitingStartsOf(
  starts: readonly StoredStart[],
  providerFor: (workspace: string, instance: string) => KnownProvider | null,
  isHeldWorkspace: (workspace: string) => boolean,
  now: Seconds,
): Held[] {
  const out: Held[] = [];
  for (const start of starts) {
    if (start.status !== "waiting" || start.launchId !== null || now >= start.lastAskedAt + WAITING_FOR || !isHeldWorkspace(start.workspace)) continue;
    const label: Label = {
      owner: { value: start.owner, from: "thread" },
      "work-type": { value: start.workType, from: "thread" },
      operator: { value: null, from: null },
    };
    const overrideThread = start.delegated ? (start.forThread ?? undefined) : (start.requestedThread ?? undefined);
    for (const { instance, model } of start.models) {
      const provider = providerFor(start.workspace, instance);
      if (provider === null) continue;
      out.push({
        id: start.id,
        workspace: start.workspace,
        thread: start.id,
        provider,
        model,
        goesOn: true,
        label,
        ...(overrideThread === undefined ? {} : { overrideThread }),
      });
    }
  }
  return out;
}

/** Live reservations of admitted starts as `GoingClaim[]`, usable both live and on the first pass after a restart. */
export function startClaimsOf(
  starts: readonly StoredStart[],
  through: Seconds,
  now: Seconds,
  isRunning: (start: StoredStart) => boolean = () => false,
): GoingClaim[] {
  const all: GoingClaim[] = starts.flatMap((start): GoingClaim[] =>
    start.status !== "admitted" || start.admittedAt === null || Object.keys(start.reserved).length === 0
      ? []
      : [{
          id: start.id,
          workspace: start.workspace,
          thread: start.threadId ?? "",
          run: start.runId,
          after: null,
          at: start.admittedAt,
          endedAt: start.runEndedAt,
          budget: start.owner,
          parts: start.reserved,
          isReservation: true,
          isRunning: isRunning(start),
        }],
  );
  return liveClaims(all, through, now);
}

/** Provider lookup used on startup before T3 Code servers reconnect. */
export const savedProviderOf = (store: Pick<TurnStore, "workspaceDrivers">) => (workspace: string, instance: string): KnownProvider | null =>
  store.workspaceDrivers(workspace)[instance] ?? DRIVERS[instance]?.provider ?? null;

export interface StartServer {
  readonly isConnected: boolean;
  readonly hasCatalog: boolean;
  readonly enabledInstances: readonly string[];
  readonly drivers: Readonly<Record<string, KnownProvider>>;
  readonly agentOf: (instance: string) => CodingAgent | null;
  readonly read: (thread: string, signal: AbortSignal) => Promise<ThreadRead | null>;
}

export interface Parts {
  readonly store: TurnStore;
  readonly known: Pick<Store, "workspaces" | "workflows" | "saidOf" | "latestSaidAt">;
  readonly server: (workspace: string) => StartServer | undefined;
  readonly standing: () => Stands;
  readonly through: () => Seconds;
  readonly corrections: Corrections;
  readonly place: (workspace: string, thread: string) => Place | undefined;
  /** Whether budgets hold this workspace right now (limits set and workspace held). */
  readonly isHeld: (workspace: string) => boolean;
  readonly isRunning: (workspace: string, thread: string, run: string) => boolean;
  /** Seam for ready-work launches; returns `null` when no open ready launch has this ID. */
  readonly launch?: LaunchLookup;
  /** Records a start's owner and work type on its thread in `broam.db` off the hook path. */
  readonly labelThread: (workspace: string, thread: string, parts: { readonly owner: Owner; readonly "work-type": WorkType }) => Promise<unknown>;
  /** Records a workflow name with the workspace and owner of its last start in `broam.db`. */
  readonly recordWorkflow: (workspace: string, workflow: string, owner: Owner) => Promise<unknown>;
  /** Notifies the rest of Broam when waiting starts or reservations change (`"freed"` also wakes held threads). */
  readonly onChanged?: (change: "refresh" | "freed") => void;
  readonly log: Log;
  readonly now: () => Seconds;
}

type Evaluated =
  | { readonly admitted: true; readonly chosen: Model; readonly reserved: Readonly<Record<PoolId, number>> }
  | { readonly admitted: false; readonly reasons: readonly Blocker[]; readonly reopens: Reopening };

/** Admits automated work, holds waiting starts and reservations, and hands each start's label and models to its run. */
export class Starts {
  readonly #parts: Parts;
  readonly #waiters = new Map<StartId, Set<() => void>>();
  readonly #labelling = new Set<StartId>();
  readonly #inspecting = new Set<string>();
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<unknown>>();

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    for (const wake of [...this.#waiters.values()].flatMap((set) => [...set])) wake();
    await Promise.allSettled(this.#work);
  }

  #track(work: Promise<unknown>, failed: string): void {
    const own = work.catch((error: unknown) => {
      if (!this.#stop.signal.aborted) this.#parts.log.bad("Starts", `${failed}: ${(error as Error).message}`);
    }).finally(() => this.#work.delete(own));
    this.#work.add(own);
  }

  #providerOf(workspace: string, instance: string): KnownProvider | null {
    const server = this.#parts.server(workspace);
    const agent = server?.agentOf(instance) ?? null;
    if (agent !== null) return providerOf(agent);
    return savedProviderOf(this.#parts.store)(workspace, instance);
  }

  /** Active waiting starts for `going.held`. */
  waitingHeld(): Held[] {
    return waitingStartsOf(
      this.#parts.store.waitingStarts(),
      (workspace, instance) => this.#providerOf(workspace, instance),
      (workspace) => this.#parts.isHeld(workspace),
      this.#parts.now(),
    );
  }

  /** Live reservations of admitted starts for `going.claims` and `standing.claims`. */
  claims(): GoingClaim[] {
    return startClaimsOf(
      this.#parts.store.reservedStarts(),
      this.#parts.through(),
      this.#parts.now(),
      (start) => start.runId !== null && start.threadId !== null && this.#parts.server(start.workspace)?.isConnected === true && this.#parts.isRunning(start.workspace, start.threadId, start.runId),
    );
  }

  /** Retries any background thread labeling or workflow recording interrupted by a restart. */
  syncPending(): void {
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    for (const start of this.#parts.store.unlabelledBegunStarts()) {
      if (joined.has(start.workspace) && start.threadId !== null && this.#needsPendingLabel(start, start.threadId, start.runBeganAt ?? start.createdAt)) {
        this.#label(start, start.threadId);
      }
    }
    const existing = new Map(this.#parts.known.workflows().map((one) => [`${one.workspace}\n${one.workflow}`, one]));
    const latest = new Map<string, StoredStart>();
    for (const start of this.#parts.store.workflowStarts()) {
      if (!joined.has(start.workspace) || start.workflow === null) continue;
      latest.set(`${start.workspace}\n${start.workflow}`, start);
    }
    for (const [key, start] of latest) {
      const saved = existing.get(key);
      if (saved === undefined || start.createdAt > saved.at || (start.createdAt === saved.at && start.owner !== saved.owner)) {
        this.#track(this.#parts.recordWorkflow(start.workspace, start.workflow!, start.owner), "A workflow is not recorded");
      }
    }
  }

  /** Records a server's provider drivers once its catalog arrives and reviews waiting starts. */
  providersChanged(workspace: string): void {
    const server = this.#parts.server(workspace);
    if (server?.hasCatalog) this.#parts.store.saveWorkspaceDrivers(workspace, server.drivers);
    this.review();
  }

  /** Handles `POST /v1/starts`: idempotent by `(workspace, request-id)`, atomic admission and reservation. */
  async request(workspace: string, request: StartRequest): Promise<StartAnswer | StartRefusal> {
    if (request.delegated === true && request.thread !== undefined) {
      return { status: 400, error: { code: "invalid-request", message: "A delegated start creates a new thread and cannot name an existing thread." } };
    }
    const { store } = this.#parts;
    const supersededIds: StartId[] = [];
    let shouldRecordWorkflow = false;
    let notify: "refresh" | "freed" | null = null;
    let wakeId: StartId | null = null;

    const outcome = store.transaction((): StartAnswer | StartRefusal => {
      const now = this.#parts.now();
      const existing = store.startByRequest(workspace, request["request-id"]);
      if (existing !== null) {
        if (existing.status === "superseded") {
          return { status: 409, error: { code: "launch-over", message: "This start was replaced by a newer request for the same ready work." } };
        }
        if (existing.status === "admitted") return admittedAnswerOf(existing);
        if (existing.status === "withdrawn") {
          if (existing.runId !== null) {
            const restored: StoredStart = { ...existing, status: "admitted", withdrawnAt: null, lastAskedAt: now };
            store.putStart(restored);
            return admittedAnswerOf(restored);
          }
          let launch: Launch | null = null;
          if (existing.launchId !== null) {
            const checked = this.#checkLaunch(workspace, existing.owner, existing.workflow, existing.models, existing.launchId, existing.id);
            if ("status" in checked) return checked;
            launch = checked.launch;
            for (const old of checked.toSupersede) {
              store.putStart({ ...old, status: "superseded", reserved: {}, withdrawnAt: now });
              supersededIds.push(old.id);
            }
          }
          const revived: StoredStart = {
            ...existing,
            status: "waiting",
            lastAskedAt: now,
            admittedAt: null,
            chosen: null,
            threadId: null,
            commandId: null,
            messageId: null,
            reserved: {},
            withdrawnAt: null,
          };
          const evaluated = this.#evaluate(revived, launch, now);
          if (evaluated.admitted) {
            const admitted = this.#admitInTx(revived, evaluated, now);
            notify = supersededIds.length > 0 ? "freed" : Object.keys(admitted.reserved).length > 0 ? "refresh" : null;
            return admittedAnswerOf(admitted);
          }
          store.putStart(revived);
          notify = supersededIds.length > 0 ? "freed" : "refresh";
          return waitingAnswerOf(revived, evaluated.reasons, evaluated.reopens);
        }
        // Existing waiting start: refresh lastAskedAt and re-check admission right now.
        const wasInactive = now >= existing.lastAskedAt + WAITING_FOR;
        const refreshed: StoredStart = { ...existing, lastAskedAt: now };
        const evaluated = this.#evaluate(refreshed, null, now);
        if (evaluated.admitted) {
          const admitted = this.#admitInTx(refreshed, evaluated, now);
          wakeId = admitted.id;
          notify = "refresh";
          return admittedAnswerOf(admitted);
        }
        store.putStart(refreshed);
        if (wasInactive) notify = "refresh";
        return waitingAnswerOf(refreshed, evaluated.reasons, evaluated.reopens);
      }

      const models: Model[] = request.models.map((one) => ({ instance: one["provider-instance"], model: one.model }));
      const server = this.#parts.server(workspace);
      if (server?.hasCatalog === true) {
        const enabled = new Set(server.enabledInstances);
        const unknown = models.find(({ instance }) => !enabled.has(instance));
        if (unknown !== undefined) {
          const has = server.enabledInstances.length === 0 ? "" : ` It has ${listed(server.enabledInstances)}.`;
          return { status: 422, error: { code: "unknown-provider-instance", message: `This workspace has no provider instance "${unknown.instance}".${has}` } };
        }
      }

      let launch: Launch | null = null;
      if (request["launch-id"] !== undefined) {
        const checked = this.#checkLaunch(workspace, request.owner, request.workflow ?? null, models, request["launch-id"], null);
        if ("status" in checked) return checked;
        launch = checked.launch;
        for (const old of checked.toSupersede) {
          store.putStart({ ...old, status: "superseded", reserved: {}, withdrawnAt: now });
          supersededIds.push(old.id);
        }
      }

      const id: StartId = `start-${randomBytes(8).toString("hex")}`;
      const created: StoredStart = {
        id,
        workspace,
        requestId: request["request-id"],
        owner: request.owner,
        workType: request["work-type"],
        models,
        requestedThread: request.thread ?? null,
        forThread: request["for-thread"] ?? null,
        delegated: request.delegated === true,
        launchId: request["launch-id"] ?? null,
        workflow: request.workflow ?? null,
        status: "waiting",
        createdAt: now,
        lastAskedAt: now,
        admittedAt: null,
        chosen: null,
        threadId: null,
        commandId: null,
        messageId: null,
        reserved: {},
        runId: null,
        runBeganAt: null,
        runEndedAt: null,
        labelledAt: null,
        withdrawnAt: null,
      };
      shouldRecordWorkflow = created.workflow !== null;
      const evaluated = this.#evaluate(created, launch, now);
      if (evaluated.admitted) {
        const admitted = this.#admitInTx(created, evaluated, now);
        notify = supersededIds.length > 0 ? "freed" : Object.keys(admitted.reserved).length > 0 ? "refresh" : null;
        return admittedAnswerOf(admitted);
      }
      store.putStart(created);
      notify = supersededIds.length > 0 ? "freed" : "refresh";
      return waitingAnswerOf(created, evaluated.reasons, evaluated.reopens);
    });

    for (const oldId of supersededIds) this.#wake(oldId);
    if (wakeId !== null) this.#wake(wakeId);
    // Record workflow history asynchronously off the decision path; syncPending recovers any crash before commit.
    if (shouldRecordWorkflow && !("error" in outcome)) {
      this.#track(this.#parts.recordWorkflow(workspace, request.workflow!, request.owner), "A workflow is not recorded");
    }
    if (notify !== null) this.#parts.onChanged?.(notify);
    return outcome;
  }

  /** Handles `GET /v1/starts/{start}?wait=N`: returns immediately if admitted, or waits up to `waitSeconds`. */
  async read(workspace: string, id: StartId, waitSeconds: number, signal?: AbortSignal): Promise<StartAnswer | StartRefusal> {
    const deadline = Date.now() + waitSeconds * 1000;
    let notifiedRevive = false;
    for (;;) {
      let wakeAdmitted = false;
      let shouldRevive = false;
      const snapshot = this.#parts.store.transaction((): StartAnswer | StartRefusal | { readonly waiting: WaitingStart } => {
        const now = this.#parts.now();
        if (!this.#parts.known.workspaces().some((one) => one.id === workspace)) {
          return { status: 401, error: { code: "unknown-token", message: "No workspace has this token. Run broam-hook setup again." } };
        }
        const current = this.#parts.store.startOfWorkspace(workspace, id);
        if (current === null || current.status === "withdrawn" || current.status === "superseded") {
          return { status: 404, error: { code: "unknown-start", message: "This workspace has no such start. Ask for it again with POST /v1/starts." } };
        }
        if (current.status === "admitted") return admittedAnswerOf(current);
        const wasInactive = now >= current.lastAskedAt + WAITING_FOR;
        const touched: StoredStart = { ...current, lastAskedAt: Math.max(current.lastAskedAt, now) };
        const evaluated = this.#evaluate(touched, null, now);
        if (evaluated.admitted) {
          const admitted = this.#admitInTx(touched, evaluated, now);
          wakeAdmitted = true;
          return admittedAnswerOf(admitted);
        }
        this.#parts.store.touchStartAsked(id, touched.lastAskedAt);
        if (wasInactive) shouldRevive = true;
        return { waiting: waitingAnswerOf(touched, evaluated.reasons, evaluated.reopens) };
      });

      if (wakeAdmitted) {
        this.#wake(id);
        this.#parts.onChanged?.("refresh");
      }
      if (shouldRevive && !notifiedRevive) {
        notifiedRevive = true;
        this.#parts.onChanged?.("refresh");
      }
      if (!("waiting" in snapshot)) return snapshot;
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted || this.#stop.signal.aborted) return snapshot.waiting;

      const reopensMs = Date.parse(snapshot.waiting.reopens.at) - this.#parts.now() * 1000;
      const waitMs = Math.max(1, Math.min(left, reopensMs > 0 ? reopensMs + 50 : left));
      await this.#waitForWake(id, waitMs, signal);
    }
  }

  /** Handles `DELETE /v1/starts/{start}`: stops waiting or releases its reservation immediately. */
  withdraw(workspace: string, id: StartId): StartRefusal | null {
    const { store } = this.#parts;
    let freed = false;
    const refused = store.transaction((): StartRefusal | null => {
      const current = store.startOfWorkspace(workspace, id);
      if (current === null || current.status === "withdrawn" || current.status === "superseded") {
        return { status: 404, error: { code: "unknown-start", message: "This workspace has no such start. Ask for it again with POST /v1/starts." } };
      }
      const now = this.#parts.now();
      freed = current.status === "waiting" || Object.keys(current.reserved).length > 0;
      store.putStart({ ...current, status: "withdrawn", reserved: {}, withdrawnAt: now });
      return null;
    });
    if (refused !== null) return refused;
    this.#wake(id);
    if (freed) {
      this.review();
      this.#parts.onChanged?.("freed");
    }
    return null;
  }

  /** Re-evaluates active waiting starts in the order they began to wait, admitting any that nothing blocks now. */
  review(): void {
    const now = this.#parts.now();
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    const admitted: StartId[] = [];
    this.#parts.store.transaction(() => {
      for (const start of this.#parts.store.waitingStarts()) {
        if (now >= start.lastAskedAt + WAITING_FOR || !joined.has(start.workspace)) continue;
        const evaluated = this.#evaluate(start, null, now);
        if (evaluated.admitted) {
          this.#admitInTx(start, evaluated, now);
          admitted.push(start.id);
        }
      }
    });
    for (const id of admitted) this.#wake(id);
    if (admitted.length > 0) this.#parts.onChanged?.("refresh");
  }

  /** Ends waiting starts and reservations of a removed workspace, waking any long-pollers and freeing room. */
  remove(workspace: string): void {
    const affected = [
      ...this.#parts.store.waitingStarts().filter((one) => one.workspace === workspace),
      ...this.#parts.store.reservedStarts().filter((one) => one.workspace === workspace),
    ].map(({ id }) => id);
    this.#parts.store.endWorkspaceStarts(workspace, this.#parts.now());
    for (const id of affected) this.#wake(id);
    if (affected.length > 0) this.review();
  }

  /** Whether an unbegun admitted caller or delegated start expects its first run on `(workspace, thread)`. */
  hasUnbegunStart(workspace: string, thread: string, parent: string | null = null): boolean {
    if (this.#parts.store.unbegunStartsForThread(workspace, thread).some((s) => !s.delegated && s.owner !== "" && s.messageId !== null)) return true;
    if (parent !== null) {
      const reqId = delegatedRequestIdOf(thread);
      if (reqId !== null) {
        const byDel = this.#parts.store.startByRequest(workspace, reqId);
        if (byDel !== null && byDel.delegated && byDel.forThread === parent && byDel.status === "admitted" && byDel.runId === null) return true;
      }
    }
    return false;
  }

  /** Returns live reserved pools and any pending start label for an already-matched run (used when T3 Code reports a run already active). */
  startContext(workspace: string, thread: string, run: string): TurnStartContext | null {
    const matched = this.#parts.store.unendedStartsForThread(workspace, thread).find((one) => one.runId === run && one.owner !== "");
    if (matched === undefined) return null;
    const reservedPools = matched.status === "admitted" ? this.#liveReservedPools(matched) : undefined;
    const needsLabel = this.#needsPendingLabel(matched, thread, matched.runBeganAt ?? matched.createdAt);
    return {
      ...(reservedPools === undefined ? {} : { reservedPools }),
      ...(needsLabel ? { label: { owner: matched.owner, workType: matched.workType } } : {}),
    };
  }

  /**
   * Matches a run synchronously on the hook path (`Turns.#decide`): records run evidence in `TurnStore`, starts
   * background thread labeling if needed, and returns live reserved pools plus any pending start label.
   */
  matchRun(workspace: string, thread: Pick<Thread, "id" | "parent">, run: Pick<RunRead, "id" | "began" | "message">): TurnStartContext | null {
    const { store } = this.#parts;
    let matched: StoredStart | null = null;
    const byMsg = store.startByMessage(workspace, run.message);
    if (
      byMsg !== null &&
      !byMsg.delegated &&
      byMsg.owner !== "" &&
      byMsg.threadId === thread.id &&
      (byMsg.status === "admitted" || (byMsg.status === "withdrawn" && byMsg.runId === run.id)) &&
      (byMsg.runId === null || byMsg.runId === run.id)
    ) {
      matched = byMsg;
    } else if (thread.parent !== null) {
      const reqId = delegatedRequestIdOf(thread.id);
      if (reqId !== null) {
        const byDel = store.startByRequest(workspace, reqId);
        if (
          byDel !== null &&
          byDel.delegated &&
          byDel.forThread === thread.parent &&
          (byDel.status === "admitted" || (byDel.status === "withdrawn" && byDel.runId === run.id)) &&
          (byDel.threadId === null || byDel.threadId === thread.id) &&
          (byDel.runId === null || byDel.runId === run.id)
        ) {
          matched = byDel;
        }
      }
    }
    if (matched === null) return null;

    const now = this.#parts.now();
    const beganAt = Math.min(now, Math.max(matched.admittedAt ?? 0, Math.floor(run.began / 1000)));
    const expiredBeforeBegin = isExpiredBeforeBegin(matched, beganAt, now);
    const hasLiveReservation =
      matched.status === "admitted" &&
      !expiredBeforeBegin &&
      matched.runEndedAt === null &&
      Object.keys(matched.reserved).length > 0;
    const reservedPools = hasLiveReservation ? this.#liveReservedPools(matched) : undefined;
    if (matched.runId === null) {
      store.markStartBegun(matched.id, thread.id, run.id, beganAt, run.message, expiredBeforeBegin);
    } else if (matched.messageId === null && run.message !== "") {
      store.setStartMessageId(matched.id, run.message);
    }
    const needsLabel = this.#needsPendingLabel(matched, thread.id, matched.runBeganAt ?? beganAt);
    if (needsLabel) this.#label(matched, thread.id);
    return {
      ...(reservedPools === undefined ? {} : { reservedPools }),
      ...(needsLabel ? { label: { owner: matched.owner, workType: matched.workType } } : {}),
    };
  }

  /** Weekly pools on which an admitted start's reservation still belongs to the present period (never across a reset). */
  #liveReservedPools(start: Pick<StoredStart, "admittedAt" | "reserved">): ReadonlySet<PoolId> | undefined {
    const pools = this.#parts.standing().pools;
    const live = Object.keys(start.reserved).filter((poolId) => {
      const beganAt = pools.get(poolId)?.beganAt ?? null;
      return start.admittedAt !== null && isOfPeriod({ at: start.admittedAt }, beganAt);
    });
    return live.length > 0 ? new Set(live) : undefined;
  }

  /** Whether a start's label still needs to be written (marks `labelledAt` locally if `broam.db` already has it or a newer person relabel). */
  #needsPendingLabel(start: StoredStart, threadId: string, beganAt: Seconds): boolean {
    if (start.labelledAt !== null || start.owner === "") return false;
    const saidAt = this.#parts.known.latestSaidAt(start.workspace, threadId);
    if (
      saidAt !== null &&
      (saidAt > beganAt ||
        (saidAt === beganAt &&
          this.#parts.known.saidOf(start.workspace, threadId, "owner") === start.owner &&
          this.#parts.known.saidOf(start.workspace, threadId, "work-type") === start.workType))
    ) {
      this.#parts.store.markStartLabelled(start.id, saidAt);
      return false;
    }
    return true;
  }

  /** Tracks start runs from T3 Code's shell updates: observes runs that began without a hook and records when runs end. */
  heard(workspace: string, seen: readonly ThreadSeen[], isWhole = false, gone: readonly string[] = []): void {
    const { store } = this.#parts;
    const now = this.#parts.now();
    const endRuns = (threadId: string, active: string | null, latest: Run | null, isGone: boolean): void => {
      for (const start of store.unendedStartsForThread(workspace, threadId)) {
        const isOver = isGone || (active !== start.runId && (latest === null || latest.id !== start.runId || latest.isOver));
        if (!isOver) continue;
        const endedAt = Math.min(now, latest?.id === start.runId ? Math.ceil((latest.endedAt ?? Infinity) / 1000) : Infinity);
        store.markStartRunEnded(start.id, endedAt);
      }
    };

    if (isWhole) {
      const present = new Set(seen.map(({ id }) => id));
      for (const start of store.unendedStartsOfWorkspace(workspace)) {
        if (start.threadId !== null && !present.has(start.threadId)) store.markStartRunEnded(start.id, now);
      }
    }
    for (const id of gone) endRuns(id, null, null, true);

    for (const one of seen) {
      endRuns(one.id, one.active, one.latest, one.isGone);
      if (one.isGone) continue;
      if (one.parent !== null && one.latest !== null && (one.latest.hasBegun || one.latest.isOver)) {
        const reqId = delegatedRequestIdOf(one.id);
        if (reqId !== null) {
          const start = store.startByRequest(workspace, reqId);
          if (start !== null && start.delegated && start.forThread === one.parent && start.status === "admitted" && start.runId === null) {
            const beganAt = Math.min(now, Math.max(start.admittedAt ?? 0, Math.floor(one.latest.began / 1000)));
            const expired = isExpiredBeforeBegin(start, beganAt, now);
            store.markStartBegun(start.id, one.id, one.latest.id, beganAt, null, expired);
            if (one.latest.isOver) store.markStartRunEnded(start.id, Math.min(now, Math.ceil((one.latest.endedAt ?? Infinity) / 1000)));
            if (this.#needsPendingLabel(start, one.id, beganAt)) this.#label(start, one.id);
          }
        }
      }
      if (one.active !== null || one.latest !== null) {
        const unbegun = store.unbegunStartsForThread(workspace, one.id).filter((s) => !s.delegated && s.owner !== "" && s.messageId !== null);
        if (unbegun.length > 0) this.#inspectThread(workspace, one.id);
      }
    }
  }

  #inspectThread(workspace: string, threadId: string): void {
    const key = `${workspace}\n${threadId}`;
    if (this.#inspecting.has(key)) return;
    this.#inspecting.add(key);
    this.#track(
      (async () => {
        try {
          const found = await this.#parts.server(workspace)?.read(threadId, AbortSignal.any([this.#stop.signal, AbortSignal.timeout(PATIENCE)]));
          if (found == null) return;
          const now = this.#parts.now();
          for (const start of this.#parts.store.unbegunStartsForThread(workspace, threadId)) {
            if (start.delegated || start.owner === "" || start.messageId === null) continue;
            const run = found.runs.find((one) => one.message === start.messageId && (one.hasBegun || one.isOver));
            if (run === undefined) continue;
            const beganAt = Math.min(now, Math.max(start.admittedAt ?? 0, Math.floor(run.began / 1000)));
            const expired = isExpiredBeforeBegin(start, beganAt, now);
            this.#parts.store.markStartBegun(start.id, threadId, run.id, beganAt, run.message, expired);
            if (run.isOver) this.#parts.store.markStartRunEnded(start.id, Math.min(now, Math.ceil((run.endedAt ?? Infinity) / 1000)));
            if (this.#needsPendingLabel(start, threadId, beganAt)) this.#label(start, threadId);
          }
        } finally {
          this.#inspecting.delete(key);
        }
      })(),
      `A start's thread ${threadId} is not inspected`,
    );
  }

  #label(start: Pick<StoredStart, "id" | "workspace" | "owner" | "workType">, threadId: string): void {
    if (this.#labelling.has(start.id)) return;
    this.#labelling.add(start.id);
    this.#track(
      this.#parts
        .labelThread(start.workspace, threadId, { owner: start.owner, "work-type": start.workType })
        .then(() => this.#parts.store.markStartLabelled(start.id, this.#parts.now()))
        .finally(() => this.#labelling.delete(start.id)),
      `A start's thread ${threadId} is not labelled`,
    );
  }

  #checkLaunch(
    workspace: string,
    owner: Owner,
    workflow: string | null,
    models: readonly Model[],
    launchId: string,
    ignoreStartId: StartId | null,
  ): { readonly launch: Launch; readonly toSupersede: readonly StoredStart[] } | StartRefusal {
    const launch = this.#parts.launch?.(launchId) ?? null;
    const all = this.#parts.store.startsByLaunch(launchId);
    if (launch === null || all.some((one) => one.runId !== null)) {
      return { status: 409, error: { code: "launch-over", message: "This ready work has begun already, or a person took it out of the order." } };
    }
    // Check item contract first so a refused workspace takes nothing.
    if (owner !== launch.owner) {
      return { status: 422, error: { code: "launch-mismatch", message: "This start's owner does not match the ready work." } };
    }
    if (launch.workflow !== null && (workspace !== launch.workflow.workspace || workflow !== launch.workflow.name)) {
      return { status: 422, error: { code: "launch-mismatch", message: "This workspace does not have the workflow for this ready work." } };
    }
    if (launch.providers !== null) {
      const allowed = new Set(launch.providers);
      const hasMatch = models.some(({ instance }) => {
        const provider = this.#providerOf(workspace, instance);
        return provider !== null && allowed.has(provider);
      });
      if (!hasMatch) {
        return {
          status: 422,
          error: {
            code: "launch-mismatch",
            message: `This ready work may use only ${listed(launch.providers.map(providerName))}, and the request names no model of it.`,
          },
        };
      }
    }
    const active = all.filter((one) => one.id !== ignoreStartId && one.status !== "withdrawn" && one.status !== "superseded");
    const other = active.find((one) => one.workspace !== workspace);
    if (other !== undefined) {
      const name = this.#parts.known.workspaces().find(({ id }) => id === other.workspace)?.name ?? other.workspace;
      return { status: 409, error: { code: "launch-taken", message: `The workspace ${name} already starts this ready work.` } };
    }
    return { launch, toSupersede: active };
  }

  #admitInTx(start: StoredStart, { chosen, reserved }: Extract<Evaluated, { readonly admitted: true }>, now: Seconds): StoredStart {
    const ids = start.delegated ? { threadId: null, commandId: null, messageId: null } : idsOfStart(start.id, start.requestedThread);
    const admitted: StoredStart = {
      ...start,
      status: "admitted",
      admittedAt: now,
      chosen,
      ...ids,
      reserved,
      withdrawnAt: null,
    };
    this.#parts.store.putStart(admitted);
    return admitted;
  }

  #evaluate(start: StoredStart, knownLaunch: Launch | null, now: Seconds): Evaluated {
    const standing = this.#parts.standing();
    const isCurrent = isCurrentStanding(standing, now);
    const isHeld = this.#parts.isHeld(start.workspace) && isCurrent;
    const { corrections } = this.#parts;
    const overrideThread = start.delegated ? start.forThread : start.requestedThread;
    const overrideScope = overrideThread === null
      ? {}
      : { thread: { workspace: start.workspace, thread: overrideThread }, ancestors: ancestorsFrom(start.workspace, overrideThread, this.#parts.place) };
    const candidates = start.models.map((choice) => ({ ...choice, provider: this.#providerOf(start.workspace, choice.instance) }));

    const open: { readonly instance: string; readonly model: string; readonly provider: KnownProvider | null; readonly readyPools?: ReadonlySet<PoolId> }[] = [];
    const blockedReasons: Blocker[] = [];
    const reopenings: Reopening[] = [];
    const seenReasons = new Set<string>();
    const addReason = (reason: Blocker): void => {
      const key = `${reason.kind}\n${reason.pool}\n${reason.text}`;
      if (!seenReasons.has(key)) {
        seenReasons.add(key);
        blockedReasons.push(reason);
      }
    };

    if (start.launchId !== null) {
      const launch = knownLaunch ?? this.#parts.launch?.(start.launchId) ?? null;
      const allowedProviders = launch?.providers == null ? null : new Set(launch.providers);
      for (const candidate of candidates) {
        if (allowedProviders !== null && (candidate.provider === null || !allowedProviders.has(candidate.provider))) continue;
        const weekly = candidate.provider === null ? [] : drawnOn(standing, candidate.provider, candidate.model, corrections).filter((pool) => pool.kind === "weekly" && pool.resetsAt !== null);
        const hasOpenAllowance = launch !== null && isCurrent && weekly.length > 0 && weekly.every(({ id }) => launch.openPools.has(id));
        if (!hasOpenAllowance) {
          if (candidate.provider !== null) {
            const ordinary = decide(
              standing,
              { owner: start.owner, "work-type": start.workType, provider: candidate.provider, model: candidate.model, isHeld: true, isStart: true, ...overrideScope },
              corrections,
            );
            if (ordinary.reasons.length > 0 && ordinary.reopens !== null) {
              ordinary.reasons.forEach(addReason);
              reopenings.push(ordinary.reopens);
              continue;
            }
          }
          const pool = weekly[0];
          const at = pool?.resetsAt ?? now + 60;
          addReason({ kind: "budget", text: "No ready release is open on this provider right now", pool: pool?.id ?? `${candidate.provider ?? "unknown"}/7d` });
          reopenings.push({ at: new Date(at * 1000).toISOString().replace(".000Z", "Z"), about: true });
          continue;
        }
        const decision = decide(
          standing,
          { owner: start.owner, "work-type": start.workType, provider: candidate.provider!, model: candidate.model, isHeld: true, isStart: true, readyPools: launch.openPools, ...overrideScope },
          corrections,
        );
        if (decision.reasons.length === 0) open.push({ ...candidate, readyPools: launch.openPools });
        else {
          decision.reasons.forEach(addReason);
          if (decision.reopens !== null) reopenings.push(decision.reopens);
        }
      }
    } else {
      const hasCatalog = this.#parts.server(start.workspace)?.hasCatalog === true;
      for (const candidate of candidates) {
        if (candidate.provider === null) {
          if (!isHeld || hasCatalog) {
            open.push(candidate);
          } else {
            addReason({ kind: "budget", text: "Waiting for this workspace's provider list", pool: "unknown/7d" });
            reopenings.push({ at: new Date((now + 60) * 1000).toISOString().replace(".000Z", "Z"), about: true });
          }
          continue;
        }
        const decision = decide(
          standing,
          { owner: start.owner, "work-type": start.workType, provider: candidate.provider, model: candidate.model, isHeld, isStart: true, ...overrideScope },
          corrections,
        );
        if (decision.reasons.length === 0) open.push(candidate);
        else {
          decision.reasons.forEach(addReason);
          if (decision.reopens !== null) reopenings.push(decision.reopens);
        }
      }
    }

    if (open.length > 0) {
      const budget = budgetFor(standing.division, start.owner);
      const picked = furthestBehind(standing, budget, open, corrections)!;
      const reserved =
        picked.provider === null
          ? {}
          : reserveFor(
              standing,
              {
                owner: start.owner,
                "work-type": start.workType,
                provider: picked.provider,
                model: picked.model,
                isHeld,
                ...(picked.readyPools === undefined ? {} : { readyPools: picked.readyPools }),
                ...overrideScope,
              },
              corrections,
            );
      return { admitted: true, chosen: { instance: picked.instance, model: picked.model }, reserved };
    }

    const earliest = reopenings.length === 0
      ? { at: new Date((now + 60) * 1000).toISOString().replace(".000Z", "Z"), about: true }
      : reopenings.reduce((best, one) => {
          const [a, b] = [Date.parse(one.at), Date.parse(best.at)];
          if (a < b) return one;
          if (a === b && !one.about && best.about) return one;
          return best;
        });
    if (blockedReasons.length === 0) {
      blockedReasons.push({ kind: "budget", text: "No listed model is open for this ready work right now", pool: `${candidates[0]?.provider ?? "unknown"}/7d` });
    }
    return { admitted: false, reasons: blockedReasons, reopens: earliest };
  }

  #wake(id: StartId): void {
    const set = this.#waiters.get(id);
    if (set === undefined) return;
    for (const notify of [...set]) notify();
  }

  async #waitForWake(id: StartId, ms: number, signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const wake = (): void => controller.abort();
    const set = this.#waiters.getOrInsertComputed(id, () => new Set());
    set.add(wake);
    const signals = [controller.signal, this.#stop.signal, ...(signal === undefined ? [] : [signal])];
    try {
      await sleep(ms, undefined, { signal: AbortSignal.any(signals), ref: false }).catch(() => undefined);
    } finally {
      set.delete(wake);
      if (set.size === 0) this.#waiters.delete(id);
    }
  }
}

function admittedAnswerOf(start: StoredStart): AdmittedStart | AdmittedDelegation {
  const model = { "provider-instance": start.chosen!.instance, model: start.chosen!.model };
  if (start.delegated) {
    return {
      start: start.id,
      "request-id": start.requestId,
      status: "admitted",
      dispatch: "delegation",
      model,
    };
  }
  return {
    start: start.id,
    "request-id": start.requestId,
    status: "admitted",
    dispatch: "caller",
    model,
    "thread-id": start.threadId!,
    "command-id": start.commandId!,
    "message-id": start.messageId!,
  };
}

function waitingAnswerOf(start: StoredStart, reasons: readonly Blocker[], reopens: Reopening): WaitingStart {
  return {
    start: start.id,
    "request-id": start.requestId,
    status: "waiting",
    reasons,
    reopens,
  };
}
