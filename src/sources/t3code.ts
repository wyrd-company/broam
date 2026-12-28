import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { generateDpopKey, memoryCredentialStore, T3AuthError, T3Client, T3DecodeError, T3HttpError, T3NotFoundError, type CredentialStore, type StoredCredentials } from "@wyrd-company/t3code-lib";

import type { Seconds } from "../pools/types.ts";
import type { LimitReading, Project, Store, Thread } from "../store/store.ts";
import { DRIVERS, sessionDigest } from "./sessions.ts";

/** What Broam needs of a T3 Code server: to read its threads, and later to continue them. */
const SCOPES: ("orchestration:read" | "orchestration:operate")[] = ["orchestration:read", "orchestration:operate"];

type Shell = Awaited<ReturnType<T3Client["shell"]["snapshot"]>>;
type ProviderStatus = Awaited<ReturnType<T3Client["server"]["providers"]>>[number];

const seconds = (time: string): Seconds => Math.floor(Date.parse(time) / 1000);

const threadOf = (workspace: string, shell: Shell["threads"][number]): Thread => ({
  workspace,
  id: shell.id,
  project: shell.projectId,
  title: shell.title,
  // A fork is a conversation of its own, and not work that its parent started.
  parent: shell.lineage.relationshipToParent === "fork" ? null : shell.lineage.parentThreadId,
  group: shell.group ? { id: shell.group.id, name: shell.group.name } : null,
  // T3 Code knows the conversation of a run only some time after it began, so the thread is looked at again when it is over.
  latestRun: shell.latestRunId === null ? null : `${shell.latestRunId}${shell.activeRunId === null ? "" : " in progress"}`,
  latestRunAt: shell.latestRunId === null ? null : seconds(shell.latestRunRequestedAt ?? shell.updatedAt),
});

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

/** What a server says of Antigravity's limits: from which accounts its workspace uses it, and the readings of each. */
export interface AccountsThere {
  readonly accounts: readonly string[];
  readonly limits: readonly LimitReading[];
}
export interface Followed {
  readonly projects?: readonly Project[];
  readonly threads?: readonly Thread[];
  readonly antigravity?: AccountsThere;
}

/** One T3 Code server that Broam follows. */
export class T3Code {
  readonly workspace: string;
  readonly address: string;
  readonly #client: T3Client;
  /** The provider instances whose limits Broam reads here. */
  #limited: readonly ProviderStatus["instanceId"][] = [];

  /** Follows a workspace's server with the session that is in effect now. */
  constructor(store: Sessions, workspace: string, address: string) {
    this.workspace = workspace;
    this.address = address;
    this.#client = T3Client.create({ baseUrl: address, credentials: keptSession(store, store.sessionOf(workspace)?.number ?? 0), renewPairingSessions: true, clientLabel: "Broam" });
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
    const project = ({ id, title }: Shell["projects"][number]): Project => ({ workspace: this.workspace, id, name: title });
    // The stream leaves out what was archived before it began, and that can have been used this week.
    const archived = await this.#client.shell.archivedSnapshot(stop);
    report({ projects: archived.projects.map(project), threads: archived.threads.map((thread) => threadOf(this.workspace, thread)) });
    for await (const item of this.#client.shell.watch({ signal: stop })) {
      // A snapshot of project identities alone holds no threads that are new.
      if (item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined) {
        report({ projects: item.snapshot.projects.map(project), threads: item.snapshot.threads.map((thread) => threadOf(this.workspace, thread)) });
      } else if (item.kind === "thread.updated") report({ threads: [threadOf(this.workspace, item.thread)] });
      else if (item.kind === "project.updated") report({ projects: [project(item.project)] });
    }
  }

  async #followLimits(report: (followed: Followed) => void, stop: AbortSignal): Promise<void> {
    const watched = this.#client.server.watchConfig({ signal: stop, omitKeybindings: true, workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true, modelCapabilityProfiles: true });
    for await (const event of watched) {
      if (!("type" in event)) continue;
      const providers: readonly ProviderStatus[] | null = event.type === "snapshot" ? event.config.providers : event.type === "providerStatuses" ? event.payload.providers : null;
      if (providers === null) continue;
      const own = providers.filter(({ driver, enabled }) => driver === "antigravity" && enabled);
      this.#limited = own.map(({ instanceId }) => instanceId);
      // Without a reading, the server has not found out yet which account it is.
      const limits = own.flatMap(limitsOf);
      if (limits.length > 0) report({ antigravity: { accounts: [...new Set(limits.map(({ account }) => account))], limits } });
    }
  }

  /** Has the server read its Antigravity limits again when its last reading is five minutes old. The new one comes to who follows it. */
  async refreshLimits(): Promise<void> {
    for (const instanceId of this.#limited) await this.#client.server.refreshProviders({ instanceId, limitsOnly: true }, AbortSignal.timeout(30_000));
  }

  /** `silent`: the server that joined does not answer at its address. `refused`: it does, and does not take Broam's session. */
  async check(): Promise<"there" | "silent" | "refused"> {
    if ((await describe(this.address))?.id !== this.workspace) return "silent";
    const state = await this.#client.auth.sessionState(AbortSignal.timeout(10_000)).catch((error: unknown) => (error instanceof T3AuthError ? { authenticated: false } : null));
    if (state === null) return "silent";
    return state.authenticated ? "there" : "refused";
  }

  /** The sessions by which Xolotl knows a thread's conversations. A thread that is gone, or that this version cannot read, has none. */
  async sessionsOf(thread: string): Promise<string[]> {
    const detail = await this.#client.threads.detail(thread as Parameters<T3Client["threads"]["detail"]>[0], AbortSignal.timeout(30_000)).catch((error: unknown) => {
      if (error instanceof T3NotFoundError || error instanceof T3DecodeError) return null;
      throw error;
    });
    return (detail?.projection.providerThreads ?? []).flatMap(({ driver, nativeThreadRef }) => {
      const agent = DRIVERS[driver]?.agent;
      return agent === undefined || !nativeThreadRef?.nativeId ? [] : [sessionDigest(agent, nativeThreadRef.nativeId)];
    });
  }

  async close(): Promise<void> {
    await this.#client.close();
  }
}

/** Which T3 Code server answers at an address, or `null` when none does. */
export async function describe(address: string): Promise<{ readonly id: string; readonly name: string } | null> {
  const client = T3Client.create({ baseUrl: address });
  try {
    const { environmentId: id, label: name } = await client.auth.descriptor(AbortSignal.timeout(3000));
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
