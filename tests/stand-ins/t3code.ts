import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";

export interface StandInThread {
  readonly id: string;
  readonly project?: string;
  readonly title?: string;
  readonly parent?: string;
  readonly group?: { readonly id: string; readonly name: string };
  /** When its latest run was asked for, in Unix seconds. */
  readonly ranAt?: number;
  readonly isRunning?: boolean;
  /** The conversations that its coding agents had, by T3 Code's driver. */
  readonly conversations?: readonly { readonly driver: string; readonly id: string }[];
  /** What it is set to. Without it, Claude's. */
  readonly model?: { readonly instance: string; readonly model: string };
  /** Its runs, in the order in which they were asked for. With them, `ranAt` and `isRunning` say nothing. */
  readonly runs?: readonly StandInRun[];
  /** The IDs of what its coding agent, or T3 Code for it, still does in the background. */
  readonly background?: readonly string[];
  readonly isArchived?: boolean;
  readonly isDeleted?: boolean;
}

/** A run as T3 Code keeps it. Its times are in Unix milliseconds. */
export interface StandInRun {
  readonly id: string;
  readonly status: "queued" | "preparing" | "starting" | "running" | "waiting" | "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back" | (string & {});
  readonly askedAt: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly model: { readonly instance: string; readonly model: string };
  /** The ID of its coding agent's conversation, or `null` before T3 Code knows it. */
  readonly conversation: string | null;
  readonly message: string;
  readonly text?: string;
  /** Optional assistant reply text emitted on this run. */
  readonly reply?: string;
  readonly createdBy?: "user" | "agent" | "system";
  readonly scheduledTaskId?: string;
  /** Whether background work began it. */
  readonly isWake?: boolean;
  /** The run that it continues without a message. */
  readonly continues?: string;
  /** Whether it waits in the queue behind a run that failed, and what that failed with. */
  readonly isHeld?: boolean;
  readonly heldBy?: string;
  /** Whether its coding agent has done something. */
  readonly hasWorked?: boolean;
  /** Whether its coding agent executed tools during this run. */
  readonly usedTools?: boolean;
  readonly failure?: { readonly class: string; readonly message: string; readonly resetsAt: number | null };
}

/** What a client sends to go on with a thread. */
export interface Dispatched {
  readonly type: "message.dispatch" | "queue.resume";
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly creationSource: string;
  readonly manualContinuationOfRunId?: string;
  readonly modelSelection?: { readonly instanceId: string; readonly model: string };
}

/** The run that T3 Code would continue: one in progress, or the one that ended last. */
export const latestExecuted = (runs: readonly StandInRun[]): StandInRun | undefined => {
  const end = ({ endedAt }: StandInRun): number => endedAt ?? Infinity;
  return runs.filter(({ status, startedAt }) => status !== "queued" && !(status === "cancelled" && startedAt === null)).toSorted((one, other) => end(one) - end(other)).at(-1);
};

interface Shown {
  readonly id: string;
  readonly activeRunId: string | null;
  readonly latestRunId: string | null;
  readonly status: string;
}

export interface StandInLimits {
  readonly readAt: number;
  readonly windows: readonly { readonly id: string; readonly minutes: number; readonly used: number; readonly resetsAt?: number }[];
}

const CLAUDE = { instance: "claudeAgent", model: "claude-opus-5-6" };

/** What T3 Code says that a coding agent can do. Antigravity cannot go on without a message. */
const capabilitiesOf = (instance: string): unknown => {
  const all = (names: string): Record<string, unknown> => Object.fromEntries(names.split(" ").map((name) => [name, true]));
  return {
    sessions: all("supportsMultipleProviderThreadsPerSession supportsModelSwitchInSession supportsProviderSwitchingViaHandoff supportsRuntimeModeSwitchInSession pendingRequestsSurviveRestart"),
    threads: all("canCreateEmptyThread canReadThreadSnapshot canRollbackThread canForkThread canForkFromTurn canForkFromSubagentThread exposesNativeThreadId"),
    turns: { ...all("exposesNativeTurnId emitsTurnStarted emitsTurnCompleted supportsInterrupt supportsActiveSteering supportsSteeringByInterruptRestart supportsQueuedMessages"), supportsNativeResume: instance !== "antigravity", terminalStatusQuality: "strong" },
    streaming: all("streamsAssistantText streamsReasoning streamsToolOutput streamsPlanText emitsMessageCompleted"),
    tools: all("exposesToolItemIds emitsToolStarted emitsToolCompleted emitsToolOutput supportsMcpTools supportsDynamicToolCallbacks"),
    approvals: all("supportsCommandApproval supportsFileReadApproval supportsFileChangeApproval supportsApplyPatchApproval approvalsHaveNativeRequestIds approvalCallbacksAreLiveOnly approvalsCanOriginateFromSubagents"),
    planning: all("emitsPlanUpdated emitsTodoList emitsProposedPlan supportsStructuredQuestions planDeltasHaveItemIds"),
    subagents: all("supportsSubagents exposesSubagentThreadIds emitsSubagentLifecycle canWaitForSubagents canCloseSubagents canForkSubagentThread"),
    context: { ...all("acceptsSystemContext acceptsDeveloperContext acceptsSyntheticUserContext canGenerateSummaries canConsumeHandoffSummaries supportsDeltaHandoff supportsFullThreadHandoff"), maxRecommendedHandoffChars: null },
    checkpointing: all("appCanCheckpointFilesystem supportsNestedCheckpointScopes providerCanRollbackConversation providerRollbackReturnsSnapshot providerCanReadConversationSnapshot"),
    identity: { nativeThreadIds: "strong", nativeTurnIds: "strong", nativeItemIds: "strong", nativeRequestIds: "strong" },
  };
};

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

/** Stands in for a T3 Code server: pairing, its threads as a snapshot and a stream, and the limits of its Antigravity. */
export class T3CodeStandIn {
  readonly id: string;
  readonly name: string;
  readonly projects = new Map<string, string>();
  readonly threads = new Map<string, StandInThread>();
  readonly pairingCodes = new Set<string>();
  /** The sessions that the server accepts, by their token. */
  readonly sessions = new Set<string>();
  /** Lifetime in seconds advertised for issued sessions. */
  expiresIn = 3600;
  /** Runs after a renewal rotates its token on the server and before the response goes out. */
  onRenew: () => Promise<void> | void = () => undefined;
  readonly detailsRead: string[] = [];
  /** Its settings, as `server.getSettings` gives them. */
  settings: { readonly mcpServers?: Readonly<Record<string, unknown>> } & Readonly<Record<string, unknown>> = { mcpServers: {} };
  /** Every change of its settings, and why it refuses one, or `null`. */
  readonly patches: unknown[] = [];
  refusesPatch: string | null = null;
  /** Command IDs dropped when `loses === "message"`. */
  readonly droppedCommands: string[] = [];
  /** Takes what a client sends to a thread, and gives why T3 Code refuses it, or `null`. */
  onDispatch: (sent: Dispatched) => string | null = () => "this stand-in takes no messages";
  /** Optional pause right before `onDispatch` runs, for testing races between Broam's final look and execution. */
  onBeforeDispatch: (sent: Dispatched) => Promise<void> | undefined = () => undefined;
  /** Optional pause before the initial `subscribeServerConfig` catalog snapshot is delivered. */
  onSubscribeConfig: () => Promise<void> | undefined = () => undefined;
  /** Optional hook before `orchestration.subscribeShell` delivers its initial snapshot or replay (`"silent"` suppresses delivery so the socket stays open and silent). */
  onSubscribeShell: (payload: { readonly afterSequence?: number }) => Promise<void> | "silent" | undefined = () => undefined;
  /** When true, a resumed `orchestration.subscribeShell` carrying `afterSequence` replays missed shell events and ends with `synchronized` instead of sending a full `snapshot`. */
  replayOnResume = false;
  /** What is lost on the way when a client sends something: that itself, or the answer to it. */
  loses: "message" | "answer" | null = null;
  /** How far its clock is ahead, in milliseconds. */
  ahead = 0;
  /** How long it takes to give a thread. */
  delay = 0;
  /** How long each question for a thread is on its way, and then its answer, which says what was so in between. */
  readTakes: (thread: string) => readonly [number, number] = () => [this.delay, 0];
  /** Is told of each question for a thread before its snapshot is read, and pauses it for as long as what it gives. */
  onBeforeRead: (thread: string) => Promise<void> | undefined = () => undefined;
  /** Is told of each question for a thread once its answer is made, and keeps that for as long as what it gives. */
  onRead: (thread: string) => Promise<void> | undefined = () => undefined;
  /** How long it takes until a change of its list arrives. A later one never comes first. */
  listTakes: () => number = () => 0;
  readonly #onTheWay: { readonly at: number; readonly send: () => void }[] = [];
  /** The runs that its list has shown to somebody once they were over, each with when. */
  readonly toldOf = new Map<string, number>();
  /** The run that its list named last to somebody for each thread, and since when. */
  readonly named = new Map<string, { readonly run: string; readonly at: number }>();
  /** How often it was asked to read its limits again. */
  limitsAsked = 0;
  limits: StandInLimits | undefined;
  /** The Google account that its Antigravity is signed in to. */
  email = "Ana@example.com";
  /** Overrides of provider statuses for tests (disabled, unavailable, or custom models). */
  /** The provider instances that a client had it look at again, and what that takes. */
  readonly lookedAt: string[] = [];
  looking: Promise<unknown> = Promise.resolve();
  providerOverrides = new Map<string, { readonly enabled?: boolean; readonly installed?: boolean; readonly status?: string; readonly availability?: string; readonly auth?: { readonly status: string; readonly email?: string }; readonly displayName?: string; readonly models?: readonly { readonly slug: string; readonly name: string; readonly shortName?: string; readonly subProvider?: string; readonly isDefault?: boolean; readonly isLegacy?: boolean; readonly aliases?: readonly string[]; readonly capabilities?: object }[] }>();
  /** Optional HTTP request interceptor for tests; returning `true` stops further handling (e.g. after resetting the socket). */
  onHttp: ((request: IncomingMessage) => boolean | void | Promise<boolean | void>) | undefined;
  url = "";
  readonly #server: Server;
  readonly #sockets = new WebSocketServer({ noServer: true });
  readonly #tickets = new Set<string>();
  #port = 0;
  #sequence = 1;
  /** Sequenced shell updates recorded for `replayOnResume`. */
  readonly #shellLog: { readonly sequence: number; readonly event: unknown }[] = [];
  /** Where to send the changes of what a client follows. */
  readonly #following: { readonly client: WebSocket; readonly id: string; readonly tag: string; readonly send: (value: unknown) => void }[] = [];

  constructor(name = "build-box", id: string = randomUUID()) {
    this.name = name;
    this.id = id;
    this.#server = createServer((request, response) => void this.#answer(request, response));
    this.#server.on("upgrade", (request, socket, head) => {
      const ticket = new URL(request.url ?? "/", "http://t3").searchParams.get("wsTicket") ?? "";
      if (!this.#tickets.delete(ticket)) return void socket.destroy();
      this.#sockets.handleUpgrade(request, socket, head, (client) => {
        client.on("message", (data) => this.#receive(client, String(data)));
        client.on("close", () => {
          for (let i = this.#following.length - 1; i >= 0; i--) {
            if (this.#following[i]!.client === client) this.#following.splice(i, 1);
          }
        });
      });
    });
    // In-process stand-in shares an event loop with synchronous test passes; `stop()` closes all connections.
    this.#server.keepAliveTimeout = 0;
  }

  async start(): Promise<this> {
    this.#server.listen(this.#port, "127.0.0.1");
    await once(this.#server, "listening");
    this.#port = (this.#server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${this.#port}`;
    return this;
  }

  /** How many clients are connected. */
  get connected(): number {
    return this.#sockets.clients.size;
  }
  /** Whether an active RPC subscription for `tag` is open. */
  isSubscribed(tag: "orchestration.subscribeShell" | "subscribeServerConfig"): boolean {
    return this.#following.some((one) => one.tag === tag && one.client.readyState === one.client.OPEN);
  }
  /** Whether somebody has the list of its threads and hears of every change from now on. */
  get isFollowed(): boolean {
    return this.isSubscribed("orchestration.subscribeShell");
  }

  /** Ends active RPC stream subscriptions for `tag` while leaving the WebSocket and other subscriptions open. */
  endSubscription(tag: "orchestration.subscribeShell" | "subscribeServerConfig", failure?: string): number {
    let ended = 0;
    for (let i = this.#following.length - 1; i >= 0; i--) {
      const entry = this.#following[i]!;
      if (entry.tag !== tag) continue;
      this.#following.splice(i, 1);
      if (entry.client.readyState !== entry.client.OPEN) continue;
      const exit =
        failure === undefined
          ? { _tag: "Success", value: undefined }
          : { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "StreamFailedError", message: failure } }] };
      entry.client.send(JSON.stringify({ _tag: "Exit", requestId: entry.id, exit }));
      ended++;
    }
    return ended;
  }

  /** Stops answering. `start` brings it back at the same address. */
  async stop(): Promise<void> {
    this.#following.length = 0;
    for (const client of this.#sockets.clients) client.terminate();
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, "close");
  }

  pairingCode(): string {
    const code = randomUUID().slice(0, 8);
    this.pairingCodes.add(code);
    return code;
  }

  /** Adds a thread or changes it, and tells who follows. */
  setThread(thread: StandInThread): void {
    this.threads.set(thread.id, thread);
    const project = thread.project ?? "project-1";
    if (!this.projects.has(project)) this.projects.set(project, project);
    const projEvent = { kind: "project.updated", sequence: ++this.#sequence, project: this.#project(project) };
    this.#shellLog.push({ sequence: projEvent.sequence, event: projEvent });
    this.#tell("orchestration.subscribeShell", projEvent);
    const threadEvent = { kind: "thread.updated", sequence: ++this.#sequence, location: "active", thread: this.#shell(thread) };
    this.#shellLog.push({ sequence: threadEvent.sequence, event: threadEvent });
    this.#tell("orchestration.subscribeShell", threadEvent);
  }

  /** Removes a thread from the server completely and tells who follows. */
  deleteThread(id: string): void {
    this.threads.delete(id);
    const removedEvent = { kind: "thread.removed", sequence: ++this.#sequence, location: "active", threadId: id };
    this.#shellLog.push({ sequence: removedEvent.sequence, event: removedEvent });
    this.#tell("orchestration.subscribeShell", removedEvent);
  }

  setLimits(limits: StandInLimits): void {
    this.limits = limits;
    this.#tell("subscribeServerConfig", this.#providerStatuses());
  }

  /** Pushes updated provider statuses (e.g. after changing `providerOverrides`). */
  pushProviders(): void {
    this.#tell("subscribeServerConfig", this.#providerStatuses());
  }

  #tell(tag: string, value: unknown): void {
    for (const follower of this.#following.filter((one) => one.tag === tag)) this.#arrive(() => void (this.#following.includes(follower) && follower.send(value)));
  }

  #arrive(send: () => void): void {
    const takes = this.listTakes();
    if (takes === 0 && this.#onTheWay.length === 0) return send();
    this.#onTheWay.push({ at: Date.now() + takes, send });
    if (this.#onTheWay.length === 1) void this.#deliver();
  }
  async #deliver(): Promise<void> {
    for (let next = this.#onTheWay[0]; next !== undefined; next = this.#onTheWay[0]) {
      await sleep(Math.max(0, next.at - Date.now()));
      next.send();
      this.#onTheWay.shift();
    }
  }

  /** Loses the connection of everybody who follows. They come back by themselves. */
  disconnect(): void {
    this.#following.length = 0;
    for (const client of this.#sockets.clients) client.terminate();
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.onHttp !== undefined && (await this.onHttp(request)) === true) return;
    const send = (status: number, body: unknown): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const { pathname } = new URL(request.url ?? "/", "http://t3");
    const refuse = (): void => send(401, { _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential" });
    const isKnown = this.sessions.has(request.headers.authorization?.replace(/^(?:DPoP|Bearer) /u, "") ?? "");
    if (pathname === "/.well-known/t3/environment") return send(200, { environmentId: this.id, label: this.name, platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.18", orchestrationProtocolVersion: 2, capabilities: { repositoryIdentity: true } });
    if (pathname === "/oauth/token") {
      const form = new URLSearchParams(await text(request));
      const isRenewal = form.get("subject_token_type") === "urn:ietf:params:oauth:token-type:access_token";
      if (!(isRenewal ? this.sessions : this.pairingCodes).delete(form.get("subject_token") ?? "")) return refuse();
      const token = `${Buffer.from(JSON.stringify({ kind: "session", rnw: 1 })).toString("base64url")}.${randomUUID()}`;
      this.sessions.add(token);
      if (isRenewal) await this.onRenew();
      return send(200, { access_token: token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "DPoP", expires_in: this.expiresIn, scope: form.get("scope") ?? "orchestration:read orchestration:operate" });
    }
    if (pathname === "/api/auth/session") return send(200, { authenticated: isKnown, auth: { policy: "loopback-browser", bootstrapMethods: ["one-time-token"], sessionMethods: ["dpop-access-token"], sessionCookieName: "t3" } });
    if (!isKnown) return refuse();
    if (pathname.startsWith("/api/auth/websocket-ticket")) {
      const ticket = randomUUID();
      this.#tickets.add(ticket);
      return send(200, { ticket, expiresAt: iso(Date.now() / 1000 + 300) });
    }
    if (pathname === "/api/orchestration/shell") return send(200, this.#snapshot());
    const [, id, bounded] = /^\/api\/orchestration\/threads\/([^/]+)(\/bounded)?$/u.exec(pathname) ?? [];
    const asked = decodeURIComponent(id ?? "");
    const [before, after] = this.readTakes(asked);
    if (before > 0) await sleep(before);
    await this.onBeforeRead(asked);
    const thread = this.threads.get(asked);
    if (thread === undefined) return send(404, { error: "not_found" });
    if (bounded !== undefined) {
      const answer = { snapshotSequence: this.#sequence, projection: this.#projection(thread), historyCursor: null, hasMoreHistory: false, latestLocalTurnOrdinal: null };
      if (after > 0) await sleep(after);
      await this.onRead(thread.id);
      return send(200, answer);
    }
    this.detailsRead.push(thread.id);
    send(200, { snapshotSequence: this.#sequence, projection: this.#projection(thread) });
  }

  #receive(client: WebSocket, data: string): void {
    for (const envelope of [JSON.parse(data)].flat() as { _tag: string; id: string; tag: string; payload: Dispatched }[]) {
      const send = (value: unknown): void => client.send(JSON.stringify(value));
      if (envelope._tag === "Ping") send({ _tag: "Pong" });
      if (envelope._tag !== "Request") continue;
      const { id, tag } = envelope;
      const chunk = (value: unknown): void => {
        if (client.readyState !== client.OPEN) return;
        const { snapshot, thread } = value as { readonly snapshot?: { readonly threads: readonly Shown[] }; readonly thread?: Shown };
        for (const { id: of, activeRunId, latestRunId, status } of snapshot?.threads ?? (thread === undefined ? [] : [thread])) {
          const run = activeRunId ?? latestRunId;
          if (run !== null && this.named.get(of)?.run !== run) this.named.set(of, { run, at: Date.now() });
          if (latestRunId !== null && ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(status) && !this.toldOf.has(latestRunId)) this.toldOf.set(latestRunId, Date.now());
        }
        send({ _tag: "Chunk", requestId: id, values: [value] });
      };
      if (tag === "orchestration.subscribeShell") {
        const subPayload = envelope.payload as { readonly afterSequence?: number } | undefined;
        const deliver = (): void => {
          if (client.readyState !== client.OPEN) return;
          if (this.replayOnResume && subPayload?.afterSequence !== undefined) {
            const after = subPayload.afterSequence;
            const missed = this.#shellLog.filter(({ sequence }) => sequence > after);
            const through = this.#sequence;
            this.#arrive(() => {
              for (const { event } of missed) chunk(event);
              chunk({ kind: "synchronized", throughSequence: through });
            });
          } else {
            // Whoever begins to follow gets the list first, and then what changes.
            const snapshot = this.#snapshot();
            this.#arrive(() => chunk({ kind: "snapshot", snapshot }));
          }
        };
        const hook = this.onSubscribeShell(subPayload ?? {});
        if (hook === "silent") continue;
        if (hook !== undefined) void hook.then(deliver);
        else deliver();
      } else if (tag === "subscribeServerConfig") {
        const pause = this.onSubscribeConfig();
        if (pause === undefined) chunk(this.#providerStatuses());
        else void pause.then(() => chunk(this.#providerStatuses()));
      } else if (tag === "orchestration.dispatchCommand") {
        const { payload } = envelope;
        if (this.loses === "message") {
          this.droppedCommands.push(payload.commandId);
          return client.terminate();
        }
        const pause = this.onBeforeDispatch(payload);
        const finish = (): void => {
          const refused = this.onDispatch(payload);
          if (this.loses === "answer") return client.terminate();
          const failure = { _tag: "OrchestrationV2DispatchCommandError", commandId: payload.commandId, commandType: payload.type, message: refused, detail: refused };
          send({ _tag: "Exit", requestId: id, exit: refused === null ? { _tag: "Success", value: { sequence: ++this.#sequence } } : { _tag: "Failure", cause: [{ _tag: "Fail", error: failure }] } });
        };
        if (pause !== undefined) void pause.then(finish);
        else finish();
        continue;
      } else {
        if (tag === "server.updateSettings") {
          const { patch } = envelope.payload as unknown as { readonly patch: { readonly mcpServers: Readonly<Record<string, unknown>> } };
          this.patches.push(patch);
          if (this.refusesPatch !== null) {
            send({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError", message: this.refusesPatch } }] } });
            continue;
          }
          this.settings = { ...this.settings, mcpServers: Object.fromEntries(Object.entries({ ...this.settings.mcpServers, ...patch.mcpServers }).filter(([, server]) => server !== null)) };
        }
        if (tag === "server.getSettings" || tag === "server.updateSettings") {
          send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: this.settings } });
          continue;
        }
        if (tag === "server.refreshProviders" && (envelope.payload as { readonly limitsOnly?: boolean }).limitsOnly !== true) {
          const { instanceId } = envelope.payload as unknown as { readonly instanceId: string };
          this.lookedAt.push(instanceId);
          void this.looking.then(() => send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: (this.#providerStatuses() as { readonly payload: unknown }).payload } }));
          continue;
        }
        if (tag === "server.refreshProviders") this.limitsAsked++;
        const value = tag === "orchestration.getArchivedShellSnapshot" ? { schemaVersion: 2, snapshotSequence: this.#sequence, projects: [], threads: [] } : { providers: [] };
        send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
        continue;
      }
      this.#following.push({ client, id, tag, send: chunk });
    }
  }

  #snapshot(): unknown {
    return { schemaVersion: 2, snapshotSequence: this.#sequence, projects: [...this.projects.keys()].map((id) => this.#project(id)), threads: [...this.threads.values()].map((thread) => this.#shell(thread)), archivedThreads: [] };
  }

  #project(id: string): unknown {
    return { id, title: this.projects.get(id), workspaceRoot: `/srv/${id}`, defaultModelSelection: null, scripts: [], createdAt: iso(0), updatedAt: iso(0) };
  }

  #shell({ id, project = "project-1", title = id, parent, group, ranAt, isRunning = false, model = CLAUDE, runs, background = [], isArchived = false, isDeleted = false }: StandInThread): Record<string, unknown> {
    return {
      createdBy: "user", creationSource: "web", id, projectId: project, title, group: group ?? null,
      providerInstanceId: model.instance, modelSelection: { instanceId: model.instance, model: model.model },
      runtimeMode: "auto", interactionMode: "default", branch: null, worktreePath: null,
      lineage: { parentThreadId: parent ?? null, relationshipToParent: parent === undefined ? null : "subagent", rootThreadId: parent ?? id },
      forkedFrom: null, activeProviderThreadId: null,
      latestRunId: ranAt === undefined ? null : `run-${id}-${ranAt}`, latestRunRequestedAt: ranAt === undefined ? null : iso(ranAt),
      activeRunId: isRunning ? `run-${id}-${ranAt}` : null, status: ranAt === undefined ? "idle" : isRunning ? "running" : "completed",
      pendingBackgroundTasks: background.map((taskId) => ({ taskId, kind: "command" })),
      pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: null, hasActionableProposedPlan: false,
      itemCount: 0, visibleItemCount: 0, createdAt: iso(0), updatedAt: iso(ranAt ?? 0), archivedAt: isArchived ? iso(0) : null, settledOverride: null, settledAt: null, deletedAt: isDeleted ? iso(0) : null,
      ...(runs === undefined ? {} : this.#latest(runs)),
    };
  }

  /** What the list says of a thread's runs. A run that failed on a limit stays the latest while others wait behind it. */
  #latest(runs: readonly StandInRun[]): Record<string, unknown> {
    const last = latestExecuted(runs);
    // One that was taken out of the queue is not shown while the run before it is still in progress.
    const isOutlived = ({ status, startedAt, endedAt }: StandInRun): boolean => status === "cancelled" && startedAt === null && endedAt !== null && last !== undefined && (last.endedAt ?? Infinity) >= endedAt;
    const latest = last?.failure?.class === "usage_limit" ? last : runs.findLast((run) => !run.isHeld && !isOutlived(run));
    const time = (at: number | null | undefined): string | null => (at == null ? null : new Date(at + this.ahead).toISOString());
    return {
      latestRunId: latest?.id ?? null, latestRunRequestedAt: time(latest?.askedAt), latestRunStartedAt: time(latest?.startedAt), latestRunCompletedAt: time(latest?.endedAt),
      activeRunId: runs.find(({ status }) => ["preparing", "starting", "running", "waiting"].includes(status))?.id ?? null, status: latest?.status ?? "idle",
      ...(runs.some(({ endedAt }) => endedAt === null) ? { handoffBlocked: true } : {}),
      lastError: latest?.failure?.message ?? null, lastErrorClass: latest?.failure?.class ?? null, usageLimitResetAt: time(latest?.failure?.resetsAt),
    };
  }

  #projection(thread: StandInThread): unknown {
    const none = Object.fromEntries(["runs", "attempts", "nodes", "subagents", "providerSessions", "providerTurns", "runtimeRequests", "messages", "plans", "turnItems", "checkpointScopes", "checkpoints", "contextHandoffs", "contextTransfers", "visibleTurnItems"].map((name) => [name, []]));
    const providerThreads = (thread.conversations ?? []).map(({ driver, id }) => ({
      id: `provider-thread-${id}`, driver, providerInstanceId: driver, providerSessionId: null, appThreadId: thread.id, ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: id, strength: "strong" }, nativeConversationHeadRef: null, status: "idle",
      firstRunOrdinal: null, lastRunOrdinal: null, handoffIds: [], forkedFrom: null, createdAt: iso(0), updatedAt: iso(0),
    }));
    if (thread.runs === undefined) return { thread: this.#shell(thread), ...none, providerThreads, updatedAt: iso(0) };
    const time = (at: number | null): string | null => (at === null ? null : new Date(at + this.ahead).toISOString());
    const base = { threadId: thread.id, nodeId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 1, title: null, startedAt: null, completedAt: null, updatedAt: iso(0) };
    const runs = thread.runs.map((run, index) => ({
      id: run.id, threadId: thread.id, ordinal: index + 1, providerInstanceId: run.model.instance, modelSelection: { instanceId: run.model.instance, model: run.model.model },
      providerThreadId: run.conversation === null ? null : `provider-thread-${run.conversation}`, userMessageId: run.message, rootNodeId: `node-${run.id}`, activeAttemptId: null, status: run.status,
      requestedAt: time(run.askedAt), startedAt: time(run.startedAt), completedAt: time(run.endedAt), checkpointId: null, contextHandoffId: null, ...(run.isHeld ? { queueHeld: true } : {}), ...(run.continues === undefined ? {} : { manualContinuationOfRunId: run.continues }),
    }));
    const messages = thread.runs.flatMap(({ id: runId, message: id, text, reply, createdBy = "user", scheduledTaskId, isWake, continues, askedAt, endedAt }) => [
      {
        createdBy, creationSource: createdBy === "agent" ? "mcp" : "web", ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }), id, threadId: thread.id, runId, nodeId: null, role: "user", text: text ?? "do it", attachments: [], streaming: false, createdAt: time(askedAt), updatedAt: time(askedAt),
        // T3 Code's own resume has a message that looks like a person's.
        ...(isWake || (continues !== undefined && text === undefined) ? { notification: { source: { kind: isWake ? "command" : "system" }, outcome: "updated", summary: isWake ? "Background activity updated" : "Resumed thread" } } : {}),
      },
      ...(reply === undefined
        ? []
        : [{ createdBy: "agent", creationSource: "web", id: `reply-${runId}`, threadId: thread.id, runId, nodeId: null, role: "assistant", text: reply, attachments: [], streaming: false, createdAt: time(endedAt ?? askedAt), updatedAt: time(endedAt ?? askedAt) }]),
    ]);
    const turnItems = thread.runs.flatMap(({ id: runId, hasWorked, usedTools, failure }, index) => [
      // T3 Code makes the folder of a new thread ready before its coding agent begins.
      ...(index === 0 ? [{ ...base, id: `ready-${runId}`, runId, status: "completed", type: "command_execution", title: "Workspace ready", input: "Preparing workspace", exitCode: 0 }] : []),
      ...(hasWorked ? [{ ...base, id: `item-${runId}`, runId, providerTurnId: `turn-${runId}`, status: "completed", type: "reasoning", text: "", streaming: false }] : []),
      ...(usedTools ? [{ ...base, id: `tool-${runId}`, runId, providerTurnId: `turn-${runId}`, status: "completed", type: "command_execution", title: "Tool call", input: "tool", exitCode: 0 }] : []),
      ...(failure === undefined ? [] : [{ ...base, id: `error-${runId}`, runId, nodeId: `node-${runId}`, status: "failed", type: "error", failure: { class: failure.class, message: failure.message, code: null, retryable: null, resetAt: time(failure.resetsAt) } }]),
    ]);
    const providerSessions = [...new Set(thread.runs.map(({ model }) => model.instance))].map((instance) => ({ id: `session-${instance}`, driver: instance, providerInstanceId: instance, status: "ready", cwd: "/srv", model: null, capabilities: capabilitiesOf(instance), createdAt: iso(0), updatedAt: iso(0), lastError: null }));
    return { thread: this.#shell(thread), ...none, providerThreads, runs, messages, turnItems, providerSessions, updatedAt: iso(0) };
  }

  #providerStatuses(): unknown {
    const usageLimits = this.limits === undefined ? {} : {
      usageLimits: {
        checkedAt: iso(this.limits.readAt),
        windows: this.limits.windows.map(({ id, minutes, used, resetsAt }) => ({ id, kind: "weekly", label: id, usedPercent: used, windowDurationMins: minutes, ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }) })),
      },
    };
    const model = (slug: string, name: string, shortName: string | undefined, isDefault = false) => ({ slug, name, ...(shortName === undefined ? {} : { shortName }), isCustom: false, isDefault, capabilities: null });
    const defaults = new Map<string, readonly ReturnType<typeof model>[]>([
      ["claudeAgent", [model("claude-opus-5-6", "Claude Opus 5.6", "Opus 5.6", true), model("claude-fable-5-1", "Claude Fable 5.1", "Fable 5.1")]],
      ["codex", [model("gpt-6.2-sol", "GPT-6.2 Sol", undefined, true), model("gpt-6.3-astra", "GPT-6.3 Astra", undefined)]],
      ["antigravity", [model("gemini-3.8-flash", "Gemini 3.8 Flash", undefined, true), model("gemini-3.8-pro", "Gemini 3.8 Pro", undefined)]],
    ]);
    const build = (instanceId: string, driver: string, displayName: string, extra: Record<string, unknown> = {}) => {
      const over = this.providerOverrides.get(instanceId);
      const baseModels = defaults.get(instanceId) ?? [];
      const models = over?.models !== undefined ? over.models.map((one) => ({ isCustom: false, capabilities: null, ...one })) : baseModels;
      return {
        instanceId, driver, displayName: over?.displayName ?? displayName, enabled: over?.enabled ?? true, installed: over?.installed ?? true,
        version: "1.6.4", status: over?.status ?? "ready", auth: over?.auth ?? { status: "authenticated" }, checkedAt: iso(0), models,
        ...(over?.availability === undefined ? {} : { availability: over.availability }),
        ...extra,
      };
    };
    const antigravity = build("antigravity", "antigravity", "Antigravity", { auth: this.providerOverrides.get("antigravity")?.auth ?? { status: "authenticated", email: this.email }, ...usageLimits });
    const claude = build("claudeAgent", "claudeAgent", "Claude");
    const codex = build("codex", "codex", "Codex");
    const disabled = { ...claude, instanceId: "claudeAgent_off", enabled: this.providerOverrides.get("claudeAgent_off")?.enabled ?? false, models: defaults.get("claudeAgent")! };
    const cursor = { ...claude, instanceId: "cursor", driver: "cursor", displayName: "Cursor", models: (this.providerOverrides.get("cursor")?.models ?? []).map((one) => ({ isCustom: false, capabilities: null, ...one })) };
    return { version: 1, type: "providerStatuses", payload: { providers: [claude, codex, antigravity, disabled, cursor] } };
  }
}
