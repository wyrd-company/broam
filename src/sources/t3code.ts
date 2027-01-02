import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { generateDpopKey, memoryCredentialStore, T3AuthError, T3Client, T3ConnectionError, T3DecodeError, T3HttpError, T3InterruptedError, T3NotFoundError, T3RpcError, type CredentialStore, type StoredCredentials } from "@wyrd-company/t3code-lib";

import type { CodingAgent, KnownProvider } from "../interface/v0-2/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { repoOf } from "../labels/repo.ts";
import type { LimitReading, Project, Store, Thread } from "../store/store.ts";
import type { GoOn, LimitReached, Milliseconds, RunRead, ThreadRead, ThreadSeen } from "../turns/types.ts";
import { retryLostRead } from "./reach.ts";
import { DRIVERS, sessionDigest } from "./sessions.ts";

/** One model that a T3 Code provider instance offers, with the name T3 Code shows for it. */
export interface ProviderModel {
  readonly slug: string;
  /** Other names that T3 Code takes for it. */
  readonly aliases?: readonly string[];
  /** The thinking levels with which T3 Code takes a name of Antigravity. */
  readonly thinking?: readonly string[];
  readonly name: string;
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
}

/** One provider instance of a T3 Code server that Broam can hold. */
export interface ProviderInstanceInfo {
  readonly instance: string;
  readonly name: string;
  readonly provider: KnownProvider;
  readonly isAvailable: boolean;
  readonly models: readonly ProviderModel[];
  readonly defaultModel: ProviderModel | null;
}

function stripLeadingQualifier(value: string, qualifier: string | undefined): string {
  const trimmed = qualifier?.trim();
  if (!trimmed) return value;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return value.replace(new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu"), "").trim() || value;
}

/** The name that T3 Code shows for a model in its picker. */
export function displayModelName(model: { readonly name: string; readonly shortName?: string | undefined; readonly subProvider?: string | undefined }): string {
  return stripLeadingQualifier(model.shortName || model.name, model.subProvider);
}

/** Picks the default model of a provider instance from its catalog, preferring a non-legacy default. */
export function defaultModelOf(models: readonly ProviderModel[]): ProviderModel | null {
  return models.find(({ isDefault, isLegacy }) => isDefault && !isLegacy) ?? models.find(({ isDefault }) => isDefault) ?? models.find(({ isLegacy }) => !isLegacy) ?? models[0] ?? null;
}

/** How long T3 Code can take to look at an instance again. The caller of a start waits for five seconds. */
const ANSWERS_IN = 3000;

function modelOf(driver: string, { slug, aliases, isDefault, isLegacy, capabilities, ...names }: ProviderStatus["models"][number]): ProviderModel {
  const levels = driver === "antigravity" ? (capabilities?.optionDescriptors ?? []).flatMap((one) => ("role" in one && one.type === "select" && one.role === "reasoning" ? one.options.map(({ id }) => id) : [])) : [];
  return { slug, ...(aliases === undefined ? {} : { aliases }), ...(levels.length === 0 ? {} : { thinking: levels }), name: displayModelName(names), isDefault: isDefault === true, isLegacy: isLegacy === true };
}

/** What Broam needs of a T3 Code server: to read its threads, and to continue them. */
const SCOPES: ("orchestration:read" | "orchestration:operate")[] = ["orchestration:read", "orchestration:operate"];

type Shell = Awaited<ReturnType<T3Client["shell"]["snapshot"]>>;
type ProviderStatus = Awaited<ReturnType<T3Client["server"]["providers"]>>[number];
type ThreadId = Parameters<T3Client["threads"]["detail"]>[0];
type Dispatched = Parameters<T3Client["threads"]["dispatcher"]["dispatch"]>[0];
type Projection = Awaited<ReturnType<T3Client["threads"]["projection"]>>;

const seconds = (time: string): Seconds => Math.floor(Date.parse(time) / 1000);

/** What the list and the thread itself have in common. */
type Described = Pick<Shell["threads"][number], "id" | "projectId" | "title" | "lineage" | "group">;
const describedOf = (workspace: string, { id, projectId: project, title, lineage, group }: Described): Omit<Thread, "latestRun" | "latestRunAt"> => ({
  workspace,
  id,
  project,
  title,
  // A fork is a conversation of its own, and not work that its parent started.
  parent: lineage.relationshipToParent === "fork" ? null : lineage.parentThreadId,
  group: group ? { id: group.id, name: group.name } : null,
});

const threadOf = (workspace: string, shell: Shell["threads"][number]): Thread => ({
  ...describedOf(workspace, shell),
  // T3 Code knows the conversation of a run only some time after it began, so the thread is looked at again when it is over.
  latestRun: shell.latestRunId === null ? null : `${shell.latestRunId}${shell.activeRunId === null ? "" : " in progress"}`,
  latestRunAt: shell.latestRunId === null ? null : seconds(shell.latestRunRequestedAt ?? shell.updatedAt),
  model: { instance: shell.modelSelection.instanceId, model: shell.modelSelection.model },
});

/** How long a connection that went takes to come back: 2.25 seconds at least. It is longer than a look at a thread counts, so nothing is sent because of one that was taken before it went. */
const COMES_BACK = { initialMs: 2500, factor: 1.5, maxMs: 5000, jitter: 0.2 };

const ACTIVE: readonly string[] = ["preparing", "starting", "running", "waiting"];
const QUEUED = "queued";
interface Failure {
  readonly class?: string | null | undefined;
  readonly message?: string | null | undefined;
  readonly resetAt?: string | null | undefined;
}
const limitOf = ({ class: kind, message, resetAt }: Failure): LimitReached | null => (kind === "usage_limit" ? { message: message ?? "", resetsAt: resetAt == null ? null : seconds(resetAt) } : null);

const FAILED = "failed";
const STOPPED: readonly string[] = ["interrupted", "cancelled", "rolled_back"];
const TOOL_ITEMS = new Set(["file_change", "command_execution", "file_search", "web_search", "subagent", "dynamic_tool", "approval_request", "user_input_request", "secret_request"]);
const FINAL: readonly string[] = ["completed", FAILED, ...STOPPED];

const seenOf = (workspace: string, shell: Shell["threads"][number]): ThreadSeen => {
  const isOver = FINAL.includes(shell.status);
  return {
    ...describedOf(workspace, shell),
    model: { instance: shell.modelSelection.instanceId, model: shell.modelSelection.model },
    active: shell.activeRunId,
    latest:
      shell.latestRunId === null || shell.status === QUEUED
        ? null
        : {
            id: shell.latestRunId,
            hasBegun: shell.latestRunStartedAt != null,
            isOver,
            isQueued: false,
            askedAt: Date.parse(shell.latestRunRequestedAt ?? shell.updatedAt),
            began: Date.parse(shell.latestRunStartedAt ?? shell.latestRunRequestedAt ?? shell.updatedAt),
            endedAt: isOver ? Date.parse(shell.latestRunCompletedAt ?? shell.updatedAt) : null,
            isFailed: shell.status === FAILED,
            isStopped: STOPPED.includes(shell.status),
            limit: shell.status === FAILED ? limitOf({ class: shell.lastErrorClass, message: shell.lastError, resetAt: shell.usageLimitResetAt }) : null,
          },
    // What blocks a handoff to another server is a run in progress or a message in the queue, also one that is held.
    isQueueWaiting: shell.handoffBlocked === true,
    isGone: shell.archivedAt !== null || shell.deletedAt !== null,
    isDeleted: shell.deletedAt !== null,
  };
};

/** The run that T3 Code would continue: the one that ended last. One that was taken out of the queue never ran. */
function lastRun(runs: Projection["runs"]): Projection["runs"][number] | null {
  const endOf = (run: Projection["runs"][number]): Milliseconds => Date.parse(run.completedAt ?? run.requestedAt);
  const ran = runs.filter((run) => FINAL.includes(run.status) && (run.startedAt !== null || run.status === FAILED));
  return ran.toSorted((one, other) => endOf(one) - endOf(other) || one.ordinal - other.ordinal).at(-1) ?? null;
}

function readOf(workspace: string, projection: Projection): ThreadRead {
  const { thread, runs, turnItems, messages, providerThreads, providerSessions } = projection;
  const runOf = (run: Projection["runs"][number]): RunRead => {
    const conversation = providerThreads.find(({ id }) => id === run.providerThreadId);
    const session = conversation?.providerSessionId == null ? providerSessions.findLast((one) => one.providerInstanceId === run.providerInstanceId) : providerSessions.find(({ id }) => id === conversation.providerSessionId);
    const items = turnItems.filter((item) => item.runId === run.id);
    const { failure } = (run.status !== "failed" ? undefined : items.findLast((item) => item.type === "error" && item.nodeId === run.rootNodeId)) as { readonly failure?: Failure } | undefined ?? {};
    const isOver = FINAL.includes(run.status);
    const message = messages.find(({ id }) => id === run.userMessageId);
    const continues = run.manualContinuationOfRunId ?? run.usageLimitContinuationOfRunId ?? run.restartContinuationOfRunId ?? null;
    return {
      id: run.id,
      hasBegun: run.startedAt !== null,
      isOver,
      isQueued: run.status === QUEUED,
      askedAt: Date.parse(run.requestedAt),
      began: Date.parse(run.startedAt ?? run.requestedAt),
      isFailed: run.status === FAILED,
      isStopped: STOPPED.includes(run.status),
      endedAt: isOver ? Date.parse(run.completedAt ?? run.requestedAt) : null,
      limit: failure === undefined ? null : limitOf(failure),
      instance: run.modelSelection.instanceId,
      model: run.modelSelection.model,
      conversation: conversation?.nativeThreadRef?.nativeId ?? null,
      message: run.userMessageId,
      createdBy: message?.createdBy === "agent" ? "agent" : message?.createdBy === "system" ? "system" : "user",
      scheduledTaskId: message?.scheduledTaskId ?? null,
      isWake: run.manualContinuationOfRunId === undefined && (message?.notification !== undefined || (items.some(({ type }) => type === "notification") && !items.some(({ type }) => type === "user_message"))),
      continues,
      isPrompt: message !== undefined && message.notification === undefined && continues === null && !message.text.trimStart().startsWith("/"),
      // What T3 Code itself writes into a run, such as that its folder is ready, belongs to no turn of the provider.
      hasWorked: items.some(({ providerTurnId }) => providerTurnId !== null),
      usedTools: items.some(({ providerTurnId, type }) => providerTurnId !== null && TOOL_ITEMS.has(type)),
      canResume: session?.capabilities.turns.supportsNativeResume === true,
      reply: messages.filter((one) => one.runId === run.id && one.role === "assistant").map(({ text }) => text).join("\n").trim().slice(0, 2000) || null,
    };
  };
  const present = runs.filter(({ status }) => ACTIVE.includes(status)).toSorted((one, other) => one.ordinal - other.ordinal).at(-1);
  const last = lastRun(runs);
  const own = new Set(runs.map(({ providerThreadId }) => providerThreadId));
  const latest = present ?? last;
  const allRuns = runs.toSorted((one, other) => one.ordinal - other.ordinal).map(runOf);
  return {
    thread: { ...describedOf(workspace, thread), latestRun: null, latestRunAt: latest === null ? null : seconds(latest.requestedAt), model: { instance: thread.modelSelection.instanceId, model: thread.modelSelection.model } },
    model: { instance: thread.modelSelection.instanceId, model: thread.modelSelection.model },
    present: present === undefined ? null : runOf(present),
    last: last === null ? null : runOf(last),
    run: (id) => allRuns.find((one) => one.id === id) ?? null,
    runs: allRuns,
    limited: runs.filter(({ status }) => status === FAILED).map(runOf).filter(({ limit }) => limit !== null),
    isQueueHeld: runs.some(({ status, queueHeld }) => status === "queued" && queueHeld === true),
    conversations: providerThreads.flatMap(({ id, nativeThreadRef }) => (nativeThreadRef?.nativeId ? [{ id: nativeThreadRef.nativeId, isOwn: own.has(id) }] : [])),
    isGone: thread.archivedAt !== null || thread.deletedAt !== null,
    isDeleted: thread.deletedAt !== null,
  };
}

/** A name for the Google account that an Antigravity is signed in to. It says nothing about whose it is. */
const accountOf = ({ auth }: ProviderStatus): string => `antigravity-${auth.email === undefined ? "unnamed" : createHash("sha256").update(auth.email.toLowerCase()).digest("hex").slice(0, 10)}`;

/** The limits of Antigravity. Xolotl reads those of the other providers, whose accounts it holds. */
const limitsOf = (status: ProviderStatus): LimitReading[] =>
  status.usageLimits === undefined
    ? []
    : status.usageLimits.windows.map(({ id, windowDurationMins, usedPercent, resetsAt }) => ({
        provider: "antigravity",
        account: accountOf(status),
        window: id,
        length: windowDurationMins === undefined ? null : windowDurationMins * 60,
        at: seconds(status.usageLimits!.checkedAt),
        used: usedPercent,
        resetsAt: resetsAt === undefined ? null : seconds(resetsAt),
      }));

/** Where the session of a server is kept. A renewed one is written where everything is. */
export interface Sessions extends Pick<Store, "session" | "sessionOf"> {
  readonly renewSession: (...given: Parameters<Store["renewSession"]>) => boolean | Promise<boolean>;
}

/** One session of a workspace's T3 Code server, kept in the store. Its token is of no use without its key, which is there as well. When another session has taken its place, there is none. */
const keptSession = (store: Sessions, number: number): CredentialStore => ({
  load: async () => JSON.parse(store.session(number) ?? "{}") as StoredCredentials,
  save: async () => Promise.reject(new Error("Broam gets a new session only when its workspace joins again.")),
  saveRenewal: async (previous, renewed) => store.renewSession(number, JSON.stringify(previous), JSON.stringify(renewed)),
  clear: async () => undefined,
});

/** Whether `t3code-lib` could start a session renewal during an HTTP read (its 60 s window plus the longest read timeout, 30 s). */
const renewalDueSoon = (credential: StoredCredentials): boolean =>
  credential.accessToken !== undefined &&
  credential.dpopKey !== undefined &&
  credential.expiresAt !== undefined &&
  !(Date.parse(credential.expiresAt) - Date.now() > 90_000);

/** What a server says of Antigravity's limits: from which accounts its workspace uses it, and the readings of each. */
export interface AccountsThere {
  readonly accounts: readonly string[];
  readonly limits: readonly LimitReading[];
}
export interface Followed {
  readonly projects?: readonly Project[];
  readonly threads?: readonly Thread[];
  /** The same threads, by what is done in them now. */
  readonly seen?: readonly ThreadSeen[];
  /** Whether these are all threads that are not archived, as they are when Broam begins to follow. */
  readonly isWhole?: boolean;
  /** The threads that were archived or deleted. */
  readonly gone?: readonly string[];
  readonly antigravity?: AccountsThere;
  /** Whether the server's list of provider instances arrived or changed, in anything that Broam keeps of it. */
  readonly providers?: boolean;
  /** Whether this connection's shell state has been taken in completely (`true` on an authoritative snapshot or `synchronized` replay marker, `false` when the connection drops). */
  readonly synced?: boolean;
}

/** One T3 Code server that Broam follows. */
export class T3Code {
  readonly workspace: string;
  readonly address: string;
  readonly #client: T3Client;
  /** The provider instances whose limits Broam reads here. */
  #limited: readonly ProviderStatus["instanceId"][] = [];
  /** T3 Code's driver of each provider instance. One that nothing has said yet has the name of its driver, as every first one has. */
  #drivers: ReadonlyMap<string, string> = new Map();
  /** Every provider instance of a coding agent that Broam can hold, by the name and models that T3 Code shows. */
  instances: readonly ProviderInstanceInfo[] = [];
  /** Every enabled, installed provider instance ID reported by T3 Code in its latest config snapshot. */
  enabledInstances: readonly string[] = [];
  /** The models of each of these, also of a provider that Broam does not measure. */
  offered: ReadonlyMap<string, readonly ProviderModel[]> = new Map();
  /** What was reported last of the provider instances, on the current connection. */
  #reported: string | null = null;
  /** Whether the server's list of provider instances has arrived since the current connection opened. */
  hasCatalog = false;

  /** Follows a workspace's server with the session that is in effect now. */
  constructor(store: Sessions, workspace: string, address: string) {
    this.workspace = workspace;
    this.address = address;
    this.#client = T3Client.create({ baseUrl: address, credentials: keptSession(store, store.sessionOf(workspace)?.number ?? 0), renewPairingSessions: true, clientLabel: "Broam", backoff: COMES_BACK });
  }

  /** Reports what the server has and each change of it, until it is stopped. After a failure it begins again, and says why. */
  async follow(report: (followed: Followed) => void, failed: (error: unknown) => void, stop: AbortSignal): Promise<void> {
    const again = async (follow: () => Promise<void>): Promise<void> => {
      for (let wait = 1; !stop.aborted; wait = Math.min(wait * 2, 60)) {
        try {
          await follow();
        } catch (error) {
          if (!stop.aborted) failed(error);
        }
        await sleep(wait * 1000, undefined, { signal: stop, ref: false }).catch(() => undefined);
      }
    };
    await Promise.all([again(() => this.#followThreads(report, stop)), again(() => this.#followLimits(report, stop))]);
  }

  async #followThreads(report: (followed: Followed) => void, stop: AbortSignal): Promise<void> {
    const both = (threads: Shell["threads"]): Pick<Followed, "threads" | "seen"> => ({ threads: threads.map((thread) => threadOf(this.workspace, thread)), seen: threads.map((thread) => seenOf(this.workspace, thread)) });
    const project = ({ id, title, workspaceRoot, repositoryIdentity }: Shell["projects"][number]): Project => ({ workspace: this.workspace, id, name: title, repo: repoOf({ name: title, folder: workspaceRoot, remote: repositoryIdentity?.canonicalKey ?? null }) });
    // The stream leaves out what was archived before it began, and that can have been used this week.
    const archived = await this.#client.shell.archivedSnapshot(stop);
    report({ projects: archived.projects.map(project), ...both(archived.threads) });

    let afterSequence: number | undefined;
    let eventLogId: string | undefined;
    for (;;) {
      if (stop.aborted) return;
      let received = false;
      try {
        const payload = {
          requestCompletionMarker: true,
          ...(afterSequence === undefined ? {} : { afterSequence, ...(eventLogId === undefined ? {} : { eventLogId }) }),
        };
        const stream = this.#client.rpc.stream("orchestration.subscribeShell", payload, { signal: stop });
        let needFresh = false;
        for await (const item of stream) {
          received = true;
          if (item.kind === "decode-error") continue;
          const value = item.value;
          if (!("kind" in value)) continue;
          if (value.kind === "snapshot") {
            // A snapshot of project identities alone holds no threads that are new.
            if (value.resolvedRepositoryIdentityRoots === undefined) {
              afterSequence = value.snapshot.snapshotSequence;
              eventLogId = value.snapshot.eventLogId;
              report({ projects: value.snapshot.projects.map(project), ...both(value.snapshot.threads), isWhole: true, synced: true });
            } else report({ projects: value.snapshot.projects.map(project) });
          } else if (value.kind === "synchronized") {
            eventLogId = value.eventLogId ?? eventLogId;
            if (value.throughSequence !== undefined) afterSequence = Math.max(afterSequence ?? 0, value.throughSequence);
            report({ synced: true });
          } else if (value.kind === "snapshot-required") {
            afterSequence = undefined;
            eventLogId = undefined;
            needFresh = true;
            report({ synced: false });
            break;
          } else if (value.kind === "thread.updated" || value.kind === "thread.removed" || value.kind === "project.updated" || value.kind === "project.removed" || value.kind === "cursor" || value.kind === "thread.patched") {
            if (afterSequence !== undefined && value.sequence <= afterSequence) continue;
            afterSequence = value.sequence;
            if (value.kind === "thread.updated") report(both([value.thread]));
            else if (value.kind === "thread.removed") report({ gone: [value.threadId] });
            else if (value.kind === "project.updated") report({ projects: [project(value.project)] });
          }
        }
        if (stop.aborted) return;
        if (needFresh) continue;
        report({ synced: false });
        return;
      } catch (error) {
        if (stop.aborted) return;
        report({ synced: false });
        if (error instanceof T3InterruptedError) return;
        const canResubscribe =
          error instanceof T3ConnectionError &&
          this.#client.rpc.connection.state === "connecting" &&
          (received || error.reason !== "message_too_large");
        if (canResubscribe) continue;
        throw error;
      }
    }
  }

  /** Keeps which provider instances there are, and what each offers. */
  #take(providers: readonly ProviderStatus[]): void {
    const enabled = providers.filter((one) => one.enabled && one.installed);
    this.#drivers = new Map(providers.map(({ instanceId, driver }) => [instanceId, driver]));
    this.enabledInstances = enabled.map(({ instanceId }) => instanceId);
    this.offered = new Map(enabled.map(({ instanceId, driver, models }) => [instanceId, models.map((one) => modelOf(driver, one))]));
    this.instances = enabled.flatMap(({ instanceId, driver, displayName, status, auth, availability }) => {
      if (DRIVERS[driver] === undefined) return [];
      const catalog = this.offered.get(instanceId)!;
      const isAvailable = availability !== "unavailable" && status !== "error" && auth.status !== "unauthenticated";
      return [{ instance: instanceId, name: displayName ?? instanceId, provider: DRIVERS[driver].provider, isAvailable, models: catalog, defaultModel: defaultModelOf(catalog) }];
    });
    this.hasCatalog = true;
  }

  /** Has T3 Code look at a provider instance now, as it does itself before it says that there is no such model. Gives whether it said in time what there is. */
  async askAgain(instanceId: string): Promise<boolean> {
    try {
      const { providers } = await this.#client.server.refreshProviders({ instanceId: instanceId as ProviderStatus["instanceId"], workspaceSnapshotsOnDemand: true }, AbortSignal.timeout(ANSWERS_IN));
      if (providers.length === 0 || !this.hasCatalog) return false;
      this.#take(providers);
      return true;
    } catch {
      return false;
    }
  }

  async #followLimits(report: (followed: Followed) => void, stop: AbortSignal): Promise<void> {
    this.hasCatalog = false;
    this.#reported = null;
    try {
      const watched = this.#client.server.watchConfig({ signal: stop, omitKeybindings: true, workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true, modelCapabilityProfiles: true });
      for await (const event of watched) {
        if (!("type" in event)) continue;
        const providers: readonly ProviderStatus[] | null = event.type === "snapshot" ? event.config.providers : event.type === "providerStatuses" ? event.payload.providers : null;
        if (providers === null) continue;
        this.#take(providers);
        const own = providers.filter(({ driver, enabled }) => driver === "antigravity" && enabled);
        this.#limited = own.map(({ instanceId }) => instanceId);
        // Without a reading, the server has not found out yet which account it is.
        const limits = own.flatMap(limitsOf);
        // A server says it all again whenever it has looked at one of them, mostly with nothing new in what is kept of it.
        const present = JSON.stringify([...this.#drivers, this.instances, ...this.offered]);
        const isNews = present !== this.#reported;
        this.#reported = present;
        if (isNews || limits.length > 0) report({ ...(isNews ? { providers: true } : {}), ...(limits.length > 0 ? { antigravity: { accounts: [...new Set(limits.map(({ account }) => account))], limits } } : {}) });
      }
    } finally {
      this.hasCatalog = false;
    }
  }

  /** Has the server read its Antigravity limits again when its last reading is five minutes old. The new one comes to who follows it. */
  async refreshLimits(): Promise<void> {
    for (const instanceId of this.#limited) await this.#client.server.refreshProviders({ instanceId, limitsOnly: true }, AbortSignal.timeout(30_000));
  }

  /** `silent`: the server that joined does not answer at its address. `refused`: it does, and does not take Broam's session. */
  async check(): Promise<"there" | "silent" | "refused"> {
    if ((await describe(this.address))?.id !== this.workspace) return "silent";
    const signal = AbortSignal.timeout(10_000);
    const state = await this.#read(() => this.#client.auth.sessionState(signal), signal).catch((error: unknown) => (error instanceof T3AuthError ? { authenticated: false } : null));
    if (state === null) return "silent";
    return state.authenticated ? "there" : "refused";
  }

  /** The coding agent of a provider instance, or `null` for one that Broam does not know. */
  agentOf(instance: string): CodingAgent | null {
    return DRIVERS[this.#drivers.get(instance) ?? instance]?.agent ?? null;
  }

  /** Known providers by T3 Code provider instance ID, for the background thread. */
  get drivers(): Readonly<Record<string, KnownProvider>> {
    return Object.fromEntries([...this.#drivers].flatMap(([instance, driver]) => (DRIVERS[driver] === undefined ? [] : [[instance, DRIVERS[driver].provider]])));
  }

  /** Whether the connection to the server is there. What is sent while it is gone goes out whenever it is back. */
  get isConnected(): boolean {
    return this.#client.rpc.connection.state === "open";
  }

  /** A thread as it is now, or `null` when the server has none with this ID. */
  async read(thread: string, signal: AbortSignal): Promise<ThreadRead | null> {
    try {
      // Only the newest part of the conversation comes with it, so that a long one takes no longer.
      const { projection } = await this.#read(
        () => this.#client.routes.call("orchestration.threadBoundedSnapshot", { params: { threadId: thread as ThreadId }, query: {} }, signal),
        signal,
      );
      return readOf(this.workspace, projection);
    } catch (error) {
      if (error instanceof T3NotFoundError) return null;
      throw error;
    }
  }

  /** Goes on with a thread, and says whether T3 Code took it or why not. It fails when there is no answer. */
  async goOn({ thread, command, message, text, continues, model }: GoOn, signal: AbortSignal): Promise<{ readonly refused: string | null }> {
    type Message = Extract<Dispatched, { type: "message.dispatch" }>;
    const sent: Message = {
      type: "message.dispatch",
      commandId: command as Message["commandId"],
      threadId: thread as ThreadId,
      messageId: message as Message["messageId"],
      text,
      attachments: [],
      createdBy: "user",
      // Only what comes from a person's own application lets the queue behind it go on.
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
      ...(continues === null ? {} : { manualContinuationOfRunId: continues as NonNullable<Message["manualContinuationOfRunId"]> }),
      ...(model === undefined ? {} : { modelSelection: { instanceId: model.instance as NonNullable<Message["modelSelection"]>["instanceId"], model: model.model } }),
    };
    return this.#dispatch(sent, signal);
  }

  /** Has T3 Code let the queue of a thread go on, which it holds after a run that failed. Says whether it took that or why not. */
  async resumeQueue(thread: string, command: string, signal: AbortSignal): Promise<{ readonly refused: string | null }> {
    return this.#dispatch({ type: "queue.resume", commandId: command as Dispatched["commandId"], threadId: thread as ThreadId }, signal);
  }

  /** Sends a command, which T3 Code runs once for its ID. It fails when there is no answer. */
  async #dispatch(command: Dispatched, signal: AbortSignal): Promise<{ readonly refused: string | null }> {
    try {
      await this.#client.threads.dispatcher.dispatch(command, signal);
      return { refused: null };
    } catch (error) {
      if (error instanceof T3RpcError && error.is("OrchestrationV2DispatchCommandError")) return { refused: error.record.detail ?? error.record.message };
      throw error;
    }
  }

  /** The sessions by which Xolotl knows a thread's conversations, and what began it: its first message, with the scheduled task of T3 Code that sent that. A thread that is gone, or that this version cannot read, has neither. */
  async lookInto(thread: string): Promise<{ readonly sessions: readonly string[]; readonly beganWith: { readonly message: string; readonly scheduledTaskId: string | null } | null }> {
    const signal = AbortSignal.timeout(30_000);
    const detail = await this.#read(() => this.#client.threads.detail(thread as ThreadId, signal), signal).catch((error: unknown) => {
      if (error instanceof T3NotFoundError || error instanceof T3DecodeError) return null;
      throw error;
    });
    const sessions = (detail?.projection.providerThreads ?? []).flatMap(({ driver, nativeThreadRef }) => {
      const agent = DRIVERS[driver]?.agent;
      return agent === undefined || !nativeThreadRef?.nativeId ? [] : [sessionDigest(agent, nativeThreadRef.nativeId)];
    });
    const first = (detail?.projection.messages ?? []).filter(({ role }) => role === "user").sort((one, other) => Date.parse(one.createdAt) - Date.parse(other.createdAt))[0];
    return { sessions, beganWith: first === undefined ? null : { message: first.id, scheduledTaskId: first.scheduledTaskId ?? null } };
  }

  /** Renews any due session outside the retry loop, bounded by the read's signal, then retries only the GET on a lost connection. */
  async #read<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const credential = await this.#ensureSession(signal);
    signal.throwIfAborted();
    if (renewalDueSoon(credential)) return read();
    return retryLostRead(read, signal);
  }

  async #ensureSession(signal: AbortSignal): Promise<StoredCredentials> {
    signal.throwIfAborted();
    const pending = this.#client.auth.requestCredential();
    pending.catch(() => undefined);
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  async close(): Promise<void> {
    await this.#client.close();
  }
}

/** Which T3 Code server answers at an address, or `null` when none does. */
export async function describe(address: string): Promise<{ readonly id: string; readonly name: string } | null> {
  const client = T3Client.create({ baseUrl: address });
  try {
    const signal = AbortSignal.timeout(3000);
    const { environmentId: id, label: name } = await retryLostRead(() => client.auth.descriptor(signal), signal);
    return { id, name };
  } catch {
    return null;
  } finally {
    await client.close();
  }
}

/** Exchanges a pairing code for a session with a key of its own, or gives `null` when the server refuses the code. */
export async function pair(address: string, code: string): Promise<string | null> {
  const credentials = memoryCredentialStore();
  const client = T3Client.create({ baseUrl: address, credentials });
  try {
    await client.auth.exchangePairingToken(code, { scopes: SCOPES, clientLabel: "Broam", clientDeviceType: "bot", dpopKey: generateDpopKey() });
    return JSON.stringify(await credentials.load());
  } catch (error) {
    if (error instanceof T3HttpError && error.status < 500) return null;
    throw error;
  } finally {
    await client.close();
  }
}
