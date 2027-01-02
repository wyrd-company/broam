import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdaptorServer } from "@hono/node-server";

import { Ready, type EventsStopped, type Working } from "./allowances/ready.ts";
import { budgetList, epicView } from "./api/budgets.ts";
import { Kiroshi } from "./api/kiroshi.ts";
import type { Front } from "./api/people.ts";
import { api } from "./api/server.ts";
import { time } from "./api/words.ts";
import { Background, type Answer } from "./background/background.ts";
import type { Stands } from "./background/tasks.ts";
import { budgetFor, inOrder } from "./budgets/division.ts";
import { estimatesBy } from "./budgets/estimates.ts";
import type { Loaded } from "./configuration/configuration.ts";
import { trust } from "./configuration/authorities.ts";
import { ConfigurationError } from "./configuration/configuration.ts";
import { readSecret, SecretError } from "./configuration/secrets.ts";
import type { Configuration } from "./configuration/service.ts";
import { blockersOf, isCurrentStanding, otherProviderOf, roomOnOf, withStart, type BlockersFacts } from "./decisions/blockers.ts";
import { drawnOn, gateMoved, gateOf } from "./decisions/decisions.ts";
import { asTimePasses, nextPlanChange, nextReset, type Going } from "./decisions/standing.ts";
import { GateEvents } from "./events/gates.ts";
import { resetEvents } from "./events/resets.ts";
import type { Secret } from "./interface/configuration.generated.ts";
import type { PeopleAnswer } from "./interface/v0-2/http-api.generated.ts";
import { consoleLog, onChange, type Log } from "./log.ts";
import { ancestorsFrom, labelNow, labelThere, purposeBy, type Facts } from "./labels/labels.ts";
import { familyNameOf, fullNameOf, kindOf, partsInVain, providerName, windowNameOf } from "./pools/limits.ts";
import { poolId, type Seconds } from "./pools/types.ts";
import { NEARLY } from "./budgets/payments.ts";
import { NatsSink, type EventSink } from "./sources/nats.ts";
import { providerOf } from "./sources/sessions.ts";
import { Xolotl, XolotlError, type AccountNow } from "./sources/xolotl.ts";
import { BEGINS_WITHIN, savedProviderOf, startClaimsOf, Starts, WAITING_FOR, waitingStartsOf } from "./starts/starts.ts";
import type { LaunchLookup } from "./starts/types.ts";
import { check, OtherVersionError } from "./store/database.ts";
import { Store, TABLES, type StoredMove } from "./store/store.ts";
import { TABLES as TURN_TABLES, TurnStore } from "./store/turn-store.ts";
import type { AutoMovePlan } from "./turns/going-on.ts";
import { Turns, unseen, type Blockers } from "./turns/turns.ts";
import type { Model } from "./turns/types.ts";
import { VERSION } from "./version.ts";
import { Workspaces, type Writer } from "./workspaces/workspaces.ts";

/** How often Broam asks for what is new, and how soon again after a failure. */
const EVERY = 60_000;
const AGAIN = 5000;
/** How often Broam sends Xolotl the conversations on hold, which Xolotl keeps for 15 seconds. */
const RENEWS = 5000;
/** How long, in milliseconds, a report of what a T3 Code server's provider instances are waits for others at most, so that one review does for them all. */
const TOGETHER = 100;
const SETUP = "npx @wyrd-company/broam-hook setup";

export interface Options {
  readonly log?: Log;
  readonly now?: () => Seconds;
  /** Whether it asks for what is new by itself. A test asks with `look` in its own time. */
  readonly runs?: boolean;
  /** Whether what takes long has a thread of its own. */
  readonly isApart?: boolean;
  /** Override of the 15-second delay before placing a waiting hold on a Claude Code / Codex question turn (for tests). */
  readonly askHoldAfter?: number;
  /** Seam for open ready-work launches; omitted until ready work supplies it. */
  readonly launch?: LaunchLookup;
  /** Optional NATS JetStream event sink override for stand-in tests. */
  readonly events?: EventSink;
  /** Retry interval in milliseconds when NATS is unreachable. */
  readonly eventRetryMs?: number;
  /** Override of the 60-second monotonic catch-up window before a workspace becomes out of reach (for tests). */
  readonly catchUpMs?: number;
  /** Override of the 100 milliseconds for which reports of provider instances wait for each other (for tests). */
  readonly togetherMs?: number;
}

const clock = (): Seconds => Math.floor(Date.now() / 1000);

/** Works something out when it is first needed, and again only once `state` gives something else than before. */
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
  #loops: Promise<unknown> = Promise.resolve();
  #refreshing: Promise<void> | null = null;
  #refreshAgain = false;
  #resetWake: (() => void) | null = null;
  #soon: ReturnType<typeof setTimeout> | null = null;

  private constructor({ value: configuration, originOf }: Loaded<Configuration>, turnStore: TurnStore, background: Background, actions: readonly string[], { log = consoleLog, now = clock, runs = true, askHoldAfter, launch, events, eventRetryMs, catchUpMs, togetherMs = TOGETHER }: Options) {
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

    /**
     * Where everything stands at this moment, which a reset can have changed since it was worked out, and what has been
     * set aside by now. That is worked out when it is first needed, and again only once one of its tables was written to,
     * so that hundreds of decisions in a row can share it, and one always sees what the one before it set aside. It is for
     * one step: what T3 Code shows can change whenever something is waited for.
     */
    const standing = (): Stands => {
      const [stands, turns, starts, ready] = [asTimePasses(background.stands, now()), this.#turns, this.#starts, this.#ready];
      // The other runs of a claim's thread come from `run_span`. Only the background counts with those, and it is given them anew.
      const claims = keptUntil(() => turnStore.writesTo("claim", "start"), () => [...turns.claims(), ...starts.claims()]);
      const releases = keptUntil(() => turnStore.writesTo("release"), () => ready.open(stands));
      const narrowedHolders = keptUntil(() => turnStore.writesTo("turn", "start", "run_span", "pending_send"), () => [...turns.narrowedHolders(), ...starts.narrowedHolders()]);
      return {
        ...stands,
        get claims() { return claims(); },
        get releases() { return releases(); },
        get narrowedHolders() { return narrowedHolders(); },
      };
    };
    this.#standing = standing;
    const held = keptUntil(() => store.othersWrote, () => new Set(store.workspaces().flatMap((one) => (one.held ? [one.id] : []))));
    /** The workspaces that budgets hold, once there is a limit. */
    const heldToBudgets = (): ReadonlySet<string> => (background.stands.isLimited ? held() : new Set());
    /** What says whom a thread is for. */
    const labelFacts = (): Facts => ({
      covers: background.stands.covers,
      place: (workspace, id) => this.#turns.thread(workspace, id),
      said: (workspace, id, part) => store.saidOf(workspace, id, part),
    });
    const facts = (): BlockersFacts => ({ standing: standing(), ...labelFacts(), now: now(), held: heldToBudgets(), corrections: configuration.pools });
    const blockers = (): Blockers => {
      const current = facts();
      return (workspace, thread, agent, model, start) => blockersOf(current, { workspace, thread, provider: agent === null ? null : providerOf(agent), model, ...(start === undefined ? {} : { start }) });
    };
    const room = () => {
      const current = facts();
      return (workspace: string, thread: string, provider: "claude" | "codex" | "antigravity", model: string, isAutomation = false, messageId: string | null = null) =>
        roomOnOf(current, { workspace, thread, provider, model, isAutomation, messageId }, NEARLY);
    };
    const autoTarget = () => {
      const current = facts();
      return (workspace: string, thread: string, currentProvider: "claude" | "codex" | "antigravity" | null, candidates: readonly { readonly provider: "claude" | "codex" | "antigravity"; readonly instance: string; readonly model: string }[], isAutomation = false) =>
        otherProviderOf(current, { workspace, thread, provider: currentProvider, isAutomation }, candidates, NEARLY);
    };
    const recordAutoMove = ({ workspace, thread, heldRun, fromPoolId, toPool, toInstance, toModel, reasons, budget, at, endedMove }: AutoMovePlan): Promise<StoredMove | null> => {
      const stands = standing();
      const fromPool = fromPoolId === null ? undefined : stands.pools.get(fromPoolId);
      const first = reasons[0];
      const where = fromPool === undefined ? (first?.pool ?? "") : fullNameOf(fromPool.limit);
      const text = first === undefined
        ? `Moved to ${fullNameOf(toPool.limit)}`
        : first.kind === "budget" && budget !== null
          ? gateMoved(stands.division, budget, "closed", where)
          : first.kind === "type-cap"
            ? `${first.text.split(" has ")[0]} closed on ${where}`
            : first.text;
      return background.ask("recordMove", {
        workspace,
        thread,
        kind: "auto",
        changeId: null,
        heldRun,
        from: {
          provider: fromPool?.limit.provider ?? (first?.pool.split("/")[0] as "claude" | "codex" | "antigravity" | undefined) ?? toPool.limit.provider,
          account: fromPool?.limit.account ?? "",
          window: fromPool?.limit.window ?? "",
          periodStart: fromPool?.beganAt ?? null,
          until: fromPool?.resetsAt ?? null,
        },
        to: { provider: toPool.limit.provider, account: toPool.limit.account, window: toPool.limit.window, instance: toInstance, model: toModel },
        at,
        text,
        by: null,
      }, endedMove);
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
      autoTarget,
      recordAutoMove,
      markMoveRan: (number, ranAt) => background.ask("markMoveRan", number, ranAt),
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
      drawnPools: (provider, model) => drawnOn(asTimePasses(background.stands, now()), provider, model, configuration.pools).filter(({ kind, resetsAt }) => kind === "weekly" && resetsAt !== null).map(({ id }) => id),
      budgetOf: (workspace, id) => {
        return budgetFor(background.stands.division, purposeBy(labelNow(workspace, id, labelFacts())));
      },
      narrowedGates: () => {
        const current = asTimePasses(background.stands, now());
        const out: { readonly budget: string; readonly pool: string }[] = [];
        for (const pool of current.pools.values()) {
          if (pool.kind !== "weekly" || pool.resetsAt === null) continue;
          for (const budget of pool.narrowed) out.push({ budget, pool: pool.id });
        }
        return out;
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
      labelOf: (workspace, there) => labelThere(workspace, there, labelFacts()),
      isHeld: (workspace) => heldToBudgets().has(workspace),
      isRunning: (workspace, thread, run) => this.#turns.isRunActive(workspace, thread, run),
      workspacePicture: (workspace) => this.#workspaces.picture(workspace),
      launch: (id) => launch?.(id) ?? this.#ready.launch(id),
      labelThread: (workspace, thread, parts) => background.ask("label", workspace, thread, parts),
      recordWorkflow: (workspace, workflow, owner, at) => background.ask("recordWorkflow", workspace, workflow, owner, at),
      onChanged: (change) => {
        if (change === "freed") this.#turns.review(true);
        this.#events?.sync();
        this.#scheduleRefresh();
      },
      log,
      now,
    });
    /** The threads that run or are held, each with what it is for. Of a workspace that is out of reach that is what was seen last, because nothing says that it has ended. */
    const working = (): Working[] | null => {
      const pictures = new Map(store.workspaces().map(({ id }) => [id, this.#workspaces.picture(id)]));
      if ([...pictures.values()].includes("catching-up")) return null;
      const { covers, place, said } = facts();
      const of = (workspace: string, thread: string, run: string | null): Working[] =>
        !pictures.has(workspace) ? [] : [{ workspace, isSilent: pictures.get(workspace) !== "current", lineage: ancestorsFrom(workspace, thread, place), isRunning: run !== null, owner: labelNow(workspace, thread, withStart({ covers, place, said }, workspace, thread, run === null ? undefined : this.#starts.startContext(workspace, thread, run))).owner.value }];
      const isLetThrough = (workspace: string, run: string): boolean => !["refused", "paused"].includes(turnStore.decided(workspace, run)?.decision ?? "");
      return [
        ...this.#turns.running().filter(({ workspace, run }) => isLetThrough(workspace, run)).flatMap(({ workspace, thread, run }) => of(workspace, thread, run)),
        // A server that has not answered since a start has shown nothing. What was seen before that is kept.
        ...turnStore.unendedRunSpans().filter(({ workspace }) => pictures.get(workspace) === "out-of-reach").flatMap(({ workspace, thread, run }) => of(workspace, thread, run)),
        ...turnStore.waits().filter(({ workspace, state }) => pictures.get(workspace) === "out-of-reach" && (state === "waiting" || state === "sent")).flatMap(({ workspace, thread }) => of(workspace, thread, null)),
        ...this.#turns.held().filter(({ goesOn }) => goesOn).flatMap(({ seen }) => of(seen.workspace, seen.id, null)),
      ];
    };
    const nats = configuration.nats;
    const sink = events ?? (nats === undefined ? null : new NatsSink({
      url: nats.url,
      ...(nats.credentials === undefined ? {} : { credentials: () => readSecret(nats.credentials!, configuration.vault, originOf(["nats", "credentials"]).folder) }),
    }));
    this.#ready = new Ready({ store: turnStore, items: () => background.stands.ready, standing, working, isCurrent: () => isCurrentStanding(background.stands, now()), isPresent: () => background.stands.isPresent, canLaunch: () => this.#events?.works ?? false, eventsStopped: () => this.#eventsStopped(), now });
    this.#events = sink === null ? null : new GateEvents({
      store: turnStore,
      sink,
      standing,
      notices: () => [...(background.stands.isPresent ? resetEvents(store.heldResets(), standing().pools.values(), now()) : []), ...this.#ready.notices()],
      now,
      log,
      url: nats?.url ?? "nats://stand-in",
      // What nobody could hear of begins as soon as somebody can.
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
    this.#workspaces = new Workspaces(store, writer, this.#xolotl, {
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
        }
      },
    }, log, now, undefined, {
      nowMonotonic: () => this.#xolotl.nowMonotonic(),
      ...(catchUpMs === undefined ? {} : { catchUpMs }),
    });
    const app = api({
      workspaces: this.#workspaces,
      kiroshi: this.#kiroshi,
      turns: this.#turns,
      starts: this.#starts,
      failed,
      gates: () => {
        const stands = standing();
        const weekly = [...stands.pools.values()].filter(({ kind }) => kind === "weekly");
        return { at: time(now()), gates: inOrder(stands.division).flatMap((budget) => weekly.map(({ id }) => gateOf(stands, budget, id))) };
      },
      budgets: (workspace, thread) => {
        const { standing: stands, covers, place, said } = facts();
        if (thread === null) return budgetList(stands, now(), null);
        return place(workspace, thread) === undefined ? null : budgetList(stands, now(), { thread, label: labelNow(workspace, thread, { covers, place, said }) });
      },
      epic: (epic) => epicView(standing(), epic, {
        estimate: estimatesBy(store.estimates()).find(({ of }) => of === epic) ?? null,
        finish: store.finished().find((one) => one.epic === epic) ?? null,
        isKeptOpen: store.endOf(epic) === "kept-open",
        isKnown: () => store.isKnownOwner(epic),
      }),
      label: (...given) => background.ask("label", ...given),
      estimate: (...given) => background.ask("estimate", ...given),
      finish: (...given) => background.ask("finish", ...given, this.#front()),
      actions: new Set(actions),
      act: async (action, payload, call, address) => {
        const answer = (await background.ask("act", action, payload, call, address, this.#front())) as PeopleAnswer;
        if ("result" in answer && (action === "workspace.hold" || action === "workspace.remove" || action === "change.undo")) await this.#syncWorkspaces();
        if ((action === "thread.move" || action === "need.ask") && "result" in answer) this.#turns.review();
        return answer;
      },
    });
    this.#server = createAdaptorServer({ fetch: app.fetch }) as Server;
  }

  /** Starts Broam. Fails with a `ConfigurationError` when a person has to correct something before it can. */
  static async start(loaded: Loaded<Configuration>, options: Options = {}): Promise<Service> {
    const { value, originOf } = loaded;
    if (value["ca-file"] !== undefined) trust(value["ca-file"], originOf(["ca-file"]).name);
    for (const path of [["xolotl", "key"], ["nats", "credentials"]]) await tryPart(loaded, path, options.log ?? consoleLog);
    // Whoever has this file has the folder.
    const turnStore = opened(value["state-dir"], () => {
      // Both, before either is made or converted, so that nothing is done to one when the other is refused.
      for (const tables of [TURN_TABLES, TABLES]) check(value["state-dir"], tables);
      return new TurnStore(value["state-dir"]);
    });
    const { now = clock, isApart = true } = options;
    // What waited and ran before a stop counts from the first pass on, which also takes up the time of the stop.
    const at = now();
    const going: Going = {
      held: [
        ...unseen(turnStore.waits(), turnStore.questions()),
        ...waitingStartsOf(turnStore.activeWaitingStarts(at - WAITING_FOR), savedProviderOf(turnStore), () => true, at),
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

  /** What whoever starts Broam reads once it listens. */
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
    // A crash right after removing a workspace can have left holds, claims, waits, questions, starts, or borrower grace periods behind.
    const gone = new Set([
      ...this.#turnStore.holds().map(({ hold }) => hold.workspace),
      ...this.#turnStore.claims().map(({ workspace }) => workspace),
      ...this.#turnStore.pendingSends().map(({ workspace }) => workspace),
      ...this.#turnStore.waits().map(({ workspace }) => workspace),
      ...this.#turnStore.questions().map(({ workspace }) => workspace),
      ...this.#turnStore.waitingStarts().map(({ workspace }) => workspace),
      ...this.#turnStore.reservedStarts().map(({ workspace }) => workspace),
    ].filter((id) => !joinedIds.has(id)));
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

  /** Re-evaluates starts, held threads, and gate events against the current clock (for example after a week passes its reset without a pass). */
  checkGates(): void {
    this.#reviewReady();
    this.#starts.review();
    this.#turns.review();
    this.#events?.sync();
  }

  /** Looks at every waiting start and held thread once for all reports that come close together. One that comes later has another look, so none is lost. */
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

  /** Gives ready work what would be left over, and has what waits for that go on. */
  #reviewReady(): void {
    if (!this.#ready.review()) return;
    this.#starts.review();
    this.#turns.review(true);
    this.#events?.sync();
    this.#scheduleRefresh();
  }

  /** Asks every system for what is new and works out where the pools stand, once. */
  async look(): Promise<void> {
    const read = await this.#background.ask("read").then(() => null, (error: unknown) => ({ error }));
    await this.#workspaces.look();
    await this.#pass();
    if (read !== null) throw read.error;
  }

  /** Works out where the pools stand, then what every budget has of them, and then what that blocks. */
  async #pass(): Promise<Answer<"pass">> {
    const done = await this.#background.ask("pass", this.#front());
    this.#starts.settle();
    this.#events?.sync();
    this.#turns.forget(this.#store.keptWorkspaces());
    return done;
  }

  /** Brings what is followed, on hold, running and borrowing into line with what is set about workspaces. */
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

  /** Records the models and message IDs that an admitted start allows for a thread, so held automated runs move between listed providers. */
  recordStart(workspace: string, thread: string, models: readonly Model[], messageIds: readonly string[] = []): void {
    this.#turns.recordStart(workspace, thread, models, messageIds);
  }

  /** That no event goes out: there is nowhere to send one, or none could be sent for a while. */
  #eventsStopped(): EventsStopped | null {
    const since = this.#events?.stoppedSince;
    return this.#events === null ? { since: null } : since == null ? null : { since };
  }

  /** What is known here, for what is worked out in the background. */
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

  /** Keeps the holds alive. While Xolotl does not answer, it holds nobody, and `askXolotl` has said so. */
  async #renew(): Promise<void> {
    const failed = onChange((text) => this.#log.bad("Holds", text));
    while (!this.#stop.signal.aborted) {
      this.#reviewReady();
      this.#starts.review();
      this.#events?.sync();
      await this.#turns.renew().then(() => failed(""), (error: unknown) => failed(error instanceof XolotlError || error instanceof SecretError ? `No conversation is on hold. ${error.message}` : String((error as Error).stack ?? error)));
      await this.#sleep(RENEWS);
    }
  }

  #wakeResetWatch(): void {
    const wake = this.#resetWake;
    this.#resetWake = null;
    wake?.();
  }

  /** Rechecks gates at a weekly reset and refreshes the plan at an announced time and two hours after it. */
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
        // A failed refresh leaves the old deadline in place.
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
      // While Xolotl is silent, what is carried forward from the work so far still changes with the time.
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

/** What the accounts that Broam measures have. */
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

/** What to do about a state folder that this version cannot use. For one of a preview it names both files at once, because each is refused by itself. */
const OF_ANOTHER: Record<OtherVersionError["kind"], (folder: string, message: string) => string> = {
  preview: (folder) => `${folder} is from a preview of Broam, and no released version takes it over. Broam left its files as they are.
Move both of them away, broam.db and turns.db, with any file beside them that begins with the same name, or name another folder.
What the preview measured and what people set stay behind in them, such as budgets, shares, limits and labels. So people have to set those again, and every workspace has to run the setup command once more. Broam measures the present week again by itself, as far back as Xolotl has it.`,
  newer: (_, message) => `${message} Broam left it as it is.
Start that version again, or a later one. Broam cannot turn a file back into one of an earlier version.`,
  unknown: (_, message) => `${message} Broam left it as it is.
Move that file away, or name another folder.`,
};

/** Opens something in the state folder, and says what a person has to do when that is not possible. */
function opened<Opened>(folder: string, open: () => Opened): Opened {
  try {
    return open();
  } catch (error) {
    if (error instanceof OtherVersionError) throw new ConfigurationError([`state-dir: ${OF_ANOTHER[error.kind](folder, error.message)}`]);
    const { message, code } = error as NodeJS.ErrnoException;
    throw new ConfigurationError([/locked/u.test(message) ? `state-dir: another Broam uses ${folder}.` : `state-dir: Broam cannot use ${folder} (${code}: ${message}).`]);
  }
}

/** Reads a secret once, so that one that is not there stops Broam, and one that cannot be had yet does not. */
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
