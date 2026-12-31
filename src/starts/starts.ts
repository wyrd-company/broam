import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { budgetFor, UNASSIGNED } from "../budgets/division.ts";
import type { Held } from "../budgets/waiting.ts";
import { isCurrentStanding, type TurnStartContext } from "../decisions/blockers.ts";
import { isOfPeriod, liveClaims } from "../decisions/claims.ts";
import { budgetName, decide, drawnOn, furthestBehind, reserveFor, type NarrowedHolder, type Stands } from "../decisions/decisions.ts";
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
import { ancestorsFrom, type There } from "../labels/labels.ts";
import type { Log } from "../log.ts";
import { providerName, type Corrections } from "../pools/limits.ts";
import { DAY, intervalAt, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { DRIVERS, providerOf } from "../sources/sessions.ts";
import type { ProviderModel } from "../sources/t3code.ts";
import type { Place, Store, Thread } from "../store/store.ts";
import { readObserved, recordRunsFromRead, type TurnStore } from "../store/turn-store.ts";
import { classifyRunSpan } from "../turns/origin.ts";
import type { Milliseconds, Model, RunRead, RunSpan, ThreadRead, ThreadSeen } from "../turns/types.ts";
import type { WorkspacePicture } from "../workspaces/workspaces.ts";
import type { Launch, LaunchLookup, StartRefusal, StoredStart } from "./types.ts";

/** How long a waiting start stays active after its caller last asked. Asking again puts it back. */
export const WAITING_FOR = 10 * MINUTE;
/** How long an admitted start's reservation stays live when no run has begun. */
export const BEGINS_WITHIN = 10 * MINUTE;
/** How long an admitted start keeps its ready work from other workspaces after its own last asked for it. Its own gets the same start for good. */
export const CLAIMED_FOR = DAY;
/** How long workflow names from starts stay listed as ready-work candidates. */
export const WORKFLOW_KEPT = 5 * WEEK;
/** How long T3 Code can take when inspecting a thread for an unbegun start's run. */
const PATIENCE = 30_000;

const LAUNCH_OVER: StartRefusal = { status: 409, error: { code: "launch-over", message: "This ready work has begun already, a person took it out of the order, or its epic is finished." } };
const UNKNOWN_TOKEN: StartRefusal = { status: 401, error: { code: "unknown-token", message: "No workspace has this token. Run broam-hook setup again." } };
const UNKNOWN_START: StartRefusal = { status: 404, error: { code: "unknown-start", message: "This workspace has no such start. Ask for it again." } };
const DELEGATED_PREFIX = "thread:delegated-task:";
/** A start that was refused keeps nothing, so its request ID is as good as new. */
const ASK_AGAIN = " Correct it and ask again with the same request ID.";
/** The model that T3 Code takes a name for, or `null` when an instance has none of that name. While nobody knows what it has, every name is taken as it is. */
function modelNamed(name: string, offered: readonly ProviderModel[] = []): string | null {
  if (offered.length === 0) return name;
  const found = offered.find(({ slug, aliases = [] }) => [slug, ...aliases].some((one) => one.toLowerCase() === name.toLowerCase()));
  // T3 Code takes a name of Antigravity with one of the model's thinking levels at its end, too.
  return found?.slug ?? (offered.some(({ slug, thinking = [] }) => thinking.some((level) => name === `${slug}-${level}`)) ? name : null);
}
const listed = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);

/**
 * Whether an admitted start's reservation has already expired or been released before its run began, judged strictly
 * on Broam's own clock and recorded state (never a T3 Code server's clock). Once released, it never comes back.
 */
const isExpiredBeforeBegin = (start: Pick<StoredStart, "admittedAt" | "runId" | "reserved">, now: Seconds): boolean =>
  start.runId === null && (Object.keys(start.reserved).length === 0 || (start.admittedAt !== null && now >= start.admittedAt + BEGINS_WITHIN));

/**
 * Derives a start's ID deterministically from `(workspace, requestId)` via SHA-256 over length-prefixed UTF-8 parts,
 * cut to 16 bytes in hexadecimal. Nothing random is in it, so a repeat after any time, cleanup, or an empty store
 * produces the exact same start ID and T3 Code IDs.
 */
export function startIdOf(workspace: string, requestId: string): StartId {
  const hash = createHash("sha256");
  for (const part of ["broam-start", workspace, requestId]) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return `start-${hash.digest("hex").slice(0, 32)}`;
}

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

/** What says whom a start is for when nobody named that: its thread, or where that will be. T3 Code records the one that delegates as its parent. */
const thereOf = ({ id, threadId, requestedThread, project, delegated, forThread }: StoredStart): There => ({ thread: threadId ?? requestedThread ?? id, project, parent: delegated ? forThread : null });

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
        ...(start.isNamed ? {} : { follows: thereOf(start) }),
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
  otherRunsOf?: (workspace: string, thread: string, from?: Seconds) => readonly RunSpan[],
): GoingClaim[] {
  const all: GoingClaim[] = starts.flatMap((start): GoingClaim[] => {
    if (start.status !== "admitted" || start.admittedAt === null || Object.keys(start.reserved).length === 0) return [];
    const otherRuns =
      start.threadId !== null && start.runId !== null && start.runBeganAt !== null && otherRunsOf !== undefined
        ? otherRunsOf(start.workspace, start.threadId, intervalAt(start.runBeganAt))
        : undefined;
    return [{
      id: start.id,
      workspace: start.workspace,
      thread: start.threadId ?? "",
      run: start.runId,
      after: null,
      at: start.admittedAt,
      beganAt: start.runBeganAt,
      endedAt: start.runEndedAt,
      budget: start.owner,
      ...(start.isNamed ? {} : { follows: thereOf(start) }),
      parts: start.reserved,
      releases: start.releases,
      isReservation: true,
      ...(otherRuns === undefined || otherRuns.length === 0 ? {} : { otherRuns }),
      isRunning: isRunning(start),
    }];
  });
  return liveClaims(all, through, now);
}

/** Provider lookup used on startup before T3 Code servers reconnect. */
export const savedProviderOf = (store: Pick<TurnStore, "workspaceDrivers">) => (workspace: string, instance: string): KnownProvider | null =>
  store.workspaceDrivers(workspace)[instance] ?? DRIVERS[instance]?.provider ?? null;

export interface StartServer {
  readonly isConnected: boolean;
  readonly hasCatalog: boolean;
  readonly enabledInstances: readonly string[];
  /** The models of every enabled instance, by its ID. One that is not ready yet can have an empty list. */
  readonly offered?: ReadonlyMap<string, readonly ProviderModel[]>;
  /** Has T3 Code look at an instance now, and gives whether it said what it has. */
  readonly askAgain?: (instance: string) => Promise<boolean>;
  readonly drivers: Readonly<Record<string, KnownProvider>>;
  readonly agentOf: (instance: string) => CodingAgent | null;
  readonly read: (thread: string, signal: AbortSignal) => Promise<ThreadRead | null>;
}

export interface Parts {
  readonly store: TurnStore;
  readonly known: Pick<Store, "workspaces" | "workflows" | "saidOf" | "latestSaidAt"> & Partial<Pick<Store, "needsOf">>;
  readonly server: (workspace: string) => StartServer | undefined;
  /** Where everything stands. What is set aside is always that of the moment in it, also after another start was admitted. */
  readonly standing: () => Stands;
  readonly through: () => Seconds;
  readonly corrections: Corrections;
  readonly place: (workspace: string, thread: string) => Place | undefined;
  /** What work is for now that has no owner of its own. */
  readonly labelOf: (workspace: string, there: There) => Label;
  /** Whether budgets hold this workspace right now (limits set and workspace held). */
  readonly isHeld: (workspace: string) => boolean;
  readonly isRunning: (workspace: string, thread: string, run: string) => boolean;
  /** Whether a workspace's shell picture is `current`, `catching-up`, or `out-of-reach`. */
  readonly workspacePicture?: (workspace: string) => WorkspacePicture;
  /** Seam for ready-work launches; returns `null` when no open ready launch has this ID. */
  readonly launch?: LaunchLookup;
  /** Records a start's work type, and its owner when that was named, on its thread in `broam.db` off the hook path. */
  readonly labelThread: (workspace: string, thread: string, parts: { readonly owner?: Owner; readonly "work-type": WorkType }) => Promise<unknown>;
  /** Records a workflow name with the workspace and owner of its last start in `broam.db`. */
  readonly recordWorkflow: (workspace: string, workflow: string, owner: Owner, at?: Seconds) => Promise<unknown>;
  /** Notifies the rest of Broam when waiting starts or reservations change (`"freed"` also wakes held threads). */
  readonly onChanged?: (change: "refresh" | "freed") => void;
  readonly log: Log;
  readonly now: () => Seconds;
}

type Evaluated =
  | ({ readonly admitted: true; readonly chosen: Model } & Pick<StoredStart, "reserved" | "releases">)
  | { readonly admitted: false; readonly reasons: readonly Blocker[]; readonly reopens: Reopening | null };

/** Admits automated work, holds waiting starts and reservations, and hands each start's label and models to its run. */
export class Starts {
  readonly #parts: Parts;
  readonly #waiters = new Map<StartId, Set<() => void>>();
  readonly #labelling = new Set<StartId>();
  readonly #inspecting = new Set<string>();
  readonly #inspectAgain = new Set<string>();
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

  /** A start with what it is for now, by the rule for threads when nobody named that. */
  #asOfNow(start: StoredStart): StoredStart {
    return start.isNamed ? start : { ...start, owner: this.#parts.labelOf(start.workspace, thereOf(start)).owner.value ?? UNASSIGNED };
  }

  /** Active waiting starts for `going.held`. */
  waitingHeld(): Held[] {
    const now = this.#parts.now();
    return waitingStartsOf(
      this.#parts.store.activeWaitingStarts(now - WAITING_FOR).map((start) => this.#asOfNow(start)),
      (workspace, instance) => this.#providerOf(workspace, instance),
      (workspace) => this.#parts.isHeld(workspace),
      now,
    );
  }

  /** Live reservations of admitted starts for `going.claims` and `standing.claims`. */
  claims(): GoingClaim[] {
    const through = this.#parts.through();
    const now = this.#parts.now();
    return startClaimsOf(
      this.#parts.store.reservedStarts(through, now - BEGINS_WITHIN).map((start) => this.#asOfNow(start)),
      through,
      now,
      (start) => start.runId !== null && start.threadId !== null && this.#parts.server(start.workspace)?.isConnected === true && this.#parts.isRunning(start.workspace, start.threadId, start.runId),
      (workspace, thread, from) => this.#parts.store.runSpansOfThread(workspace, thread, from),
    );
  }

  /** Admitted starts currently holding a narrowed budget's one place (unbegun within the begin window, or with an unended run). */
  narrowedHolders(): NarrowedHolder[] {
    const now = this.#parts.now();
    const standing = this.#parts.standing();
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    const out: NarrowedHolder[] = [];
    for (const start of this.#parts.store.activeNarrowedStarts(now - BEGINS_WITHIN)) {
      if (!joined.has(start.workspace) || !this.#parts.isHeld(start.workspace) || start.chosen === null || start.admittedAt === null) continue;
      // In-progress runs in an out-of-reach workspace do not hold narrowed places; unbegun starts keep their 10-minute limit.
      if (start.runId !== null && this.#parts.workspacePicture?.(start.workspace) === "out-of-reach") continue;
      const provider = this.#providerOf(start.workspace, start.chosen.instance);
      if (provider === null) continue;
      const pools = drawnOn(standing, provider, start.chosen.model, this.#parts.corrections)
        .filter(({ kind, resetsAt }) => kind === "weekly" && resetsAt !== null)
        .map(({ id }) => id);
      if (pools.length === 0) continue;
      out.push({
        startId: start.id,
        workspace: start.workspace,
        thread: start.threadId ?? "",
        run: start.runId,
        at: start.admittedAt,
        budget: budgetFor(standing.division, this.#asOfNow(start).owner),
        pools,
      });
    }
    return out;
  }

  /** Durably clears reservations that have expired, been counted past their ending interval, or crossed a weekly reset. */
  settle(): number {
    return this.#parts.store.transaction(() => this.#settleReservationsInTx(this.#parts.now()));
  }

  /** Retries any background thread labeling or workflow recording interrupted by a restart (within the 5-week workflow retention window). */
  syncPending(): void {
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    const cutoff = this.#parts.now() - WORKFLOW_KEPT;
    for (const start of this.#parts.store.unlabelledBegunStarts()) {
      if (joined.has(start.workspace) && start.threadId !== null && this.#needsPendingLabel(start, start.threadId, start.runBeganAt ?? start.createdAt)) {
        this.#label(start, start.threadId);
      }
    }
    const existing = new Map(this.#parts.known.workflows(cutoff).map((one) => [`${one.workspace}\n${one.workflow}`, one]));
    const latest = new Map<string, StoredStart>();
    for (const start of this.#parts.store.workflowStarts(cutoff)) {
      if (!joined.has(start.workspace) || start.workflow === null) continue;
      latest.set(`${start.workspace}\n${start.workflow}`, start);
    }
    for (const [key, start] of latest) {
      const saved = existing.get(key);
      if (saved === undefined || start.createdAt > saved.at || (start.createdAt === saved.at && start.owner !== saved.owner)) {
        this.#track(this.#parts.recordWorkflow(start.workspace, start.workflow!, start.owner, start.createdAt), "A workflow is not recorded");
      }
    }
  }

  /** Records a server's provider drivers once its catalog arrives. Whoever says so has waiting starts reviewed. */
  providersChanged(workspace: string): void {
    const server = this.#parts.server(workspace);
    if (server?.hasCatalog) this.#parts.store.saveWorkspaceDrivers(workspace, server.drivers);
  }

  #settleReservationsInTx(now: Seconds): number {
    const standing = this.#parts.standing();
    const poolBeganAt = new Map<PoolId, Seconds | null>();
    for (const pool of standing.pools.values()) {
      if (pool.kind === "weekly") poolBeganAt.set(pool.id, pool.beganAt);
    }
    return this.#parts.store.settleReservations(this.#parts.through(), now - BEGINS_WITHIN, poolBeganAt, now - WEEK);
  }

  /**
   * Single FIFO admission pass shared by `review()`, `read()`, and `request()` inside the `TurnStore` transaction,
   * so polls and repeated or new requests never jump ahead of an older active waiting start.
   */
  #admitQueueInTx(
    now: Seconds,
    joined: ReadonlySet<string>,
  ): { readonly admitted: readonly StartId[]; readonly withdrawn: readonly StartId[]; readonly settledAny: boolean } {
    const settledAny = this.#settleReservationsInTx(now) > 0;
    const admitted: StartId[] = [];
    const withdrawn: StartId[] = [];
    // What each one that is admitted sets aside is gone for those behind it, also in this.
    const standing = this.#parts.standing();
    for (const stored of this.#parts.store.activeWaitingStarts(now - WAITING_FOR)) {
      if (!joined.has(stored.workspace)) continue;
      const start = this.#asOfNow(stored);
      if (start.owner !== stored.owner) this.#followWorkflow(start);
      if (start.launchId !== null && (this.#parts.launch?.(start.launchId) == null || this.#holderOf(start.launchId, start.workspace) !== null)) {
        // Its work was taken out of the order, or another start was admitted for it. Asked again, it is told so.
        this.#parts.store.putStart({ ...start, status: "withdrawn", withdrawnAt: now });
        withdrawn.push(start.id);
        continue;
      }
      const evaluated = this.#evaluate(start, now, standing);
      if (evaluated.admitted) {
        this.#admitInTx(start, evaluated, now);
        admitted.push(start.id);
      } else if (start.owner !== stored.owner) this.#parts.store.putStart(start);
    }
    return { admitted, withdrawn, settledAny };
  }

  /** Asks T3 Code once about each instance that lacks a name, because the list can be older than that. Gives those of which it did not say in time. */
  async #askAboutMissing(workspace: string, models: StartRequest["models"]): Promise<ReadonlySet<string>> {
    const server = this.#parts.server(workspace);
    if (server?.hasCatalog !== true) return new Set();
    const missing = new Set(models.filter(({ "provider-instance": instance, model }) => !server.enabledInstances.includes(instance) || modelNamed(model, server.offered?.get(instance)) === null).map((one) => one["provider-instance"]));
    const asked = await Promise.all([...missing].map(async (instance) => [instance, (await server.askAgain?.(instance)) ?? false] as const));
    return new Set(asked.flatMap(([instance, hasSaid]) => (hasSaid ? [] : [instance])));
  }

  /** Has the ready list know what a workflow's last start counts for once that is something else. */
  #followWorkflow({ id, workspace, workflow, owner, createdAt }: StoredStart): void {
    if (workflow === null || this.#parts.store.workflowStarts().findLast((one) => one.workspace === workspace && one.workflow === workflow)!.id !== id) return;
    this.#track(Promise.resolve().then(() => this.#parts.recordWorkflow(workspace, workflow, owner, createdAt)), "A workflow is not recorded");
  }

  /** Handles `POST /v1/starts`: idempotent by `(workspace, request-id)`, atomic FIFO admission and reservation. */
  async request(workspace: string, request: StartRequest): Promise<StartAnswer | StartRefusal> {
    if (request.delegated === true && request.thread !== undefined) {
      return { status: 400, error: { code: "invalid-request", message: "A delegated start creates a new thread and cannot name an existing thread." } };
    }
    const { store } = this.#parts;
    const unasked = store.startByRequest(workspace, request["request-id"]) === null ? await this.#askAboutMissing(workspace, request.models) : new Set<string>();
    let admittedIds: readonly StartId[] = [];
    let workflowRecord: { readonly workflow: string; readonly owner: Owner; readonly at: Seconds } | null = null;
    let notify: "refresh" | "freed" | null = null;

    const outcome = store.transaction((): StartAnswer | StartRefusal => {
      const now = this.#parts.now();
      const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
      // A person can have removed it while T3 Code was asked. Everything else that decides is read from here on, too.
      if (!joined.has(workspace)) return UNKNOWN_TOKEN;

      const settleAndAnswer = (target: StoredStart, changedWaiting: boolean): StartAnswer | StartRefusal => {
        const queue = this.#admitQueueInTx(now, joined);
        admittedIds = queue.admitted;
        const current = store.start(target.id)!;
        if (current.status === "withdrawn") return this.#afterLaunch(current);
        if (current.status === "admitted") {
          notify = queue.admitted.length > 0 || queue.settledAny || Object.keys(current.reserved).length > 0 ? "refresh" : null;
          return this.#admittedAnswer(current);
        }
        const evaluated = this.#evaluate(current, now);
        if (evaluated.admitted) {
          const admitted = this.#admitInTx(current, evaluated, now);
          admittedIds = [...admittedIds, admitted.id];
          notify = "refresh";
          return this.#admittedAnswer(admitted);
        }
        notify = changedWaiting || queue.admitted.length > 0 || queue.settledAny ? "refresh" : null;
        return this.#waitingAnswer(current, evaluated.reasons, evaluated.reopens);
      };

      const existing = store.startByRequest(workspace, request["request-id"]);
      if (existing !== null) {
        if (existing.status === "admitted") return this.#admittedAnswer(existing);
        if (existing.status === "withdrawn") {
          if (existing.launchId !== null) {
            const checked = this.#checkLaunch(workspace, existing.isNamed ? existing.owner : null, existing.workflow, existing.models, existing.launchId);
            if ("status" in checked) return checked;
            if (checked.holder !== null) return this.#admittedAnswer(checked.holder);
          }
          const revived: StoredStart = {
            ...existing,
            status: "waiting",
            createdAt: now,
            lastAskedAt: now,
            admittedAt: null,
            chosen: null,
            threadId: null,
            commandId: null,
            messageId: null,
            reserved: {},
            releases: {},
            withdrawnAt: null,
          };
          store.reviveStart(revived);
          return settleAndAnswer(revived, true);
        }
        // Existing waiting start: refresh lastAskedAt and run the shared FIFO admission pass.
        const wasInactive = this.#askedAgainInTx(existing, now);
        return settleAndAnswer(store.start(existing.id)!, wasInactive);
      }

      const server = this.#parts.server(workspace);
      const offered: NonNullable<StartServer["offered"]> = (server?.hasCatalog === true ? server.offered : undefined) ?? new Map();
      const named = request.models.map(({ "provider-instance": instance, model }) => ({ instance, asked: model, model: modelNamed(model, offered.get(instance)) }));
      const models: Model[] = named.map(({ instance, asked, model }) => ({ instance, model: model ?? asked }));
      if (server?.hasCatalog === true) {
        const enabled = new Set(server.enabledInstances);
        const unknown = models.find(({ instance }) => !enabled.has(instance));
        if (unknown !== undefined) {
          const has = server.enabledInstances.length === 0 ? "" : ` It has ${listed(server.enabledInstances)}.`;
          return { status: 422, error: { code: "unknown-provider-instance", message: `This workspace has no provider instance "${unknown.instance}".${has}${ASK_AGAIN}` } };
        }
      }
      const unknownModels = named.filter(({ instance, model }) => model === null && !unasked.has(instance));
      if (unknownModels.length > 0) {
        const said = unknownModels.map(({ instance, asked }) => `${instance} has no model "${asked}". It has ${listed(offered.get(instance)!.filter(({ isLegacy }) => !isLegacy).map(({ slug }) => slug))}.`);
        return { status: 422, error: { code: "unknown-model", message: `${said.join(" ")}${ASK_AGAIN}` } };
      }

      let owner = request.owner;
      if (request["launch-id"] !== undefined) {
        const checked = this.#checkLaunch(workspace, owner ?? null, request.workflow ?? null, models, request["launch-id"]);
        if ("status" in checked) return checked;
        if (checked.holder !== null) return this.#admittedAnswer(checked.holder);
        // What is released for an owner's work belongs to the threads with its label. A workflow's run can go by what covers it.
        const { launch } = checked;
        if (launch.workflow === null || (request.thread === undefined && request.project === undefined && request.delegated !== true)) owner ??= launch.owner;
      }

      const id = startIdOf(workspace, request["request-id"]);
      const created = this.#asOfNow({
        id,
        workspace,
        requestId: request["request-id"],
        owner: owner ?? UNASSIGNED,
        isNamed: owner !== undefined,
        project: request.project ?? null,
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
        releases: {},
        runId: null,
        runBeganAt: null,
        runEndedAt: null,
        labelledAt: null,
        withdrawnAt: null,
      });
      if (created.workflow !== null) workflowRecord = { workflow: created.workflow, owner: created.owner, at: now };
      store.putStart(created);
      return settleAndAnswer(created, true);
    });

    for (const id of admittedIds) this.#wake(id);
    // Record workflow history asynchronously off the decision path; syncPending recovers any crash before commit.
    if (workflowRecord !== null && !("error" in outcome)) {
      const { workflow, owner, at } = workflowRecord;
      this.#track(this.#parts.recordWorkflow(workspace, workflow, owner, at), "A workflow is not recorded");
    }
    if (notify !== null) this.#parts.onChanged?.(notify);
    return outcome;
  }

  /** Keeps that a waiting start was asked for. One that nobody had asked for in ten minutes has lost its place, so it goes behind those that wait. Gives whether it had. */
  #askedAgainInTx(start: StoredStart, now: Seconds): boolean {
    const hasLostPlace = now >= start.lastAskedAt + WAITING_FOR;
    if (hasLostPlace) this.#parts.store.reviveStart({ ...start, createdAt: now, lastAskedAt: now });
    else this.#parts.store.touchStartAsked(start.id, Math.max(start.lastAskedAt, now));
    return hasLostPlace;
  }

  /** Handles `GET /v1/starts/{start}?wait=N`: returns immediately if admitted, or waits up to `waitSeconds`. */
  async read(workspace: string, id: StartId, waitSeconds: number, signal?: AbortSignal): Promise<StartAnswer | StartRefusal> {
    const deadline = Date.now() + waitSeconds * 1000;
    let notifiedRevive = false;
    for (;;) {
      let admittedIds: readonly StartId[] = [];
      let settledAny = false;
      let shouldRevive = false;
      const snapshot = this.#parts.store.transaction((): StartAnswer | StartRefusal | { readonly waiting: WaitingStart } => {
        const now = this.#parts.now();
        const joined = new Set(this.#parts.known.workspaces().map(({ id: ws }) => ws));
        if (!joined.has(workspace)) {
          return UNKNOWN_TOKEN;
        }
        const current = this.#parts.store.startOfWorkspace(workspace, id);
        if (current === null) return UNKNOWN_START;
        if (current.status === "withdrawn") return this.#afterLaunch(current);
        if (current.status === "admitted") return this.#admittedAnswer(current);
        if (this.#askedAgainInTx(current, now)) shouldRevive = true;

        const queue = this.#admitQueueInTx(now, joined);
        admittedIds = queue.admitted;
        settledAny = queue.settledAny;

        const after = this.#parts.store.startOfWorkspace(workspace, id)!;
        if (after.status === "admitted") return this.#admittedAnswer(after);
        if (after.status === "withdrawn") return this.#afterLaunch(after);
        const evaluated = this.#evaluate(after, now);
        if (evaluated.admitted) {
          const admitted = this.#admitInTx(after, evaluated, now);
          admittedIds = [...admittedIds, admitted.id];
          return this.#admittedAnswer(admitted);
        }
        return { waiting: this.#waitingAnswer(after, evaluated.reasons, evaluated.reopens) };
      });

      for (const admittedId of admittedIds) this.#wake(admittedId);
      if (admittedIds.length > 0) {
        this.#parts.onChanged?.("refresh");
      } else if (settledAny) {
        this.#parts.onChanged?.("freed");
      } else if (shouldRevive && !notifiedRevive) {
        notifiedRevive = true;
        this.#parts.onChanged?.("refresh");
      }
      if (!("waiting" in snapshot)) return snapshot;
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted || this.#stop.signal.aborted) return snapshot.waiting;

      const { reopens } = snapshot.waiting;
      const reopensMs = reopens === null ? 0 : Date.parse(reopens.at) - this.#parts.now() * 1000;
      const waitMs = Math.max(1, Math.min(left, reopensMs > 0 ? reopensMs + 50 : left));
      await this.#waitForWake(id, waitMs, signal);
    }
  }

  /**
   * Handles `DELETE /v1/starts/{start}`: stops waiting or releases an unbegun admission immediately.
   * Once the start's run has begun, withdrawal is refused with `409 start-begun` and frees nothing.
   */
  withdraw(workspace: string, id: StartId): StartRefusal | null {
    const { store } = this.#parts;
    let freed = false;
    const refused = store.transaction((): StartRefusal | null => {
      const current = store.startOfWorkspace(workspace, id);
      if (current === null || current.status === "withdrawn") {
        return UNKNOWN_START;
      }
      if (current.runId !== null) {
        return {
          status: 409,
          error: {
            code: "start-begun",
            message:
              current.threadId === null
                ? "This start's run has already begun, so withdrawing it frees nothing."
                : `This start's run has already begun in thread ${current.threadId}, so withdrawing it frees nothing.`,
          },
        };
      }
      const now = this.#parts.now();
      freed = current.status === "waiting" || current.status === "admitted" || Object.keys(current.reserved).length > 0;
      store.putStart({ ...current, status: "withdrawn", reserved: {}, releases: {}, withdrawnAt: now });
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
    const { admitted, withdrawn, settledAny } = this.#parts.store.transaction(() => this.#admitQueueInTx(now, joined));
    for (const id of [...admitted, ...withdrawn]) this.#wake(id);
    if (admitted.length > 0) this.#parts.onChanged?.("refresh");
    else if (settledAny) this.#parts.onChanged?.("freed");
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
      startId: matched.id,
      run,
      isAutomation: true,
      ...(reservedPools === undefined ? {} : { reservedPools }),
      ...(needsLabel ? { label: labelOf(matched) } : {}),
    };
  }

  /**
   * Matches a run synchronously on the hook path (`Turns.#decide`): records run evidence in `TurnStore` strictly on
   * Broam's own clock, starts background thread labeling if needed, and returns live reserved pools plus any pending
   * start label.
   */
  matchRun(workspace: string, thread: Pick<Thread, "id" | "parent">, run: Pick<RunRead, "id" | "message">, at?: Seconds): TurnStartContext | null {
    // Broam's own follow-up messages (questions, post-question carry-ons, continuations, overrides, and moves) are
    // decided at the hook like any other run and never claim or inherit a start's reservation.
    if (run.message.startsWith("broam:")) return null;
    const { store } = this.#parts;
    let labelStart: StoredStart | null = null;
    let result: TurnStartContext | null = null;
    store.transaction(() => {
      const now = at ?? this.#parts.now();
      let matched: StoredStart | null = null;
      const byMsg = store.startByMessage(workspace, run.message);
      if (
        byMsg !== null &&
        !byMsg.delegated &&
        byMsg.owner !== "" &&
        byMsg.threadId === thread.id &&
        (byMsg.status === "admitted" || this.#countsAfterAll(byMsg)) &&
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
            byDel.status === "admitted" &&
            (byDel.threadId === null || byDel.threadId === thread.id) &&
            (byDel.runId === null || byDel.runId === run.id)
          ) {
            matched = byDel;
          }
        }
      }
      if (matched === null) return;

      const expiredBeforeBegin = isExpiredBeforeBegin(matched, now);
      const hasLiveReservation =
        !expiredBeforeBegin &&
        matched.runEndedAt === null &&
        Object.keys(matched.reserved).length > 0;
      const reservedPools = hasLiveReservation ? this.#liveReservedPools(matched) : undefined;
      if (matched.runId === null) {
        store.markStartBegun(matched.id, thread.id, run.id, now, run.message, expiredBeforeBegin);
      } else if (matched.messageId === null && run.message !== "") {
        store.setStartMessageId(matched.id, run.message);
      }
      const needsLabel = this.#needsPendingLabel(matched, thread.id, matched.runBeganAt ?? now);
      if (needsLabel) labelStart = matched;
      result = {
        startId: matched.id,
        run: run.id,
        isAutomation: true,
        ...(reservedPools === undefined ? {} : { reservedPools }),
        ...(needsLabel ? { label: labelOf(matched) } : {}),
      };
    });
    if (labelStart !== null) this.#label(labelStart, thread.id);
    return result;
  }

  /** Weekly pools on which room is set aside for an admitted start in its budget or a loan, for the present period (never across a reset). What a ready release is to pay for depends on that. */
  #liveReservedPools(start: Pick<StoredStart, "admittedAt" | "reserved" | "releases">): ReadonlySet<PoolId> | undefined {
    const pools = this.#parts.standing().pools;
    const live = Object.keys(start.reserved).filter((poolId) => {
      const beganAt = pools.get(poolId)?.beganAt ?? null;
      return start.releases[poolId] === undefined && start.admittedAt !== null && isOfPeriod({ at: start.admittedAt }, beganAt);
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
          (!start.isNamed || this.#parts.known.saidOf(start.workspace, threadId, "owner") === start.owner) &&
          this.#parts.known.saidOf(start.workspace, threadId, "work-type") === start.workType))
    ) {
      this.#parts.store.markStartLabelled(start.id, saidAt);
      return false;
    }
    return true;
  }

  #observeStartRun(
    start: StoredStart,
    threadId: string,
    run: { readonly id: string; readonly isOver: boolean; readonly began?: Milliseconds; readonly endedAt?: Milliseconds | null; readonly instance?: string; readonly message?: string | null },
    now: Seconds,
    toLabel: { readonly start: StoredStart; readonly threadId: string }[],
  ): void {
    const { store } = this.#parts;
    const instance = run.instance ?? start.chosen?.instance;
    const provider = instance === undefined ? null : this.#providerOf(start.workspace, instance);
    store.markStartBegun(start.id, threadId, run.id, now, run.message || null, isExpiredBeforeBegin(start, now));
    const classified = classifyRunSpan(
      { id: run.id, message: run.message ?? start.messageId ?? "" },
      {
        question: store.question(start.workspace, threadId),
        presses: this.#parts.known.needsOf?.(start.workspace, threadId) ?? [],
        starts: store.startsOfThread(start.workspace, threadId),
      },
    );
    store.recordRunBegan(start.workspace, threadId, run.id, now, {
      provider,
      model: start.chosen?.model ?? null,
      origin: classified.kind === "asked" ? "person" : "automation",
      ...classified,
      needAdmittedAt: null,
      beganMs: run.began ?? now * 1000,
    });
    if (run.isOver) {
      store.markStartRunEnded(start.id, now);
      store.recordRunEnded(start.workspace, threadId, run.id, now, run.endedAt ?? now * 1000);
    }
    if (this.#needsPendingLabel(start, threadId, now)) toLabel.push({ start, threadId });
  }

  /** Tracks start runs from T3 Code's shell updates: observes runs that began without a hook and records run ends only with evidence about each run, strictly on Broam's own clock. */
  heard(workspace: string, seen: readonly ThreadSeen[], isWhole = false, gone: readonly string[] = []): void {
    const { store } = this.#parts;
    const toLabel: { readonly start: StoredStart; readonly threadId: string }[] = [];
    const toInspect = new Set<string>();
    let endedAny = false;

    store.transaction(() => {
      const now = this.#parts.now();

      for (const one of seen) {
        if (one.isDeleted === true) {
          if (store.endThreadRuns(workspace, one.id, now)) endedAny = true;
          store.markDelegatedChildGone(workspace, one.id);
          continue;
        }

        for (const start of store.unendedStartsForThread(workspace, one.id)) {
          if (start.runId === null) continue;
          if (one.latest?.id === start.runId && one.latest.isOver) {
            store.markStartRunEnded(start.id, now);
            store.recordRunEnded(workspace, one.id, start.runId, now, one.latest.endedAt);
            endedAny = true;
          } else if (one.active !== start.runId) {
            toInspect.add(one.id);
          }
        }
        for (const runId of store.unendedRunSpansOfThread(workspace, one.id)) {
          if (one.latest?.id === runId && one.latest.isOver) {
            store.recordRunEnded(workspace, one.id, runId, now, one.latest.endedAt);
          } else if (one.active !== runId) {
            toInspect.add(one.id);
          }
        }

        if (one.parent !== null) {
          const reqId = delegatedRequestIdOf(one.id);
          if (reqId !== null) {
            const start = store.startByRequest(workspace, reqId);
            if (start !== null && start.delegated && start.forThread === one.parent && start.status === "admitted" && start.runId === null) {
              const hasPresses = (this.#parts.known.needsOf?.(workspace, one.id) ?? []).length > 0;
              if (!hasPresses && one.latest !== null && one.latest.hasBegun) this.#observeStartRun(start, one.id, { ...one.latest, instance: one.model.instance }, now, toLabel);
              else if (one.active !== null || one.latest !== null) toInspect.add(one.id);
            }
          }
        }
        if (one.active !== null || one.latest !== null) {
          const unbegun = store.unbegunStartsForThread(workspace, one.id).filter((s) => !s.delegated && s.owner !== "" && s.messageId !== null);
          if (unbegun.length > 0) toInspect.add(one.id);
        }
      }

      for (const id of gone) {
        if (
          store.unendedStartsForThread(workspace, id).length > 0 ||
          store.unendedRunSpansOfThread(workspace, id).length > 0 ||
          store.seenDelegatedStartsForThread(workspace, id).length > 0
        ) {
          toInspect.add(id);
        }
      }

      if (isWhole) {
        const present = new Set(seen.map(({ id }) => id));
        for (const start of store.unendedStartsOfWorkspace(workspace)) {
          if (start.threadId !== null && !present.has(start.threadId)) toInspect.add(start.threadId);
        }
        for (const span of store.unendedRunSpansOfWorkspace(workspace)) {
          if (!present.has(span.thread)) toInspect.add(span.thread);
        }
        for (const start of store.seenDelegatedStartsOfWorkspace(workspace)) {
          if (start.threadId !== null && !present.has(start.threadId)) toInspect.add(start.threadId);
        }
      }
    });

    for (const { start, threadId } of toLabel) this.#label(start, threadId);
    if (endedAny) {
      this.review();
      this.#parts.onChanged?.("freed");
    }
    for (const threadId of toInspect) this.#inspectThread(workspace, threadId);
  }

  #inspectThread(workspace: string, threadId: string): void {
    const key = `${workspace}\n${threadId}`;
    if (this.#inspecting.has(key)) {
      this.#inspectAgain.add(key);
      return;
    }
    this.#inspecting.add(key);
    this.#track(
      (async () => {
        try {
          const server = this.#parts.server(workspace);
          if (server === undefined) return;
          const observed = await readObserved(() => server.read(threadId, AbortSignal.any([this.#stop.signal, AbortSignal.timeout(PATIENCE)])), this.#parts.now);
          if (observed === undefined) return;
          const { found, at: now } = observed;
          const toLabel: { readonly start: StoredStart; readonly threadId: string }[] = [];
          let endedAny = false;
          this.#parts.store.transaction(() => {
            if (found === null) {
              if (this.#parts.store.endThreadRuns(workspace, threadId, now)) endedAny = true;
              this.#parts.store.markDelegatedChildGone(workspace, threadId);
              return;
            }
            for (const start of this.#parts.store.unbegunStartsForThread(workspace, threadId)) {
              if (start.delegated || start.owner === "" || start.messageId === null || (start.status !== "admitted" && !this.#countsAfterAll(start))) continue;
              const run = found.runs.find((one) => one.message === start.messageId && one.hasBegun);
              if (run !== undefined) {
                this.#observeStartRun(start, threadId, run, now, toLabel);
                if (run.isOver) endedAny = true;
              }
            }
            if (found.thread.parent !== null) {
              const reqId = delegatedRequestIdOf(threadId);
              if (reqId !== null) {
                const start = this.#parts.store.startByRequest(workspace, reqId);
                const run =
                  start !== null && start.delegated && start.forThread === found.thread.parent && start.status === "admitted" && start.runId === null
                    ? found.runs.find((one) => one.hasBegun && !one.message.startsWith("broam:"))
                    : undefined;
                if (start !== null && run !== undefined) {
                  this.#observeStartRun(start, threadId, run, now, toLabel);
                  if (run.isOver) endedAny = true;
                }
              }
            }
            if (recordRunsFromRead(this.#parts.store, workspace, found, now, null, {
              providerOf: (instance) => this.#providerOf(workspace, instance),
              presses: this.#parts.known.needsOf?.(workspace, threadId) ?? [],
              questionHeldRun: (number) => {
                const row = this.#parts.store.question(workspace, threadId);
                if (row !== null && row.number === number) return row.heldRun;
                return this.#parts.known.needsOf?.(workspace, threadId).find((one) => one.number === number)?.heldRun ?? null;
              },
            })) endedAny = true;
          });
          for (const item of toLabel) this.#label(item.start, item.threadId);
          if (endedAny) {
            this.review();
            this.#parts.onChanged?.("freed");
          }
        } finally {
          this.#inspecting.delete(key);
          if (this.#inspectAgain.delete(key) && !this.#stop.signal.aborted) this.#inspectThread(workspace, threadId);
        }
      })(),
      `A start's thread ${threadId} is not inspected`,
    );
  }

  #label(start: Pick<StoredStart, "id" | "workspace" | "owner" | "isNamed" | "workType">, threadId: string): void {
    if (this.#labelling.has(start.id)) return;
    this.#labelling.add(start.id);
    this.#track(
      this.#parts
        .labelThread(start.workspace, threadId, { ...(start.isNamed ? { owner: start.owner } : {}), "work-type": start.workType })
        .then(() => {
          if (this.#parts.known.workspaces().some(({ id }) => id === start.workspace)) {
            this.#parts.store.markStartLabelled(start.id, this.#parts.now());
          }
        })
        .finally(() => this.#labelling.delete(start.id)),
      `A start's thread ${threadId} is not labelled`,
    );
  }

  #checkLaunch(
    workspace: string,
    /** `null` when the caller did not name one. */
    owner: Owner | null,
    workflow: string | null,
    models: readonly Model[],
    launchId: string,
  ): { readonly holder: StoredStart | null; readonly launch: Launch } | StartRefusal {
    const launch = this.#parts.launch?.(launchId) ?? null;
    const all = this.#parts.store.startsByLaunch(launchId);
    if (launch === null || all.some((one) => one.runId !== null)) {
      return LAUNCH_OVER;
    }
    // Check item contract first so a refused workspace takes nothing.
    if (owner !== null && owner !== launch.owner) {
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
    const holder = this.#holderOf(launchId, workspace);
    if (holder !== null && holder.workspace !== workspace) {
      const name = this.#parts.known.workspaces().find(({ id }) => id === holder.workspace)?.name ?? holder.workspace;
      return { status: 409, error: { code: "launch-taken", message: `The workspace ${name} already starts this ready work.` } };
    }
    return { holder, launch };
  }

  /**
   * The start that has some ready work, as a workspace that asks for it finds it. One that waits has nothing yet. The
   * workspace of the one that was admitted gets that one however long ago it was, because T3 Code begins its command
   * once. Another gets the work when nobody has asked for that one for long, and only when the thread that may still
   * begin can be refused then: budgets hold its workspace, and the thread is known by its start.
   */
  #holderOf(launchId: string, workspace: string): StoredStart | null {
    const holder = this.#parts.store.startsByLaunch(launchId).find((one) => one.status === "admitted");
    if (holder === undefined) return null;
    const isLeft = holder.runId === null && !holder.delegated && this.#parts.now() >= Math.max(holder.lastAskedAt, holder.admittedAt ?? 0) + CLAIMED_FOR;
    return holder.workspace !== workspace && isLeft && this.#parts.isHeld(holder.workspace) ? null : holder;
  }

  /** The start that got the ready work of one that had been admitted for it before. */
  #successorOf({ id, status, launchId }: StoredStart): StoredStart | null {
    if (status !== "withdrawn" || launchId === null) return null;
    return this.#parts.store.startsByLaunch(launchId).find((one) => one.id !== id && one.status === "admitted") ?? null;
  }

  /** Whether the thread of a start that was ended is the one that does its ready work, because no other start has that. */
  #countsAfterAll(start: StoredStart): boolean {
    return start.status === "withdrawn" && start.launchId !== null && this.#successorOf(start) === null;
  }

  /**
   * Why a turn may not begin however much room there is: it is the first of a start whose ready work another workspace
   * has got since. `null` for any other. Without a message it is the first turn of a thread that T3 Code does not show yet.
   */
  takenFrom(workspace: string, thread: string, message: string | null): string | null {
    const { store, known } = this.#parts;
    const start = message === null ? store.unbegunStartsForThread(workspace, thread).find(({ requestedThread }) => requestedThread === null) : store.startByMessage(workspace, message);
    const successor = start == null || start.threadId !== thread ? null : this.#successorOf(start);
    if (successor === null) return null;
    return `This ready work went to the workspace ${known.workspaces().find(({ id }) => id === successor.workspace)?.name ?? successor.workspace}`;
  }

  /** What a start that was ended is told: who has its launch, that its work is over, or that it has to be asked for again. */
  #afterLaunch({ workspace, owner, isNamed, workflow, models, launchId }: StoredStart): StartAnswer | StartRefusal {
    if (launchId === null) return UNKNOWN_START;
    const checked = this.#checkLaunch(workspace, isNamed ? owner : null, workflow, models, launchId);
    if ("status" in checked) return checked.status === 409 ? checked : UNKNOWN_START;
    return checked.holder === null ? UNKNOWN_START : this.#admittedAnswer(checked.holder);
  }

  #admitInTx(start: StoredStart, { chosen, reserved, releases }: Extract<Evaluated, { readonly admitted: true }>, now: Seconds): StoredStart {
    const ids = start.delegated ? { threadId: null, commandId: null, messageId: null } : idsOfStart(start.id, start.requestedThread);
    const admitted: StoredStart = {
      ...start,
      status: "admitted",
      admittedAt: now,
      chosen,
      ...ids,
      reserved,
      releases,
      withdrawnAt: null,
    };
    this.#parts.store.putStart(admitted);
    // Another workspace had its ready work for too long, and has it no more.
    for (const before of start.launchId === null ? [] : this.#parts.store.startsByLaunch(start.launchId)) {
      if (before.id !== start.id && before.status === "admitted") this.#parts.store.putStart({ ...before, status: "withdrawn", reserved: {}, releases: {}, withdrawnAt: now });
    }
    return admitted;
  }

  #evaluate(start: StoredStart, now: Seconds, standing = this.#parts.standing()): Evaluated {
    const isCurrent = isCurrentStanding(standing, now);
    const isHeld = this.#parts.isHeld(start.workspace) && isCurrent;
    const { corrections } = this.#parts;
    const overrideThread = start.delegated ? start.forThread : start.requestedThread;
    const overrideScope = overrideThread === null
      ? {}
      : { thread: { workspace: start.workspace, thread: overrideThread }, ancestors: ancestorsFrom(start.workspace, overrideThread, this.#parts.place) };
    const candidates = start.models.map((choice) => ({ ...choice, provider: this.#providerOf(start.workspace, choice.instance) }));

    const open: { readonly instance: string; readonly model: string; readonly provider: KnownProvider | null; readonly readyPools?: ReadonlyMap<PoolId, string> }[] = [];
    const blockedReasons: Blocker[] = [];
    /** When each model is free, or `null` for one that can be at any moment. */
    const reopenings: (Reopening | null)[] = [];
    const seenReasons = new Set<string>();
    const addReason = (reason: Blocker): void => {
      const key = `${reason.kind}\n${reason.pool}\n${reason.text}`;
      if (!seenReasons.has(key)) {
        seenReasons.add(key);
        blockedReasons.push(reason);
      }
    };

    if (start.launchId !== null) {
      const launch = this.#holderOf(start.launchId, start.workspace) === null ? (this.#parts.launch?.(start.launchId) ?? null) : null;
      const allowedProviders = launch?.providers == null ? null : new Set(launch.providers);
      for (const candidate of candidates) {
        if (allowedProviders !== null && (candidate.provider === null || !allowedProviders.has(candidate.provider))) continue;
        const weekly = candidate.provider === null ? [] : drawnOn(standing, candidate.provider, candidate.model, corrections).filter((pool) => pool.kind === "weekly");
        // A pool whose week has not begun has no release either, so nothing says that anything of it would be left over.
        const hasOpenAllowance = launch !== null && isCurrent && weekly.length > 0 && weekly.every(({ id }) => launch.openPools.has(id));
        if (!hasOpenAllowance) {
          if (candidate.provider !== null) {
            const ordinary = decide(
              standing,
              { owner: start.owner, "work-type": start.workType, provider: candidate.provider, model: candidate.model, isHeld: true, isStart: true, ...overrideScope },
              corrections,
            );
            ordinary.reasons.forEach(addReason);
          }
          const pool = weekly[0];
          addReason({ kind: "budget", text: "No ready release is open on this provider right now", pool: pool?.id ?? `${candidate.provider ?? "unknown"}/7d` });
          // It waits for one whatever else is over, and nobody knows whether and when one opens.
          reopenings.push(null);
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
          reopenings.push(decision.reopens);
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
            reopenings.push(null);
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
          reopenings.push(decision.reopens);
        }
      }
    }

    if (open.length > 0) {
      const budget = budgetFor(standing.division, start.owner);
      const picked = furthestBehind(standing, budget, open, corrections)!;
      const aside =
        picked.provider === null
          ? { reserved: {}, releases: {} }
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
      return { admitted: true, chosen: { instance: picked.instance, model: picked.model }, ...aside };
    }

    // One of the models is enough, so it is the earliest, and no known one when a model has none.
    const earliest = reopenings.length === 0
      ? null
      : reopenings.reduce((best, one) => {
          if (one === null || best === null) return null;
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

  /** What an answer says of any start: what it was decided for, and the budget that this counts in. */
  #answered({ id, requestId, owner }: StoredStart): Pick<WaitingStart, "start" | "request-id" | "owner" | "budget"> {
    const { division } = this.#parts.standing();
    const budget = budgetFor(division, owner);
    return { start: id, "request-id": requestId, owner, budget: { id: budget, name: budgetName(division, budget) } };
  }

  #admittedAnswer(start: StoredStart): AdmittedStart | AdmittedDelegation {
    // Its workspace is there and can begin it, so nobody else gets its ready work for now.
    if (start.launchId !== null) this.#parts.store.touchStartAsked(start.id, this.#parts.now());
    const provider = this.#providerOf(start.workspace, start.chosen!.instance);
    const base = { ...this.#answered(start), status: "admitted", model: { "provider-instance": start.chosen!.instance, model: start.chosen!.model }, ...(this.#parts.standing().unread.some(({ provider: unread }) => unread === provider) ? { "is-unread": true as const } : {}) } as const;
    if (start.delegated) return { ...base, dispatch: "delegation", ...(start.threadId === null ? {} : { "thread-id": start.threadId }) };
    return { ...base, dispatch: "caller", "thread-id": start.threadId!, "command-id": start.commandId!, "message-id": start.messageId! };
  }

  #waitingAnswer(start: StoredStart, reasons: readonly Blocker[], reopens: Reopening | null): WaitingStart {
    return { ...this.#answered(start), status: "waiting", reasons, reopens };
  }
}

/** What the first turn of a start's thread is decided as before its label is written. An owner that nobody named is what holds for the thread. */
const labelOf = ({ isNamed, owner, workType }: StoredStart): NonNullable<TurnStartContext["label"]> => ({ ...(isNamed ? { owner } : {}), workType });
