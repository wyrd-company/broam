import { createHash, randomBytes } from "node:crypto";

import type { Tasks } from "../background/tasks.ts";
import type { ErrorAnswer, JoinAnswer, JoinRequest } from "../interface/http-api.generated.ts";
import { onChange, type Log } from "../log.ts";
import { INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import { describe, pair, T3Code, type Followed } from "../sources/t3code.ts";
import type { Xolotl } from "../sources/xolotl.ts";
import type { Store, Workspace } from "../store/store.ts";
import type { Turns } from "../turns/turns.ts";
import type { Milliseconds } from "../turns/types.ts";
import { VERSION } from "../version.ts";

/** How far back a thread can have run whose conversations are still of use. */
const LOOK_BACK = 5 * WEEK;
/** How many threads of one server are read at once. */
const READERS = 3;
/** How many threads a look asks at most what began them. After an update there are those of a whole week. */
const TRACED = 60;
/** How long a workspace may stay catching up on the monotonic clock before it is out of reach. */
export const CATCH_UP_MS = 60_000;

/**
 * Whether Broam's picture of a workspace's shell state is current on its live connection, catching up (for at most
 * 60 seconds on the monotonic clock after start, join, or disconnect), or out of reach (60 seconds elapsed without
 * becoming current).
 */
export type WorkspacePicture = "current" | "catching-up" | "out-of-reach";

type PictureEntry =
  | { readonly state: "current" }
  | { readonly state: "catching-up"; readonly since: Milliseconds }
  | { readonly state: "out-of-reach" };

/** Tracks each joined workspace's shell synchronization picture on Broam's monotonic clock with one shared timer. */
export class WorkspacePictures {
  readonly #nowMono: () => Milliseconds;
  readonly #catchUpMs: Milliseconds;
  readonly #onChange: ((workspace: string, state: WorkspacePicture) => void) | undefined;
  readonly #entries = new Map<string, PictureEntry>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerAt: Milliseconds = Infinity;
  #stopped = false;

  constructor(options: {
    readonly nowMonotonic?: () => Milliseconds;
    readonly catchUpMs?: Milliseconds;
    readonly onChange?: (workspace: string, state: WorkspacePicture) => void;
  } = {}) {
    this.#nowMono = options.nowMonotonic ?? (() => performance.now());
    this.#catchUpMs = options.catchUpMs ?? CATCH_UP_MS;
    this.#onChange = options.onChange;
  }

  /** Present state of a tracked workspace, or `undefined` when not tracked. Pure read; never resets timers. */
  stateOf(workspace: string): WorkspacePicture | undefined {
    const entry = this.#entries.get(workspace);
    if (entry === undefined) return undefined;
    if (entry.state === "catching-up" && this.#nowMono() >= entry.since + this.#catchUpMs) return "out-of-reach";
    return entry.state;
  }

  /**
   * Starts catching up from start, join, or a lost connection. Repeated calls while already catching up or out of
   * reach never start the 60-second monotonic clock anew.
   */
  beginCatchUp(workspace: string): void {
    if (this.#stopped) return;
    const prev = this.stateOf(workspace);
    if (prev === "catching-up") return;
    if (prev === "out-of-reach") {
      this.#entries.set(workspace, { state: "out-of-reach" });
      this.#arm();
      return;
    }
    this.#entries.set(workspace, { state: "catching-up", since: this.#nowMono() });
    this.#arm();
    if (prev === "current") this.#onChange?.(workspace, "catching-up");
  }

  /** Marks this connection's shell picture complete (whole snapshot or end of replay). */
  markCurrent(workspace: string): void {
    if (this.#stopped) return;
    const prev = this.stateOf(workspace);
    this.#entries.set(workspace, { state: "current" });
    this.#arm();
    if (prev !== "current") this.#onChange?.(workspace, "current");
  }

  /** Removes a workspace that is no longer joined. */
  remove(workspace: string): void {
    this.#entries.delete(workspace);
    this.#arm();
  }

  /** Advances expired catching-up workspaces to `out-of-reach` and fires their wake callbacks. */
  tick(): void {
    if (this.#stopped) return;
    const now = this.#nowMono();
    const expired: string[] = [];
    for (const [id, entry] of this.#entries) {
      if (entry.state === "catching-up" && now >= entry.since + this.#catchUpMs) {
        this.#entries.set(id, { state: "out-of-reach" });
        expired.push(id);
      }
    }
    this.#arm();
    for (const id of expired) this.#onChange?.(id, "out-of-reach");
  }

  stop(): void {
    this.#stopped = true;
    this.#clearTimer();
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#timerAt = Infinity;
  }

  #arm(): void {
    if (this.#stopped) return this.#clearTimer();
    let earliest = Infinity;
    for (const entry of this.#entries.values()) {
      if (entry.state === "catching-up") earliest = Math.min(earliest, entry.since + this.#catchUpMs);
    }
    if (!Number.isFinite(earliest)) return this.#clearTimer();
    if (this.#timer !== null && this.#timerAt <= earliest) return;
    this.#clearTimer();
    this.#timerAt = earliest;
    this.#timer = setTimeout(() => {
      this.#clearTimer();
      this.tick();
    }, Math.max(0, Math.ceil(earliest - this.#nowMono())));
    this.#timer.unref();
  }
}

export interface JoinRefusal {
  readonly status: 403 | 409 | 422;
  readonly error: ErrorAnswer["error"];
}

const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What is written about workspaces. It can be done by another thread, and is done in the order in which it is asked for. */
type Later<Methods> = { readonly [Name in keyof Methods]: Methods[Name] extends (...given: infer Given) => infer Result ? (...given: Given) => Result | Promise<Result> : never };
export interface Writer extends Later<Pick<Tasks, "saveProjects" | "saveThreads" | "saveSessions" | "takeLimits" | "join" | "workspaceOf" | "renewSession" | "saveScheduled" | "setSilent">> {}

/** What the rest of Broam does with what a workspace has, and knows. */
export interface Others {
  /** Something is done in threads now, or no longer. */
  readonly heard: Turns["heard"];
  /** Whether a person has set a limit yet. */
  readonly isLimited: () => boolean;
  /** A workspace that had been removed joined again as a fresh one. */
  readonly rejoined?: (workspace: string) => void;
  /** A server's list of provider instances arrived or changed. */
  readonly providers?: (workspace: string) => void;
  /** Called whenever a workspace's shell picture changes between `catching-up`, `current`, and `out-of-reach`. */
  readonly pictureChanged?: (workspace: string, state: WorkspacePicture) => void;
  /** Whether a message is the one that a workflow's start sent. */
  readonly isWorkflows?: (workspace: string, message: string) => boolean;
}

/** The workspaces that have joined: whose they are, and what their T3 Code servers have. */
export class Workspaces {
  readonly #store: Store;
  readonly #writer: Writer;
  readonly #xolotl: Xolotl;
  readonly #others: Others;
  readonly #log: Log;
  readonly #now: () => Seconds;
  readonly #connect: (workspace: Workspace) => T3Code;
  readonly #followed = new Map<string, { readonly server: T3Code; readonly stop: AbortController }>();
  readonly #unreachableSince = new Map<string, Seconds>();
  readonly #pictures: WorkspacePictures;
  /** The look at each workspace that is under way. */
  readonly #looking = new Map<string, Promise<void>>();
  /** What was last wrong with each server, so that it is said once. */
  readonly #failures = new Map<string, (text: string) => void>();
  /** The change of each workspace's session that is under way, or was the last. */
  readonly #changes = new Map<string, Promise<void>>();
  #isStopped = false;

  /** `store` is only read. */
  constructor(
    store: Store,
    writer: Writer,
    xolotl: Xolotl,
    others: Others,
    log: Log,
    now: () => Seconds,
    connect = ({ id, address }: Workspace): T3Code => new T3Code({ session: (number) => store.session(number), sessionOf: (workspace) => store.sessionOf(workspace), renewSession: (...given) => writer.renewSession(...given) }, id, address),
    timing?: { readonly nowMonotonic?: () => Milliseconds; readonly catchUpMs?: Milliseconds },
  ) {
    this.#store = store;
    this.#writer = writer;
    this.#xolotl = xolotl;
    this.#others = others;
    this.#log = log;
    this.#now = now;
    this.#connect = connect;
    this.#pictures = new WorkspacePictures({
      ...(timing?.nowMonotonic === undefined ? {} : { nowMonotonic: timing.nowMonotonic }),
      ...(timing?.catchUpMs === undefined ? {} : { catchUpMs: timing.catchUpMs }),
      onChange: (workspace, state) => this.#others.pictureChanged?.(workspace, state),
    });
  }

  /** Follows the servers of the workspaces that have joined before. */
  start(): void {
    for (const workspace of this.#store.workspaces()) this.#follow(workspace);
  }

  async stop(): Promise<void> {
    this.#isStopped = true;
    this.#pictures.stop();
    await Promise.all(this.#changes.values());
    await Promise.all([...this.#followed.keys()].map((id) => this.#unfollow(id)));
    await Promise.all(this.#looking.values());
  }

  all(): (Workspace & { readonly unreachableSince: Seconds | null })[] {
    const silentSince = this.#store.silentSince();
    return this.#store.workspaces().map((workspace) => ({ ...workspace, unreachableSince: this.#unreachableSince.get(workspace.id) ?? silentSince.get(workspace.id) ?? null }));
  }

  /** The T3 Code server that Broam follows for a workspace. */
  server(id: string): T3Code | undefined {
    return this.#followed.get(id)?.server;
  }

  /** Whether Broam's picture of this workspace's shell state is `current`, `catching-up`, or `out-of-reach`. */
  picture(id: string): WorkspacePicture {
    return this.#pictures.stateOf(id) ?? (this.#store.workspaces().some((workspace) => workspace.id === id) ? "catching-up" : "current");
  }

  /** The workspace that a token belongs to, or `null`. The first use of a new token puts what came with it into effect. */
  async authenticate(token: string): Promise<string | null> {
    // Every hook asks this, and hardly ever is a token new.
    const known = this.#store.isKnown(digestOf(token));
    if (known === null || !known.isNew) return known?.id ?? null;
    const found = await this.#writer.workspaceOf(digestOf(token));
    if (found?.isNew) this.#changes.set(found.id, this.#change(found.id, this.#changes.get(found.id)));
    return found?.id ?? null;
  }

  /** Follows every workspace that has joined and is not followed yet, and stops following any that was removed. Returns the IDs that were removed. */
  sync(): string[] {
    const joined = new Map(this.#store.workspaces().map((workspace) => [workspace.id, workspace]));
    const removed: string[] = [];
    for (const id of [...this.#followed.keys()]) {
      if (joined.has(id)) continue;
      removed.push(id);
      const followed = this.#followed.get(id)!;
      this.#followed.delete(id);
      this.#unreachableSince.delete(id);
      this.#pictures.remove(id);
      this.#failures.delete(id);
      followed.stop.abort();
      const closing = this.#close(id, followed.server, this.#changes.get(id));
      this.#changes.set(id, closing);
      void closing.finally(() => this.#changes.get(id) === closing && this.#changes.delete(id));
    }
    for (const [id, workspace] of joined) {
      if (this.#followed.has(id) || this.#isStopped) continue;
      const pending = this.#changes.get(id);
      if (pending === undefined) this.#follow(workspace);
      else {
        this.#pictures.beginCatchUp(id);
        const following = this.#change(id, pending);
        this.#changes.set(id, following);
        void following.finally(() => this.#changes.get(id) === following && this.#changes.delete(id));
      }
    }
    return removed;
  }

  /** Follows a workspace's server as it is in effect when the change before this one is done, so that the last change wins whatever takes longest. */
  async #change(id: string, before: Promise<void> | undefined): Promise<void> {
    await before;
    await this.#unfollow(id).catch((error: unknown) => this.#failed(id, error));
    const workspace = this.#store.workspaces().find((one) => one.id === id);
    if (workspace !== undefined && !this.#isStopped) this.#follow(workspace);
  }

  async #close(id: string, server: T3Code, before: Promise<void> | undefined): Promise<void> {
    await before;
    await server.close().catch((error: unknown) => this.#failed(id, error));
  }

  /** Has a workspace join, or join again. Nothing is changed when it is refused. */
  async join(request: JoinRequest): Promise<JoinAnswer | JoinRefusal> {
    const { server, addresses } = request;
    const keys: { readonly sha256: string; readonly "client-id": string }[] = [];
    for (const { sha256, "coding-agents": agents } of request["client-keys"]) {
      const client = await this.#xolotl.clientOf(sha256.toLowerCase());
      if (client === null) return { status: 403, error: { code: "unknown-client-key", message: `Xolotl does not know the key that ${listed(agents.map((agent) => AGENTS[agent]))} ${agents.length === 1 ? "uses" : "use"} here.` } };
      keys.push({ sha256, "client-id": client });
    }
    const taken = this.#taken(server.id, keys);
    if (taken !== null) return taken;

    const tried: { readonly address: string; readonly result: string }[] = [];
    let address: string | undefined;
    for (const candidate of addresses) {
      const there = await describe(candidate);
      if (there?.id === server.id) {
        address = candidate;
        break;
      }
      tried.push({ address: candidate, result: there === null ? "No answer" : "Another server answers there" });
    }
    if (address === undefined) return { status: 422, error: { code: "server-unreachable", message: "Broam cannot reach this T3 Code server.", tried } };
    const session = await pair(address, request["pairing-code"]);
    if (session === null) return { status: 422, error: { code: "pairing-refused", message: "The T3 Code server refused the pairing code. Run the command again." } };

    // Another server may have joined with the key while this one was asked.
    const takenMeanwhile = this.#taken(server.id, keys);
    if (takenMeanwhile !== null) return takenMeanwhile;
    const token = `brm_${randomBytes(32).toString("base64url")}`;
    const isFirst = !this.#store.workspaces().some(({ id }) => id === server.id);
    const clients = [...new Set(keys.map((key) => key["client-id"]))];
    await this.#writer.join({ workspace: server.id, name: server.name, address, clients, token: digestOf(token), session });
    const workspace = this.#store.workspaces().find(({ id }) => id === server.id)!;
    if (isFirst) {
      this.#others.rejoined?.(server.id);
      this.#pictures.beginCatchUp(server.id);
      const pending = this.#changes.get(server.id);
      if (pending === undefined) this.#follow(workspace);
      else {
        const following = this.#change(server.id, pending);
        this.#changes.set(server.id, following);
        void following.finally(() => this.#changes.get(server.id) === following && this.#changes.delete(server.id));
      }
    }
    this.#log.good("Workspaces", `${server.name} has joined${isFirst ? "" : " again"}, with ${listed(clients)}, at ${address}${isFirst ? "" : ". It takes effect when its new token is first used"}`);
    return { "broam-version": VERSION, workspace: { id: server.id, name: server.name }, address, "client-keys": keys, held: workspace.held, "limits-set": this.#others.isLimited(), token };
  }

  #taken(server: string, keys: readonly { readonly "client-id": string }[]): JoinRefusal | null {
    const owner = this.#store.ownerOf(keys.map((key) => key["client-id"]), server);
    return owner === null ? null : { status: 409, error: { code: "client-key-taken", message: `The Xolotl key ${owner.client} already belongs to the server "${owner.name}". If that one is gone, remove it on the budget page and run this again.` } };
  }

  #follow(workspace: Workspace): void {
    const { id, name, address } = workspace;
    const server = this.#connect(workspace);
    const stop = new AbortController();
    this.#followed.set(id, { server, stop });
    this.#pictures.beginCatchUp(id);
    const report = ({ projects = [], threads = [], seen = [], isWhole, gone, antigravity, providers, synced }: Followed): void => {
      if (stop.signal.aborted) return;
      // Nobody waits for what is written, and what threads do is taken at once.
      const writes = [projects.length > 0 && this.#writer.saveProjects(projects), threads.length > 0 && this.#writer.saveThreads(threads, server.drivers), antigravity !== undefined && this.#writer.takeLimits(id, antigravity)];
      void Promise.all(writes).catch((error: unknown) => this.#failed(id, error));
      if (seen.length > 0 || isWhole || (gone?.length ?? 0) > 0) this.#others.heard(id, seen, isWhole, gone);
      if (synced === true) this.#pictures.markCurrent(id);
      else if (synced === false) this.#pictures.beginCatchUp(id);
      if (providers) this.#others.providers?.(id);
    };
    this.#failures.set(id, onChange((text) => this.#log.bad("Workspaces", `${name} at ${address}: ${text}`)));
    void server.follow(report, (error) => this.#failed(id, error), stop.signal);
  }

  #failed(id: string, error: unknown): void {
    this.#failures.get(id)?.(error instanceof Error ? error.message : String(error));
  }

  async #unfollow(id: string): Promise<void> {
    const followed = this.#followed.get(id);
    this.#followed.delete(id);
    followed?.stop.abort();
    await followed?.server.close();
  }

  /** Looks after every workspace: whether its server answers, its limits, and whose the conversations are that no thread has yet. One that is still being looked at is left out. */
  async look(): Promise<void> {
    await Promise.all(this.#store.workspaces().filter(({ id }) => !this.#looking.has(id)).map((workspace) => {
      const looking = this.#lookAt(workspace).catch((error: unknown) => this.#failed(workspace.id, error)).finally(() => this.#looking.delete(workspace.id));
      this.#looking.set(workspace.id, looking);
      return looking;
    }));
  }

  async #lookAt(workspace: Workspace): Promise<void> {
    const server = this.#followed.get(workspace.id)?.server;
    if (server === undefined) return;
    const state = await server.check();
    if (this.#followed.get(workspace.id)?.server !== server) return;
    const since = this.#unreachableSince.get(workspace.id);
    if (state === "there") {
      if (since !== undefined) this.#log.good("Workspaces", `${workspace.name} answers again`);
      this.#unreachableSince.delete(workspace.id);
      if (this.#store.silentSince().has(workspace.id)) await this.#writer.setSilent(workspace.id, null);
      // One server's failure keeps nothing from the others, and is tried again a minute later.
      await server.refreshLimits().catch((error: unknown) => this.#failed(workspace.id, error));
      await this.#findSessions(workspace, server).catch((error: unknown) => this.#failed(workspace.id, error));
      await this.#traceThreads(workspace, server).catch((error: unknown) => this.#failed(workspace.id, error));
    } else if (since === undefined) {
      // It can have been silent before this Broam started.
      const silentSince = this.#store.silentSince().get(workspace.id);
      this.#unreachableSince.set(workspace.id, silentSince ?? this.#now());
      if (silentSince === undefined) await this.#writer.setSilent(workspace.id, this.#now());
      this.#log.bad("Workspaces", state === "silent" ? `${workspace.name} at ${workspace.address} does not answer. New turns there go ahead. Trying again every minute` : `${workspace.name} at ${workspace.address} does not accept Broam's session any more. Run the setup command there again`);
    }
  }

  /** Reads the conversations of the threads that ran, when Xolotl has measured one that no thread is known to have. */
  async #findSessions({ id }: Workspace, server: T3Code): Promise<void> {
    const from = this.#now() - LOOK_BACK;
    if (!this.#store.hasUnknownSession(id, from)) return;
    const threads = this.#store.threadsToRead(id, Math.max(from, (this.#store.oldestInterval() ?? 0) - INTERVAL));
    const read = async (): Promise<void> => {
      for (let thread = threads.shift(); thread !== undefined; thread = threads.shift()) {
        const { sessions, beganWith } = await server.lookInto(thread.id);
        await this.#writer.saveSessions(id, thread.id, thread.run, sessions);
        if (beganWith !== null) await this.#keepBeginning(id, thread.id, beganWith);
      }
    };
    await Promise.all(Array.from({ length: READERS }, read));
  }

  async #keepBeginning(id: string, thread: string, beganWith: Awaited<ReturnType<T3Code["lookInto"]>>["beganWith"]): Promise<void> {
    await this.#writer.saveScheduled(id, thread, beganWith !== null && (beganWith.scheduledTaskId !== null || this.#others.isWorkflows?.(id, beganWith.message) === true));
  }

  /** Looks once what began each thread that ran lately and that no other thread started. */
  async #traceThreads({ id }: Workspace, server: T3Code): Promise<void> {
    const threads = this.#store.threadsToTrace(id, this.#now() - WEEK, TRACED);
    const trace = async (): Promise<void> => {
      for (let thread = threads.shift(); thread !== undefined; thread = threads.shift()) await this.#keepBeginning(id, thread, (await server.lookInto(thread)).beganWith);
    };
    await Promise.all(Array.from({ length: READERS }, trace));
  }
}

const AGENTS = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" } as const;
const listed = (names: readonly string[]): string => new Intl.ListFormat("en-GB", { type: "conjunction" }).format(names);
