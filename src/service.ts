import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdaptorServer } from "@hono/node-server";

import { Ready, type EventsStopped, type Working } from "./allowances/ready.ts";
import type { OpenRelease } from "./allowances/releases.ts";
import { gateList } from "./api/budgets.ts";
import { Kiroshi } from "./api/kiroshi.ts";
import type { Front } from "./api/people.ts";
import { api } from "./api/server.ts";
import { Background, type Answer } from "./background/background.ts";
import type { Stands } from "./background/tasks.ts";
import { NEARLY } from "./budgets/payments.ts";
import { changeSetWakeText, idsOfChangeSetWake } from "./change-sets/wakeups.ts";
import { trust } from "./configuration/authorities.ts";
import { ConfigurationError, type Loaded } from "./configuration/configuration.ts";
import { readSecret, SecretError } from "./configuration/secrets.ts";
import type { Configuration } from "./configuration/service.ts";
import { blockersOf, isCurrentStanding, placeOf, roomOnOf, type BlockersFacts } from "./decisions/blockers.ts";
import { Stand } from "./decisions/combined.ts";
import { asTimePasses, nextPlanChange, nextReset, type Going } from "./decisions/standing.ts";
import { GateEvents } from "./events/gates.ts";
import { resetEvents } from "./events/resets.ts";
import type { Secret } from "./interface/configuration.generated.ts";
import type { PeopleAnswer } from "./interface/http-api.generated.ts";
import { Attributions, factsBy } from "./labels/attribution.ts";
import { ancestorsFrom, labelThere, type Facts } from "./labels/labels.ts";
import { consoleLog, onChange, type Log } from "./log.ts";
import { familyNameOf, kindOf, partsInVain, providerName, windowNameOf } from "./pools/limits.ts";
import { MINUTE, poolId, type Seconds } from "./pools/types.ts";
import { NatsSink, type EventSink } from "./sources/nats.ts";
import { providerOf } from "./sources/sessions.ts";
import { Xolotl, XolotlError, type AccountNow } from "./sources/xolotl.ts";
import { BEGINS_WITHIN, savedProviderOf, startClaimsOf, Starts, WAITING_FOR, waitingStartsOf } from "./starts/starts.ts";
import type { LaunchLookup } from "./starts/types.ts";
import { UNASSIGNED_BUDGET } from "./store/budget-tables.ts";
import { check, OtherVersionError } from "./store/database.ts";
import { Store, TABLES, type Place } from "./store/store.ts";
import { TABLES as TURN_TABLES, TurnStore } from "./store/turn-store.ts";
import { Turns, unseen, type Blockers } from "./turns/turns.ts";
import type { Model } from "./turns/types.ts";
import { VERSION } from "./version.ts";
import { workTypeNames } from "./work-types/work-types.ts";
import { Workspaces, type Writer } from "./workspaces/workspaces.ts";

const EVERY = 60_000;
const AGAIN = 5000;
const RENEWS = 5000;
const TOGETHER = 100;
const SETUP = "npx @wyrd-company/broam-hook setup";
const CS_FIRST_BACKOFF = 5;
const CS_MAX_BACKOFF = 5 * MINUTE;
const CS_PATIENCE_MS = 30_000;

export interface Options {
  readonly log?: Log;
  readonly now?: () => Seconds;
  readonly runs?: boolean;
  readonly isApart?: boolean;
  readonly askHoldAfter?: number;
  readonly launch?: LaunchLookup;
  readonly released?: () => readonly OpenRelease[];
  readonly events?: EventSink;
  readonly eventRetryMs?: number;
  readonly catchUpMs?: number;
  readonly togetherMs?: number;
}

const clock = (): Seconds => Math.floor(Date.now() / 1000);

function keptUntil<Value>(state: () => number, work: () => Value): () => Value {
  let kept: { readonly state: number; readonly value: Value } | undefined;
  return () => {
    const present = state();
    if (kept?.state !== present) kept = { state: present, value: work() };
    return kept.value;
  };
}

/** `broam serve`: everything put together. Hooks are answered here, and what takes long is done in the background. */
export class Service {
  readonly #configuration: Configuration;
  readonly #log: Log;
  readonly #runs: boolean;
  readonly #background: Background;
  readonly #store: Store;
  readonly #turnStore: TurnStore;
  readonly #xolotl: Xolotl;
  readonly #kiroshi: Kiroshi;
  readonly #workspaces: Workspaces;
  readonly #turns: Turns;
  readonly #starts: Starts;
  readonly #events: GateEvents | null;
  readonly #ready: Ready;
  readonly #standing: () => Stands;
  readonly #now: () => Seconds;
  readonly #togetherMs: number;
  readonly #server: Server;
  readonly #stop = new AbortController();
  readonly #wakingCs = new Set<string>();
  #loops: Promise<unknown> = Promise.resolve();
  #refreshing: Promise<void> | null = null;
  #refreshAgain = false;
  #resetWake: (() => void) | null = null;
  #soon: ReturnType<typeof setTimeout> | null = null;

  private constructor(
    { value: configuration, originOf }: Loaded<Configuration>,
    turnStore: TurnStore,
    background: Background,
    actions: readonly string[],
    { log = consoleLog, now = clock, runs = true, askHoldAfter, launch, released = () => [], events, eventRetryMs, catchUpMs, togetherMs = TOGETHER }: Options,
  ) {
    this.#configuration = configuration;
    this.#log = log;
    this.#runs = runs;
    this.#now = now;
    this.#togetherMs = togetherMs;
    this.#background = background;
    this.#turnStore = turnStore;
    const store = new Store(configuration["state-dir"], "read");
    this.#store = store;
    this.#xolotl = new Xolotl(configuration.xolotl.url, () => readSecret(configuration.xolotl.key, configuration.vault, originOf(["xolotl", "key"]).folder));
    this.#kiroshi = new Kiroshi(configuration.kiroshi.url);
    const failed = (error: unknown): void => log.bad("Broam", error instanceof XolotlError ? error.message : String((error as Error).stack ?? error));

    const standing = (): Stands => {
      const [stands, turns, starts, ready] = [asTimePasses(background.stands, now()), this.#turns, this.#starts, this.#ready];
      const claims = keptUntil(() => turnStore.writesTo("claim", "start"), () => [...turns.claims(), ...starts.claims()]);
      const releases = keptUntil(() => turnStore.writesTo("release"), () => [...ready.open(stands), ...released()]);
      const narrowedHolders = keptUntil(() => turnStore.writesTo("turn", "start", "run_span", "pending_send"), () => [...turns.narrowedHolders(), ...starts.narrowedHolders()]);
      return {
        ...stands,
        now: now(),
        get claims() {
          return claims();
        },
        get releases() {
          return releases();
        },
        get narrowedHolders() {
          return narrowedHolders();
        },
      };
    };
    this.#standing = standing;
    const held = keptUntil(() => store.othersWrote, () => new Set(store.workspaces().flatMap((one) => (one.held ? [one.id] : []))));
    const heldToBudgets = (): ReadonlySet<string> => (background.stands.isLimited ? held() : new Set());
    const labelFacts = (): Facts => ({
      covers: background.stands.covers,
      place: (workspace, id) => this.#turns.thread(workspace, id),
      said: (workspace, id, part) => store.saidOf(workspace, id, part),
    });
    const known = keptUntil(() => store.othersWrote, () => ({ budgets: store.books.budgets(), types: workTypeNames(store.books) }));
    const counts = (): Attributions => {
      const { budgets, types } = known();
      return new Attributions(budgets, types, factsBy(store, (workspace, id) => this.#turns.thread(workspace, id)), {
        pathOf: (path) => store.books.alias(path)?.budget ?? null,
        repoOf: (workspace, project) => store.books.repoOfProject(workspace, project),
      });
    };
    const facts = (): BlockersFacts => ({ standing: standing(), now: now(), held: heldToBudgets(), place: (workspace, id) => this.#turns.thread(workspace, id), by: counts(), corrections: configuration.pools });
    const blockers = (): Blockers => {
      const current = facts();
      return (workspace, thread, agent, model, start) => blockersOf(current, { workspace, thread, provider: agent === null ? null : providerOf(agent), model, ...(start === undefined ? {} : { start }) });
    };
    const room = () => {
      const current = facts();
      return (workspace: string, thread: string, provider: "claude" | "codex" | "antigravity", model: string, isAutomation = false, messageId: string | null = null) =>
        roomOnOf(current, { workspace, thread, provider, model, isAutomation, messageId }, NEARLY);
    };
    this.#turns = new Turns({
      store: turnStore,
      known: store,
      meet: (...met) => void background.ask("meet", ...met).catch(failed),
      xolotl: this.#xolotl,
      server: (workspace) => this.#workspaces.server(workspace),
      isLimited: (workspace) => heldToBudgets().has(workspace),
      isCurrent: () => isCurrentStanding(background.stands, now()),
      through: () => background.stands.through,
      blockers,
      room,
      endMove: (number, endedAt) => background.ask("endMove", number, endedAt),
      endMovesOf: (workspace, thread, endedAt, upTo) => background.ask("endMovesOf", workspace, thread, endedAt, upTo),
      markNeedRun: (number, askRun, askBeganAt) => background.ask("markNeedRun", number, askRun, askBeganAt),
      recordNeedAnswer: (number, askRun, askBeganAt, answeredAt, answer) => background.ask("recordNeedAnswer", number, askRun, askBeganAt, answeredAt, answer),
      ...(askHoldAfter === undefined ? {} : { askHoldAfter }),
      matchStart: (workspace, thread, run, at) => this.#starts.matchRun(workspace, thread, run, at),
      takenFrom: (workspace, thread, message) => this.#starts.takenFrom(workspace, thread, message),
      startContext: (workspace, thread, run) => this.#starts.startContext(workspace, thread, run),
      hasUnbegunStart: (workspace, thread, parent) => this.#starts.hasUnbegunStart(workspace, thread, parent),
      startsHeard: (workspace, seen, isWhole, gone) => this.#starts.heard(workspace, seen, isWhole, gone),
      budgetOf: (workspace, id) => counts().of(workspace, id).budget.id,
      narrowedGates: () => {
        const { combined, claims, isLimited } = standing();
        const stand = new Stand(combined, claims);
        return isLimited ? [...combined.budgets.keys()].filter((id) => stand.isNarrowed(id)) : [];
      },
      workspacePicture: (workspace) => this.#workspaces.picture(workspace),
      onRunEnded: () => this.#starts.review(),
      onClaimsChanged: () => this.#events?.sync(),
      log,
      now,
    });
    this.#starts = new Starts({
      store: turnStore,
      known: store,
      server: (workspace) => this.#workspaces.server(workspace),
      standing,
      through: () => background.stands.through,
      corrections: configuration.pools,
      place: (workspace, id) => this.#turns.thread(workspace, id),
      labelOf: (workspace, there) => {
        const legacy = labelThere(workspace, there, labelFacts());
        const resolved = counts().ofStart(workspace, { owner: null, thread: there.thread ?? null, parent: there.parent ?? null, project: there.project ?? null, workType: null });
        return { ...legacy, owner: { value: resolved.budget.id === UNASSIGNED_BUDGET ? null : resolved.budget.id, from: resolved.by === "unassigned" ? null : "project" } };
      },
      placeOf: (workspace, start) => {
        const { budget, slice } = counts().ofStart(workspace, start);
        return { budget: budget.id, slice: slice?.id ?? null, "work-type": start.workType };
      },
      reach: (workspace, thread) => this.#turns.reach(workspace, thread),
      isHeld: (workspace) => heldToBudgets().has(workspace),
      isRunning: (workspace, thread, run) => this.#turns.isRunActive(workspace, thread, run),
      workspacePicture: (workspace) => this.#workspaces.picture(workspace),
      launch: (id) => launch?.(id) ?? this.#ready.launch(id),
      labelThread: (workspace, thread, parts) => background.ask("labelStart", workspace, thread, parts),
      recordWorkflow: (workspace, workflow, owner, at) => background.ask("recordWorkflow", workspace, workflow, owner, at),
      onChanged: (change) => {
        if (change === "freed") this.#turns.review(true);
        this.#events?.sync();
        this.#scheduleRefresh();
      },
      log,
      now,
    });
    const working = (): Working[] | null => {
      const pictures = new Map(store.workspaces().map(({ id }) => [id, this.#workspaces.picture(id)]));
      if ([...pictures.values()].includes("catching-up")) return null;
      const by = counts();
      const place = (workspace: string, id: string): Place | undefined => this.#turns.thread(workspace, id);
      const of = (workspace: string, thread: string, run: string | null): Working[] =>
        !pictures.has(workspace)
          ? []
          : [{ workspace, isSilent: pictures.get(workspace) !== "current", lineage: ancestorsFrom(workspace, thread, place), isRunning: run !== null, owner: placeOf(by, workspace, thread, run === null ? undefined : this.#starts.startContext(workspace, thread, run)?.start).budget }];
      const isLetThrough = (workspace: string, run: string): boolean => !["refused", "paused"].includes(turnStore.decided(workspace, run)?.decision ?? "");
      return [
        ...this.#turns.running().filter(({ workspace, run }) => isLetThrough(workspace, run)).flatMap(({ workspace, thread, run }) => of(workspace, thread, run)),
        ...turnStore.unendedRunSpans().filter(({ workspace }) => pictures.get(workspace) === "out-of-reach").flatMap(({ workspace, thread, run }) => of(workspace, thread, run)),
        ...turnStore.waits().filter(({ workspace, state }) => pictures.get(workspace) === "out-of-reach" && (state === "waiting" || state === "sent")).flatMap(({ workspace, thread }) => of(workspace, thread, null)),
        ...this.#turns.held().filter(({ goesOn }) => goesOn).flatMap(({ seen }) => of(seen.workspace, seen.id, null)),
      ];
    };
    const nats = configuration.nats;
    const sink =
      events ??
      (nats === undefined
        ? null
        : new NatsSink({
            url: nats.url,
            ...(nats.credentials === undefined ? {} : { credentials: () => readSecret(nats.credentials!, configuration.vault, originOf(["nats", "credentials"]).folder) }),
          }));
    this.#ready = new Ready({
      store: turnStore,
      items: () => background.stands.ready,
      standing,
      working,
      isCurrent: () => isCurrentStanding(background.stands, now()),
      isPresent: () => background.stands.isPresent,
      canLaunch: () => this.#events?.works ?? false,
      eventsStopped: () => this.#eventsStopped(),
      now,
    });
    this.#events =
      sink === null
        ? null
        : new GateEvents({
            store: turnStore,
            sink,
            standing,
            notices: () => [...(background.stands.isPresent ? resetEvents(store.heldResets(), standing().pools.values(), now()) : []), ...this.#ready.notices()],
            now,
            log,
            url: nats?.url ?? "nats://stand-in",
            onWorks: () => this.#reviewReady(),
            ...(eventRetryMs === undefined ? {} : { retryMs: eventRetryMs }),
          });
    background.changed = () => {
      this.#reviewReady();
      this.#starts.review();
      this.#turns.review();
      this.#events?.sync();
      this.#wakeResetWatch();
    };
    const writer: Writer = {
      saveProjects: (...given) => background.ask("saveProjects", ...given),
      saveThreads: (...given) => background.ask("saveThreads", ...given),
      saveSessions: (...given) => background.ask("saveSessions", ...given),
      takeLimits: (...given) => background.ask("takeLimits", ...given),
      join: (...given) => background.ask("join", ...given),
      workspaceOf: (...given) => background.ask("workspaceOf", ...given),
      renewSession: (...given) => background.ask("renewSession", ...given),
      saveScheduled: (...given) => background.ask("saveScheduled", ...given),
      setSilent: (...given) => background.ask("setSilent", ...given),
    };
    this.#workspaces = new Workspaces(
      store,
      writer,
      this.#xolotl,
      {
        heard: (...said) => {
          this.#turns.heard(...said);
          this.#reviewReady();
        },
        isLimited: () => background.stands.isLimited,
        rejoined: (id) => this.#turns.forgetWorkspace(id),
        isWorkflows: (workspace, message) => turnStore.startByMessage(workspace, message)?.workflow != null,
        providers: (id) => {
          this.#starts.providersChanged(id);
          this.#reviewSoon();
        },
        pictureChanged: (_id, state) => {
          if (state === "current" || state === "out-of-reach") {
            this.#starts.review();
            this.#turns.review(true);
            void this.#wakeChangeSetSubscribers();
          }
        },
      },
      log,
      now,
      undefined,
      {
        nowMonotonic: () => this.#xolotl.nowMonotonic(),
        ...(catchUpMs === undefined ? {} : { catchUpMs }),
      },
    );
    const app = api({
      workspaces: this.#workspaces,
      kiroshi: this.#kiroshi,
      turns: this.#turns,
      starts: this.#starts,
      failed,
      gates: () => gateList(standing(), now()),
      budgets: (workspace, thread) => background.ask("budgets", workspace, thread, this.#front()),
      threads: (filter, limit, after) => background.ask("threads", filter, limit, after, this.#front()),
      report: (from, to, after) => background.ask("report", from, to, after),
      label: (workspace, thread, request) => background.ask("label", workspace, thread, request),
      estimate: (workspace, budget, request) => background.ask("estimate", workspace, budget, request),
      estimateByPath: (workspace, owner, request) => background.ask("estimateByPath", workspace, owner, request),
      closeEpic: (workspace, budget, request) => background.ask("closeEpic", workspace, budget, request, this.#front()),
      finishByPath: (workspace, owner, request) => background.ask("finishByPath", workspace, owner, request, this.#front()),
      proposeChangeSet: async (workspace, request) => {
        const res = await background.ask("proposeChangeSet", workspace, request, this.#front());
        void this.#wakeChangeSetSubscribers();
        return res;
      },
      withdrawChangeSet: async (workspace, changeSetId, thread) => {
        const res = await background.ask("withdrawChangeSet", workspace, changeSetId, thread);
        if (res === null) void this.#wakeChangeSetSubscribers();
        return res;
      },
      actions: new Set(actions),
      act: async (action, payload, call, address) => {
        const raw = await background.ask("act", action, payload, call, address, this.#front());
        if ("result" in raw) {
          if (raw.workTypeRenames !== undefined) {
            for (const [before, after] of raw.workTypeRenames) this.#turnStore.renameWorkType(before, after);
          }
          if (action === "workspace.hold" || action === "workspace.remove" || action === "change.undo") await this.#syncWorkspaces();
          if (action === "need.ask") this.#turns.review();
          if (action === "change-set.apply" || action === "change-set.dismiss") void this.#wakeChangeSetSubscribers();
          return { result: raw.result } as PeopleAnswer;
        }
        return raw as PeopleAnswer;
      },
    });
    this.#server = createAdaptorServer({ fetch: app.fetch }) as Server;
  }

  static async start(loaded: Loaded<Configuration>, options: Options = {}): Promise<Service> {
    const { value, originOf } = loaded;
    if (value["ca-file"] !== undefined) trust(value["ca-file"], originOf(["ca-file"]).name);
    for (const path of [["xolotl", "key"], ["nats", "credentials"]]) await tryPart(loaded, path, options.log ?? consoleLog);
    if (value.kynes?.revocation === "skip") {
      (options.log ?? consoleLog).bad("Kynes", "kynes.revocation is set to skip: Broam makes no revocation check, so a revoked token closes an epic until it expires.");
    }
    const turnStore = opened(value["state-dir"], () => {
      for (const tables of [TURN_TABLES, TABLES]) check(value["state-dir"], tables);
      return new TurnStore(value["state-dir"]);
    });
    const { now = clock, isApart = true } = options;
    const at = now();
    const going: Going = {
      held: [
        ...unseen(turnStore.waits(), turnStore.questions()),
        ...waitingStartsOf(turnStore.startsInLine(at - WAITING_FOR), savedProviderOf(turnStore), () => true, at),
      ],
      claims: [
        ...turnStore.claims().map((claim) => ({ ...claim, isRunning: false })),
        ...startClaimsOf(turnStore.reservedStarts(0, at - BEGINS_WITHIN), 0, at, () => false, (workspace, thread, from) => turnStore.runSpansOfThread(workspace, thread, from)),
      ],
      runSpans: turnStore.runSpans(),
      releases: turnStore.releases(),
    };
    const background = await Background.start({ configuration: value, keyFolder: originOf(["xolotl", "key"]).folder }, now, isApart, going).catch((error: unknown) => {
      turnStore.close();
      return opened(value["state-dir"], () => {
        throw error;
      });
    });
    const service = new Service(loaded, turnStore, background, await background.ask("actions"), options);
    try {
      await service.#start();
    } catch (error) {
      await service.stop();
      throw error;
    }
    return service;
  }

  get url(): string {
    const { address, port } = this.#server.address() as AddressInfo;
    return `http://${address.includes(":") ? `[${address}]` : address}:${port}`;
  }

  get readyLine(): string {
    return `Ready on ${this.url.replace("http://", "")}. ${this.#background.stands.isLimited ? "Shares and limits are set, so work can have to wait." : "Nothing waits until someone sets a share or a limit."}`;
  }

  async #start(): Promise<void> {
    const listen = this.#configuration["listen-address"];
    const [, host, port] = /^(.*):(\d+)$/u.exec(listen)!;
    this.#server.listen(Number(port), host!.replace(/^\[|\]$/gu, ""));
    await once(this.#server, "listening").catch((error: unknown) => {
      throw new ConfigurationError([`listen-address: Broam cannot listen on ${listen} (${(error as NodeJS.ErrnoException).code}).`]);
    });
    this.#workspaces.start();
    const joined = this.#store.workspaces();
    const joinedIds = new Set(joined.map(({ id }) => id));
    const gone = new Set(
      [
        ...this.#turnStore.holds().map(({ hold }) => hold.workspace),
        ...this.#turnStore.claims().map(({ workspace }) => workspace),
        ...this.#turnStore.pendingSends().map(({ workspace }) => workspace),
        ...this.#turnStore.waits().map(({ workspace }) => workspace),
        ...this.#turnStore.questions().map(({ workspace }) => workspace),
        ...this.#turnStore.waitingStarts().map(({ workspace }) => workspace),
        ...this.#turnStore.reservedStarts().map(({ workspace }) => workspace),
      ].filter((id) => !joinedIds.has(id)),
    );
    for (const id of gone) {
      this.#starts.remove(id);
      this.#turns.remove(id);
    }
    this.#starts.syncPending();
    this.#starts.review();
    const staleBorrower = [...this.#store.borrowers().values()].some(({ usedBy }) => usedBy !== undefined && Object.keys(usedBy).some((id) => !joinedIds.has(id)));
    if (gone.size > 0 || staleBorrower) await this.#background.ask("refresh", this.#front());
    this.#log.plain("Workspaces", joined.length === 0 ? `none has joined. In each one, run:\n${SETUP} <Broam's address>` : joined.map(({ name }) => name).join(", "));
    if (this.#events === null) this.#log.plain("Events", "off, because nats is not set");
    else this.#events.start();
    if (this.#runs) this.#loops = Promise.all([this.#askKiroshi(), this.#askXolotl(), this.#repeat(EVERY, async () => void this.#workspaces.look()), this.#renew(), this.#watchResets()]);
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    if (this.#soon !== null) clearTimeout(this.#soon);
    this.#wakeResetWatch();
    this.#server.close();
    this.#server.closeAllConnections();
    await this.#starts.stop();
    await this.#turns.stop();
    await this.#workspaces.stop();
    await this.#loops;
    await this.#refreshing;
    await this.#events?.stop();
    await this.#background.stop();
    this.#store.close();
    this.#turnStore.close();
  }

  checkGates(): void {
    this.#reviewReady();
    this.#starts.review();
    this.#turns.review();
    this.#events?.sync();
    void this.#wakeChangeSetSubscribers();
  }

  async #wakeChangeSetSubscribers(): Promise<void> {
    if (this.#stop.signal.aborted) return;
    let due;
    try {
      due = await this.#background.ask("dueSubscribers");
    } catch {
      return;
    }
    await Promise.all(
      due.map(async ({ sub, cs }) => {
        const key = `${sub.changeSetId}\n${sub.workspace}\n${sub.thread}`;
        if (this.#wakingCs.has(key)) return;
        this.#wakingCs.add(key);
        try {
          const server = this.#workspaces.server(sub.workspace);
          const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(CS_PATIENCE_MS)]);
          let failed: string | null = null;
          let isGone = false;
          try {
            if (server?.isConnected !== true) {
              failed = "its T3 Code server does not answer";
            } else {
              const found = await server.read(sub.thread, signal);
              isGone = found === null || found.isGone || found.isDeleted === true;
              if (!isGone) {
                const text = changeSetWakeText(cs, sub);
                failed = (await server.goOn({ thread: sub.thread, ...idsOfChangeSetWake(sub), text, continues: null }, signal)).refused;
              }
            }
          } catch (error) {
            if (this.#stop.signal.aborted) return;
            failed = (error as Error).message;
          }
          const at = this.#now();
          if (isGone) {
            await this.#background.ask("settleSubscriber", sub.changeSetId, sub.workspace, sub.thread, { kind: "delete" });
          } else if (failed === null) {
            if (sub.pendingNotice === "withdrawn") {
              await this.#background.ask("settleSubscriber", sub.changeSetId, sub.workspace, sub.thread, { kind: "delete" });
            } else if (sub.pendingNotice === "revised") {
              await this.#background.ask("settleSubscriber", sub.changeSetId, sub.workspace, sub.thread, { kind: "clear-notice" });
            } else {
              await this.#background.ask("settleSubscriber", sub.changeSetId, sub.workspace, sub.thread, { kind: "notified", at });
            }
          } else {
            const nextAttempt = sub.wakeAttempt + 1;
            const backoff = Math.min(CS_MAX_BACKOFF, CS_FIRST_BACKOFF * 2 ** Math.min(sub.wakeAttempt, 10));
            await this.#background.ask("settleSubscriber", sub.changeSetId, sub.workspace, sub.thread, { kind: "retry", attempt: nextAttempt, nextTryAt: at + backoff });
          }
        } finally {
          this.#wakingCs.delete(key);
        }
      }),
    );
  }

  #reviewSoon(): void {
    if (this.#soon !== null || this.#stop.signal.aborted) return;
    this.#soon = setTimeout(() => {
      this.#soon = null;
      try {
        this.#starts.review();
        this.#turns.review();
      } catch (error) {
        this.#log.bad("Broam", String((error as Error).stack ?? error));
      }
    }, this.#togetherMs);
  }

  #reviewReady(): void {
    if (!this.#ready.review()) return;
    this.#starts.review();
    this.#turns.review(true);
    this.#events?.sync();
    this.#scheduleRefresh();
  }

  async look(): Promise<void> {
    const read = await this.#background.ask("read").then(() => null, (error: unknown) => ({ error }));
    await this.#workspaces.look();
    await this.#pass();
    if (read !== null) throw read.error;
  }

  async #pass(): Promise<Answer<"pass">> {
    const done = await this.#background.ask("pass", this.#front());
    this.#starts.settle();
    this.#events?.sync();
    this.#turns.forget(this.#store.keptWorkspaces());
    void this.#wakeChangeSetSubscribers();
    return done;
  }

  async #syncWorkspaces(): Promise<void> {
    for (const id of this.#workspaces.sync()) {
      this.#starts.remove(id);
      this.#turns.remove(id);
    }
    for (const { id, held } of this.#store.workspaces()) if (!held) this.#turns.unhold(id);
    this.#starts.syncPending();
    await this.#background.ask("refresh", this.#front());
  }

  #scheduleRefresh(): void {
    if (this.#stop.signal.aborted) return;
    if (this.#refreshing !== null) {
      this.#refreshAgain = true;
      return;
    }
    let own!: Promise<void>;
    own = (async (): Promise<void> => {
      try {
        do {
          this.#refreshAgain = false;
          if (this.#stop.signal.aborted) return;
          await this.#background.ask("refresh", this.#front());
        } while (this.#refreshAgain && !this.#stop.signal.aborted);
      } catch (error) {
        if (!this.#stop.signal.aborted) this.#log.bad("Broam", String((error as Error).stack ?? error));
      } finally {
        if (this.#refreshing === own) this.#refreshing = null;
      }
    })();
    this.#refreshing = own;
  }

  recordStart(workspace: string, thread: string, models: readonly Model[], messageIds: readonly string[] = []): void {
    this.#turns.recordStart(workspace, thread, models, messageIds);
  }

  #eventsStopped(): EventsStopped | null {
    const since = this.#events?.stoppedSince;
    return this.#events === null ? { since: null } : since == null ? null : { since };
  }

  #front(): Front {
    const joined = new Set(this.#store.workspaces().map(({ id }) => id));
    const turnsGoing = this.#turns.going();
    return {
      workspaces: this.#workspaces.all().map((one) => ({ ...one, instances: this.#turns.instancesOf(one.id), drivers: this.#workspaces.server(one.id)?.drivers ?? {}, catalog: this.#workspaces.server(one.id)?.instances ?? [] })),
      held: this.#turns.held(),
      running: this.#turns.running(),
      continued: this.#turns.continued(),
      questions: this.#turns.questions(),
      sentWaits: this.#turns.sentWaits(),
      narrowedHolders: [...this.#turns.narrowedHolders(), ...this.#starts.narrowedHolders()],
      waitsFor: this.#ready.waitsFor(),
      eventsStopped: this.#eventsStopped(),
      going: {
        held: [...turnsGoing.held, ...this.#starts.waitingHeld().filter(({ workspace }) => joined.has(workspace))],
        claims: [...turnsGoing.claims, ...this.#starts.claims().filter(({ workspace }) => joined.has(workspace))],
        runSpans: this.#turnStore.runSpans(),
        releases: this.#ready.releases(),
      },
    };
  }

  async #renew(): Promise<void> {
    const failed = onChange((text) => this.#log.bad("Holds", text));
    while (!this.#stop.signal.aborted) {
      this.#reviewReady();
      this.#starts.review();
      this.#events?.sync();
      void this.#wakeChangeSetSubscribers();
      await this.#turns.renew().then(() => failed(""), (error: unknown) => failed(error instanceof XolotlError || error instanceof SecretError ? `No conversation is on hold. ${error.message}` : String((error as Error).stack ?? error)));
      await this.#sleep(RENEWS);
    }
  }

  #wakeResetWatch(): void {
    const wake = this.#resetWake;
    this.#resetWake = null;
    wake?.();
  }

  async #watchResets(): Promise<void> {
    const MAX_SLEEP_MS = 2_000_000_000;
    while (!this.#stop.signal.aborted) {
      const resetAt = nextReset(this.#standing()) ?? Infinity;
      const planAt = nextPlanChange(this.#background.stands);
      const wakeAt = Math.min(resetAt, planAt);
      if (wakeAt === Infinity) {
        await new Promise<void>((resolve) => {
          if (this.#stop.signal.aborted) return resolve();
          this.#resetWake = resolve;
        });
        continue;
      }
      const waitMs = Math.max(0, Math.min(MAX_SLEEP_MS, (wakeAt - this.#now()) * 1000 + 25));
      if (waitMs > 0) {
        const controller = new AbortController();
        this.#resetWake = () => controller.abort();
        await sleep(waitMs, undefined, { signal: AbortSignal.any([this.#stop.signal, controller.signal]), ref: false }).catch(() => undefined);
        this.#resetWake = null;
      }
      if (this.#stop.signal.aborted) return;
      if (this.#now() >= resetAt) this.checkGates();
      if (this.#now() >= planAt) {
        this.#scheduleRefresh();
        await this.#refreshing;
        if (nextPlanChange(this.#background.stands) <= this.#now()) await this.#sleep(AGAIN);
      }
    }
  }

  async #repeat(milliseconds: number, work: () => Promise<void>): Promise<void> {
    const failed = onChange((text) => this.#log.bad("Broam", text));
    while (!this.#stop.signal.aborted) {
      await work().catch((error: unknown) => failed(String((error as Error).stack ?? error)));
      await this.#sleep(milliseconds);
    }
  }

  #sleep(milliseconds: number): Promise<void> {
    return sleep(milliseconds, undefined, { signal: this.#stop.signal }).catch(() => undefined);
  }

  async #askXolotl(): Promise<void> {
    const good = onChange((text) => this.#log.good("Xolotl", text));
    let found = "";
    const bad = onChange((text) => this.#log.bad("Xolotl", text));
    const leftOut = onChange((text) => this.#log.bad("Limits", text));
    const inVain = onChange((text) => this.#log.bad("Limits", text));
    const failed = onChange((text) => this.#log.bad("Broam", text));
    let passedAt = -Infinity;
    let key: string | null = null;
    while (!this.#stop.signal.aborted) {
      let wait = EVERY;
      try {
        const accounts = await this.#background.ask("read");
        key ??= (await this.#xolotl.self()) ?? "that it was given";
        await this.#xolotl.offset();
        const clockNote = this.#xolotl.supportsClock === false ? " (older than 0.9.5; upgrade to 0.9.5 so holds do not compare clocks)" : "";
        good(`${this.#xolotl.url}, with the key ${key}${clockNote}`);
        const limits = accounts.flatMap(({ readings }) => readings.map((one) => `${one.account} ${poolId(one)}`)).join();
        if (limits !== found) this.#log.good("Limits", limitsOf(accounts));
        found = limits;
        bad("");
        passedAt = -Infinity;
      } catch (error) {
        wait = AGAIN;
        key = null;
        good("");
        const isExpected = error instanceof XolotlError || error instanceof SecretError;
        bad(isExpected ? `${error.message}\nTrying again every ${AGAIN / 1000} seconds.` : String((error as Error).stack ?? error));
      }
      if (performance.now() - passedAt >= EVERY) {
        passedAt = performance.now();
        const { accountsLeftOut } = await this.#pass().then((done) => (failed(""), done), (error: unknown) => (failed(String((error as Error).stack ?? error)), { accountsLeftOut: [] }));
        inVain(partsInVain([...this.#background.stands.pools.values()].map(({ limit }) => limit), this.#configuration.pools).map((id) => `${id} has a part in pools of the configuration and is inside no other limit, so that changes nothing.`).join("\n"));
        leftOut(accountsLeftOut.map(({ provider, accounts }) => `${accounts} more ${providerName(provider)} ${accounts === 1 ? "account was" : "accounts were"} used this week than the one that Broam measures. What went through ${accounts === 1 ? "it" : "them"} counts in no figure.`).join("\n"));
      }
      await this.#sleep(wait);
    }
  }

  async #askKiroshi(): Promise<void> {
    const bad = onChange((text) => this.#log.bad("Kiroshi", text));
    while (!this.#stop.signal.aborted) {
      try {
        await this.#kiroshi.readKey();
        this.#log.good("Kiroshi", this.#kiroshi.url);
        return;
      } catch (error) {
        bad(`${(error as Error).message}\nNobody can change a budget until it does.\nTrying again every ${AGAIN / 1000} seconds.`);
      }
      await this.#sleep(AGAIN);
    }
  }
}

function limitsOf(accounts: readonly AccountNow[]): string {
  const lines = accounts.map(({ provider, readings }) => {
    const name = providerName(provider);
    const read = readings.map((limit) => {
      const family = familyNameOf(limit);
      return `${family === null ? "" : `${family} `}${kindOf(limit) === "weekly" ? "week" : windowNameOf(limit)} ${Math.round(limit.used)}%`;
    });
    return `${name}: ${read.length === 0 ? "not read yet" : read.join(", ")}`;
  });
  return lines.length === 0 ? "Xolotl has no Claude or Codex account" : lines.join("\n");
}

const OF_ANOTHER: Record<OtherVersionError["kind"], (folder: string, message: string) => string> = {
  preview: (folder) => `${folder} is from a preview of Broam, and no released version takes it over. Broam left its files as they are.
Move both of them away, broam.db and turns.db, with any file beside them that begins with the same name, or name another folder.
What the preview measured and what people set stay behind in them, such as budgets, shares, limits and labels. So people have to set those again, and every workspace has to run the setup command once more. Broam measures the present week again by itself, as far back as Xolotl has it.`,
  newer: (_, message) => `${message} Broam left it as it is.
Start that version again, or a later one. Broam cannot turn a file back into one of an earlier version.`,
  unknown: (_, message) => `${message} Broam left it as it is.
Move that file away, or name another folder.`,
};

function opened<Opened>(folder: string, open: () => Opened): Opened {
  try {
    return open();
  } catch (error) {
    if (error instanceof OtherVersionError) throw new ConfigurationError([`state-dir: ${OF_ANOTHER[error.kind](folder, error.message)}`]);
    const { message, code } = error as NodeJS.ErrnoException;
    throw new ConfigurationError([/locked/u.test(message) ? `state-dir: another Broam uses ${folder}.` : `state-dir: Broam cannot use ${folder} (${code}: ${message}).`]);
  }
}

async function tryPart({ value, originOf }: Loaded<Configuration>, path: readonly string[], log: Log): Promise<void> {
  const secret = path.reduce<unknown>((at, name) => (at as Record<string, unknown> | undefined)?.[name], value) as Secret | undefined;
  if (secret === undefined) return;
  const { name, folder } = originOf(path);
  try {
    await readSecret(secret, value.vault, folder);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    const hint = path[0] === "xolotl" ? "\nXolotl keeps this key in OpenBao, at <mount>/<prefix>/keys/<policy>/<name>, field api_key." : "";
    if (error.kind === "missing") throw new ConfigurationError([`${name}, ${path.join(".")}:\n${error.message}${hint}`]);
    log.bad(path[0] === "xolotl" ? "Xolotl" : "Events", error.message);
  }
}

export { VERSION };
