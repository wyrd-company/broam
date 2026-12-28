import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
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
}

export interface StandInLimits {
  readonly readAt: number;
  readonly windows: readonly { readonly id: string; readonly minutes: number; readonly used: number; readonly resetsAt?: number }[];
}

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
  readonly detailsRead: string[] = [];
  /** How often it was asked to read its limits again. */
  limitsAsked = 0;
  limits: StandInLimits | undefined;
  /** The Google account that its Antigravity is signed in to. */
  email = "Ana@example.com";
  url = "";
  readonly #server: Server;
  readonly #sockets = new WebSocketServer({ noServer: true });
  readonly #tickets = new Set<string>();
  #port = 0;
  #sequence = 1;
  /** Where to send the changes of what a client follows. */
  readonly #following: { readonly tag: string; readonly send: (value: unknown) => void }[] = [];

  constructor(name = "build-box", id: string = randomUUID()) {
    this.name = name;
    this.id = id;
    this.#server = createServer((request, response) => void this.#answer(request, response));
    this.#server.on("upgrade", (request, socket, head) => {
      const ticket = new URL(request.url ?? "/", "http://t3").searchParams.get("wsTicket") ?? "";
      if (!this.#tickets.delete(ticket)) return void socket.destroy();
      this.#sockets.handleUpgrade(request, socket, head, (client) => client.on("message", (data) => this.#receive(client, String(data))));
    });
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
    this.#tell("orchestration.subscribeShell", { kind: "project.updated", sequence: ++this.#sequence, project: this.#project(project) });
    this.#tell("orchestration.subscribeShell", { kind: "thread.updated", sequence: ++this.#sequence, location: "active", thread: this.#shell(thread) });
  }

  setLimits(limits: StandInLimits): void {
    this.limits = limits;
    this.#tell("subscribeServerConfig", this.#providerStatuses());
  }

  #tell(tag: string, value: unknown): void {
    for (const follower of this.#following) if (follower.tag === tag) follower.send(value);
  }

  async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const { pathname } = new URL(request.url ?? "/", "http://t3");
    const refuse = (): void => send(401, { _tag: "EnvironmentAuthInvalidError", code: "auth_invalid", reason: "invalid_credential" });
    const isKnown = this.sessions.has(request.headers.authorization?.replace("DPoP ", "") ?? "");
    if (pathname === "/.well-known/t3/environment") return send(200, { environmentId: this.id, label: this.name, platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.18", orchestrationProtocolVersion: 2, capabilities: { repositoryIdentity: true } });
    if (pathname === "/oauth/token") {
      const form = new URLSearchParams(await text(request));
      const isRenewal = form.get("subject_token_type") === "urn:ietf:params:oauth:token-type:access_token";
      if (!(isRenewal ? this.sessions : this.pairingCodes).delete(form.get("subject_token") ?? "")) return refuse();
      const token = `session-${randomUUID()}`;
      this.sessions.add(token);
      return send(200, { access_token: token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "DPoP", expires_in: 3600, scope: form.get("scope") ?? "orchestration:read orchestration:operate" });
    }
    if (pathname === "/api/auth/session") return send(200, { authenticated: isKnown, auth: { policy: "loopback-browser", bootstrapMethods: ["one-time-token"], sessionMethods: ["dpop-access-token"], sessionCookieName: "t3" } });
    if (!isKnown) return refuse();
    if (pathname.startsWith("/api/auth/websocket-ticket")) {
      const ticket = randomUUID();
      this.#tickets.add(ticket);
      return send(200, { ticket, expiresAt: iso(Date.now() / 1000 + 300) });
    }
    const thread = this.threads.get(/^\/api\/orchestration\/threads\/([^/]+)$/u.exec(pathname)?.[1] ?? "");
    if (thread === undefined) return send(404, { error: "not_found" });
    this.detailsRead.push(thread.id);
    send(200, { snapshotSequence: this.#sequence, projection: this.#projection(thread) });
  }

  #receive(client: WebSocket, data: string): void {
    for (const envelope of [JSON.parse(data)].flat() as { _tag: string; id: string; tag: string }[]) {
      const send = (value: unknown): void => client.send(JSON.stringify(value));
      if (envelope._tag === "Ping") send({ _tag: "Pong" });
      if (envelope._tag !== "Request") continue;
      const { id, tag } = envelope;
      const chunk = (value: unknown): void => send({ _tag: "Chunk", requestId: id, values: [value] });
      if (tag === "orchestration.subscribeShell") chunk({ kind: "snapshot", snapshot: this.#snapshot() });
      else if (tag === "subscribeServerConfig") chunk(this.#providerStatuses());
      else {
        if (tag === "server.refreshProviders") this.limitsAsked++;
        const value = tag === "orchestration.getArchivedShellSnapshot" ? { schemaVersion: 2, snapshotSequence: this.#sequence, projects: [], threads: [] } : { providers: [] };
        send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
        continue;
      }
      this.#following.push({ tag, send: chunk });
    }
  }

  #snapshot(): unknown {
    return { schemaVersion: 2, snapshotSequence: this.#sequence, projects: [...this.projects.keys()].map((id) => this.#project(id)), threads: [...this.threads.values()].map((thread) => this.#shell(thread)), archivedThreads: [] };
  }

  #project(id: string): unknown {
    return { id, title: this.projects.get(id), workspaceRoot: `/srv/${id}`, defaultModelSelection: null, scripts: [], createdAt: iso(0), updatedAt: iso(0) };
  }

  #shell({ id, project = "project-1", title = id, parent, group, ranAt, isRunning = false }: StandInThread): Record<string, unknown> {
    return {
      createdBy: "user", creationSource: "web", id, projectId: project, title, group: group ?? null,
      providerInstanceId: "claudeAgent", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-6" },
      runtimeMode: "auto", interactionMode: "default", branch: null, worktreePath: null,
      lineage: { parentThreadId: parent ?? null, relationshipToParent: parent === undefined ? null : "subagent", rootThreadId: parent ?? id },
      forkedFrom: null, activeProviderThreadId: null,
      latestRunId: ranAt === undefined ? null : `run-${id}-${ranAt}`, latestRunRequestedAt: ranAt === undefined ? null : iso(ranAt),
      activeRunId: isRunning ? `run-${id}-${ranAt}` : null, status: ranAt === undefined ? "idle" : isRunning ? "running" : "completed",
      pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: null, hasActionableProposedPlan: false,
      itemCount: 0, visibleItemCount: 0, createdAt: iso(0), updatedAt: iso(ranAt ?? 0), archivedAt: null, settledOverride: null, settledAt: null, deletedAt: null,
    };
  }

  #projection(thread: StandInThread): unknown {
    const none = Object.fromEntries(["runs", "attempts", "nodes", "subagents", "providerSessions", "providerTurns", "runtimeRequests", "messages", "plans", "turnItems", "checkpointScopes", "checkpoints", "contextHandoffs", "contextTransfers", "visibleTurnItems"].map((name) => [name, []]));
    const providerThreads = (thread.conversations ?? []).map(({ driver, id }) => ({
      id: `provider-thread-${id}`, driver, providerInstanceId: driver, providerSessionId: null, appThreadId: thread.id, ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: id, strength: "strong" }, nativeConversationHeadRef: null, status: "idle",
      firstRunOrdinal: null, lastRunOrdinal: null, handoffIds: [], forkedFrom: null, createdAt: iso(0), updatedAt: iso(0),
    }));
    return { thread: this.#shell(thread), ...none, providerThreads, updatedAt: iso(0) };
  }

  #providerStatuses(): unknown {
    const usageLimits = this.limits === undefined ? {} : {
      usageLimits: {
        checkedAt: iso(this.limits.readAt),
        windows: this.limits.windows.map(({ id, minutes, used, resetsAt }) => ({ id, kind: "weekly", label: id, usedPercent: used, windowDurationMins: minutes, ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }) })),
      },
    };
    const antigravity = { instanceId: "antigravity", driver: "antigravity", displayName: "Antigravity", enabled: true, installed: true, version: "1.6.4", status: "ready", auth: { status: "authenticated", email: this.email }, checkedAt: iso(0), models: [], ...usageLimits };
    return { version: 1, type: "providerStatuses", payload: { providers: [antigravity] } };
  }
}
