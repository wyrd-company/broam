import { setTimeout as sleep } from "node:timers/promises";

import type { Decision } from "../decisions/decisions.ts";
import type { CodingAgent, TurnAnswer, TurnRequest } from "../interface/http-api.generated.ts";
import { onChange, type Log } from "../log.ts";
import { WEEK, type Seconds } from "../pools/types.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { HoldStatus, Xolotl } from "../sources/xolotl.ts";
import type { KnownThread, Store, Thread } from "../store/store.ts";
import type { TurnStore } from "../store/turn-store.ts";
import { Asking, type InstanceSeen } from "./asking.ts";
import { Holds } from "./holds.ts";
import type { Decided, Milliseconds, Run, ThreadRead, ThreadSeen } from "./types.ts";
import { CARRY_ON, pauseNote, reasonOf, refusalOf, RESUME } from "./words.ts";

/** How long a hook waits at most, whatever it says. */
const HOOK_WAITS = 2000;
/** How long T3 Code can take for anything that no hook waits for. */
const PATIENCE = 30_000;
/** How long after a hook asked without a run T3 Code can show the run that it was for. */
const JOINS_WITHIN = 30_000;
/** How long T3 Code can take to show the run and the conversation that Codex asks for. */
const APPEARS_WITHIN = 300;
const AGAIN = 100;
/** How many idle threads are looked at at once. */
const READERS = 3;
/** How long an idle conversation is left alone after the gateway found it busy. */
const BUSY_FOR = 60_000;
/** How far the clocks of the machines can be apart. */
const SLACK = 2000;
/** How far the time that Claude Code counts from now can be from the one that it was told, in seconds. */
const CLAUDE_COUNTS = 5;
/** How long ago a thread can have run whose conversation is put on hold while it is idle: in this period or in the one before. */
const IN_USE = 2 * WEEK;
/** How long what was decided is kept. */
const KEPT = 5 * WEEK;

const BEGIN: TurnAnswer = { action: "begin" };
const BEGAN_UNSEEN = "it had begun before Broam saw it";
const WHY: Record<Exclude<HoldStatus, "held">, string> = {
  busy: "another turn of its conversation had begun",
  late: "Xolotl did not take up its hold in time",
};

export interface Parts {
  readonly store: TurnStore;
  /** What was written about threads and workspaces. It can be a little behind what a hook or a server showed. */
  readonly known: Pick<Store, "thread" | "threadOf" | "workspaces">;
  /** Keeps whose a conversation is, and the thread itself when only its hook has shown it. */
  readonly meet: (workspace: string, id: string, session: string, thread: Thread | null) => void;
  readonly xolotl: Pick<Xolotl, "hold">;
  /** The T3 Code server of a workspace. */
  readonly server: (workspace: string) => Pick<T3Code, "read" | "goOn" | "agentOf" | "instances"> | undefined;
  /** Whether anything can block a turn in a workspace. */
  readonly isLimited: (workspace: string) => boolean;
  /** Whether what is known is current. When it is far behind, Broam holds nobody and goes on with nothing, as if it had stopped. */
  readonly isCurrent: () => boolean;
  /** Reads what is known now, and says what blocks a turn of a thread. Nothing blocks a coding agent that Broam does not know. */
  readonly blockers: () => Blockers;
  readonly log: Log;
  readonly now: () => Seconds;
}
export type Blockers = (workspace: string, thread: string, agent: CodingAgent | null, model: string | null) => Decision;

/** A thread that is held, with the run that it is held after. */
export interface HeldThread {
  readonly seen: ThreadSeen;
  readonly after: Decided;
}

/** A decision about a turn whose run T3 Code has not shown yet. */
type Unjoined = Omit<Decided, "run"> & { readonly session: string; readonly askedAt: Milliseconds };

/** Works something out when it is first needed, and only once. */
function once<Value>(work: () => Value): () => Value {
  let found: { readonly value: Value } | undefined;
  return () => (found ??= { value: work() }).value;
}

const keyOf = (workspace: string, thread: string): string => `${workspace}\n${thread}`;
/** The IDs of what goes on after a run. They follow from the run alone, so that sending it again after a lost answer or a restart begins nothing twice. */
const idsAfter = (run: string, kind: "resume" | "message"): { readonly command: string; readonly message: string } => ({ command: `broam:${kind}:${run}`, message: `broam:${kind}:${run}:message` });

/** Decides about each run once, keeps the conversations of blocked threads on hold, and goes on with held threads when nothing blocks them. */
export class Turns {
  readonly #parts: Parts;
  readonly #holds: Holds;
  readonly #instances: Asking;
  readonly #seen = new Map<string, ThreadSeen>();
  /** The threads that a hook has shown before their server did. */
  readonly #met = new Map<string, Thread>();
  /** The questions that are being decided, by the conversation. */
  readonly #asking = new Map<string, { readonly until: Milliseconds; readonly answer: Promise<TurnAnswer> }>();
  readonly #unjoined = new Map<string, Unjoined>();
  /** Idle threads whose conversation is to be put on hold, and how many of them are being looked at. */
  readonly #toPlace = new Map<string, ThreadSeen>();
  readonly #placing = new Set<string>();
  /** The run after which there was nothing to put on hold in an idle thread, and until when that is taken to be so. */
  readonly #left = new Map<string, { readonly run: string; readonly until: Milliseconds }>();
  /** The held runs that were tried in this round. */
  readonly #tried = new Set<string>();
  #isReleasing = false;
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<unknown>>();
  /** What was said to be wrong, so that it is said once. */
  readonly #said = new Set<string>();
  readonly #behind: (text: string) => void;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#behind = onChange((text) => parts.log.bad("Turns", text));
    this.#instances = new Asking({ store: parts.store, server: parts.server, read: async (workspace, id) => (await parts.server(workspace)?.read(id, this.#patience())) ?? null });
    this.#holds = new Holds(parts.store, parts.xolotl, (refusals) => {
      for (const { session } of refusals) {
        const held = parts.store.heldFor(session);
        const seen = held === null ? undefined : this.#seen.get(keyOf(held.workspace, held.thread));
        if (seen !== undefined) this.#take([seen]);
      }
    });
  }

  #wrong(text: string): void {
    if (this.#stop.signal.aborted || this.#said.has(text)) return;
    this.#said.add(text);
    this.#parts.log.bad("Turns", text);
  }

  /** Stops, and waits for what is under way. */
  async stop(): Promise<void> {
    this.#stop.abort();
    this.#holds.stop();
    await Promise.allSettled(this.#work);
  }

  /** Does something that nobody waits for, and says when it fails. */
  #run(work: Promise<unknown>, failed: string): void {
    const own = work.catch((error: unknown) => this.#wrong(`${failed}: ${(error as Error).message}`)).finally(() => this.#work.delete(own));
    this.#work.add(own);
  }

  /** A thread as it was shown last, or as it was written. */
  thread(workspace: string, id: string): KnownThread | undefined {
    const shown = this.#seen.get(keyOf(workspace, id)) ?? this.#met.get(keyOf(workspace, id));
    return shown === undefined ? this.#parts.known.thread(workspace, id) : { workspace, id, project: shown.project, title: shown.title, parent: shown.parent, group: shown.group?.id ?? null };
  }

  // A hook asks.

  /** Whether a turn may begin. It answers before the hook stops waiting, and lets the turn begin when it is not decided by then. */
  async begin(workspace: string, question: TurnRequest): Promise<TurnAnswer> {
    if (question.trial === true) {
      this.#instances.forget(workspace);
      return BEGIN;
    }
    const { "coding-agent": agent, conversation, "root-conversation": root = conversation, thread } = question;
    const session = sessionDigest(agent, conversation);
    if (root !== conversation) {
      // A subagent's use is its thread's, and it is never refused.
      if (thread !== undefined) this.#parts.meet(workspace, thread, session, null);
      return BEGIN;
    }
    const shown = this.#seen.get(keyOf(workspace, thread ?? this.#parts.known.threadOf(workspace, session) ?? ""));
    this.#instances.asked(workspace, session, shown !== undefined && this.#agentOf(shown) === agent ? shown.model.instance : null, Date.parse(question["waits-until"]) - HOOK_WAITS);
    if (!this.#parts.isLimited(workspace) || !this.#parts.isCurrent()) return BEGIN;
    // A hook whose clock is ahead would otherwise have a hold taken up after it has let its turn go.
    const until = Math.min(Date.parse(question["waits-until"]), Date.now() + HOOK_WAITS);
    let asked = this.#asking.get(session);
    if (asked === undefined || asked.until < Date.now()) {
      asked = { until, answer: this.#decide(workspace, question, session, until) };
      this.#asking.set(session, asked);
      const own = asked;
      void own.answer.finally(() => this.#asking.get(session) === own && this.#asking.delete(session)).catch(() => undefined);
    }
    return Promise.race([asked.answer, sleep(Math.max(0, until - Date.now()), BEGIN, { ref: false })]);
  }

  async #decide(workspace: string, question: TurnRequest, session: string, until: Milliseconds): Promise<TurnAnswer> {
    const { store, blockers, now } = this.#parts;
    const { "coding-agent": agent } = question;
    const askedAt = Date.now();
    let found: ThreadRead | null;
    try {
      found = await this.#find(workspace, question, session, AbortSignal.timeout(Math.max(1, until - Date.now())));
    } catch (error) {
      const thread = question.thread ?? this.#parts.known.threadOf(workspace, session);
      if (thread === null) return BEGIN;
      const { reasons } = blockers()(workspace, thread, agent, question.model ?? this.#seen.get(keyOf(workspace, thread))?.model.model ?? null);
      this.#keep(workspace, thread, null, { session, askedAt }, { decision: "admitted", why: reasons.length === 0 ? null : `T3 Code did not say which run it was (${(error as Error).message})` });
      return BEGIN;
    }
    if (found === null) return BEGIN;
    const { thread, present: run, last } = found;
    this.#meet(found, session);
    const keep = (what: Partial<Decided> & Pick<Decided, "decision">): void => this.#keep(workspace, thread.id, run?.id ?? null, { session, askedAt }, what);
    /** Lets the run begin, also in the gateway. */
    const go = async (): Promise<TurnAnswer> => {
      await this.#holds.end(session);
      return BEGIN;
    };
    const admit = (why: string | null): Promise<TurnAnswer> => {
      keep({ decision: "admitted", why });
      return go();
    };
    const { reasons, reopens } = blockers()(workspace, thread.id, agent, question.model ?? (run ?? found.model).model);
    const reason = reasonOf(reasons);
    const reopensAt = reopens === null ? now() : Math.ceil(Date.parse(reopens.at) / 1000);
    const pause: TurnAnswer = { action: "begin", note: pauseNote(reason, reopensAt) };

    const before = run === null ? this.#joining(workspace, thread.id, session) : (store.decided(workspace, run.id) ?? this.#join(workspace, thread.id, run.id, session));
    if (before?.decision === "admitted") return go();
    if (before?.decision === "paused" && reasons.length > 0) return pause;
    // A refusal that arrives ends its run, so the first one was lost or came too late. A hold stands, and needs no second one.
    if (before?.decision === "refused") return agent === "antigravity" ? admit("its refusal did not arrive") : BEGIN;

    if (reasons.length === 0) return admit(null);
    // It began before Broam was asked, or it is what Broam itself sent to go on with the thread.
    if (run?.hasWorked) return admit(BEGAN_UNSEEN);
    if (run !== null && last !== null && this.#isOwn(run.message, last.id) && store.decided(workspace, last.id)?.since != null) return admit(null);

    const held = { reasons, reopens, since: store.heldSince(workspace, thread.id) ?? now() };
    if (agent === "antigravity") {
      if (run === null || run.isWake) {
        // Antigravity begins a turn that its own background work began again when a hook ends it.
        keep({ decision: "paused", ...held });
        return pause;
      }
      if (Date.now() >= until) return admit("the decision came too late");
      keep({ decision: "refused", ...held });
      store.addTold({ workspace, thread: thread.id, session, reason, reopensAt, since: Date.now(), until: Date.now() });
      return { action: "refuse", refusal: refusalOf(reason, reopensAt, now()) };
    }
    const became = await this.#holds.ask({
      workspace, thread: thread.id, agent, session, clients: this.#clientsOf(workspace), model: question.model ?? (run ?? found.model).model, reason, reopensAt,
      // A queued run is created while the one before it still sends. Claude Code sends requests between two turns, so nothing says since when it is quiet.
      quietSince: agent === "codex" ? Math.max(run?.askedAt ?? 0, last?.endedAt ?? 0) : null,
      waitsUntil: until,
    });
    keep(became === "held" ? { decision: "refused", ...held } : { decision: "admitted", why: WHY[became] });
    // T3 Code can have said meanwhile how the run ended.
    const seen = this.#seen.get(keyOf(workspace, thread.id));
    if (seen !== undefined) this.#take([seen]);
    return BEGIN;
  }

  /** Reads the thread that a hook asks for, or gives `null` for a conversation that is no thread's own. */
  async #find(workspace: string, { "coding-agent": agent, conversation, thread }: TurnRequest, session: string, signal: AbortSignal): Promise<ThreadRead | null> {
    const server = this.#parts.server(workspace);
    if (server === undefined) throw new Error("Broam does not follow its server");
    if (agent !== "codex") return thread === undefined ? null : server.read(thread, signal);
    // Codex's hook does not know its thread. A subagent's conversation is listed with its thread as well.
    const own = (one: ThreadRead | null): boolean => one !== null && one.conversations.some(({ id, isOwn }) => id === conversation && isOwn);
    const known = this.#parts.known.threadOf(workspace, session);
    if (known !== null) {
      const found = await server.read(known, signal);
      return own(found) ? found : null;
    }
    for (const began = Date.now(); ; await sleep(AGAIN, undefined, { signal })) {
      const running = [...this.#seen.values()].filter((seen) => seen.workspace === workspace && seen.active !== null && server.agentOf(seen.model.instance) === "codex");
      const read = await Promise.all(running.map(({ id }) => server.read(id, signal)));
      const found = read.find((one) => one?.conversations.some(({ id }) => id === conversation));
      if (found != null && own(found)) return found;
      const isUnknown = read.some((one) => one?.present != null && one.present.conversation === null);
      if (found != null || (!isUnknown && Date.now() - began > APPEARS_WITHIN)) return null;
    }
  }

  /** Keeps what a hook showed: a thread that is new, and whose the conversation is. */
  #meet({ thread }: ThreadRead, session: string): void {
    const key = keyOf(thread.workspace, thread.id);
    const isNew = !this.#seen.has(key);
    if (isNew) this.#met.set(key, thread);
    this.#parts.meet(thread.workspace, thread.id, session, isNew ? thread : null);
  }

  /** Keeps what was decided. `asked` says whose question it was and when, for one whose run is not there yet. */
  #keep(workspace: string, thread: string, run: string | null, asked: Pick<Unjoined, "session" | "askedAt">, { decision, why = null, since = null, reasons = [], reopens = null }: Partial<Decided> & Pick<Decided, "decision">): void {
    const decided = { workspace, thread, decision, at: this.#parts.now(), why, since, reasons, reopens, continued: null };
    if (run === null) this.#unjoined.set(keyOf(workspace, thread), { ...decided, ...asked });
    else this.#parts.store.decide({ ...decided, run });
    if (why !== null) this.#parts.log.bad("Turns", `A turn of the thread ${this.#seen.get(keyOf(workspace, thread))?.title ?? thread} went ahead: ${why}`);
  }

  /** What was decided for a turn of this conversation whose run is not there yet. */
  #joining(workspace: string, thread: string, session: string | null): Unjoined | null {
    const decided = this.#unjoined.get(keyOf(workspace, thread));
    return decided !== undefined && Date.now() - decided.askedAt < JOINS_WITHIN && (session === null || decided.session === session) ? decided : null;
  }

  /** Gives such a decision to its run. */
  #join(workspace: string, thread: string, run: string, session: string | null = null): Decided | null {
    const decided = this.#joining(workspace, thread, session);
    if (decided === null) return null;
    this.#unjoined.delete(keyOf(workspace, thread));
    const { session: _, askedAt: __, ...rest } = decided;
    this.#parts.store.decide({ ...rest, run });
    return { ...rest, run };
  }

  #isOwn(message: string, after: string): boolean {
    return (["resume", "message"] as const).some((kind) => idsAfter(after, kind).message === message);
  }

  #clientsOf(workspace: string): readonly string[] {
    return this.#parts.known.workspaces().find(({ id }) => id === workspace)?.clients ?? [];
  }

  // T3 Code reports.

  /** Takes what a server says of its threads. `isWhole` is the list of all that are not archived, as it comes when Broam begins to follow the server. */
  heard(workspace: string, seen: readonly ThreadSeen[], isWhole = false, gone: readonly string[] = []): void {
    const leave = (id: string): void => {
      const before = this.#seen.get(keyOf(workspace, id));
      if (before !== undefined) this.#seen.set(keyOf(workspace, id), { ...before, isGone: true });
    };
    if (isWhole) {
      const there = new Set(seen.map(({ id }) => id));
      for (const { workspace: of, id } of this.#seen.values()) if (of === workspace && !there.has(id)) leave(id);
    }
    gone.forEach(leave);
    if (isWhole) this.#instances.follow(workspace);
    const changed = isWhole ? seen : seen.filter((one) => JSON.stringify(this.#seen.get(keyOf(workspace, one.id))) !== JSON.stringify(one));
    for (const one of changed) {
      this.#seen.set(keyOf(workspace, one.id), one);
      this.#met.delete(keyOf(workspace, one.id));
    }
    if (changed.length > 0) this.#take(changed, isWhole);
    this.#judge(changed);
    if (isWhole || gone.length > 0 || changed.some(({ isGone }) => isGone)) this.review();
  }

  #judge(threads: Iterable<ThreadSeen>): void {
    for (const seen of threads) this.#run(this.#instances.judge(seen), "Broam does not know whether a turn asked");
  }

  /** Whether each provider instance of a workspace asks before its turns. */
  instancesOf(workspace: string): InstanceSeen[] {
    return this.#instances.of(workspace);
  }

  /** Follows from what threads do now what their latest runs were, and what has to be done. */
  #take(threads: readonly ThreadSeen[], isWhole = false): void {
    const known = once(this.#parts.blockers);
    for (const seen of threads) {
      if (seen.active !== null) this.#takeRunning(seen, seen.active, isWhole, known);
      else if (seen.latest?.isOver) {
        this.#takeOver(seen, seen.latest, known);
        this.#holdIdle(seen, known);
      }
    }
    this.#run(this.#release(), "A held thread does not go on");
  }

  #takeRunning(seen: ThreadSeen, run: string, isWhole: boolean, known: () => Blockers): void {
    const { workspace, id } = seen;
    const agent = this.#agentOf(seen);
    if (agent === null || this.#parts.store.decided(workspace, run) !== null || this.#join(workspace, id, run) !== null) return;
    // It began while nothing blocked it or while Broam was away. Otherwise its hook is about to ask.
    if (isWhole || known()(workspace, id, agent, seen.model.model).reasons.length === 0) this.#parts.store.decide({ workspace, thread: id, run, decision: "admitted", at: this.#parts.now(), why: isWhole ? BEGAN_UNSEEN : null, since: null, reasons: [], reopens: null, continued: null });
  }

  #takeOver(seen: ThreadSeen, { id: run, limit, askedAt }: Run, known: () => Blockers): void {
    const { store, now } = this.#parts;
    const { workspace, id } = seen;
    const agent = this.#agentOf(seen);
    const joining = this.#joining(workspace, id, null);
    // The run that a hook asked for before it was there can have come and gone.
    const decided = store.decided(workspace, run) ?? (joining !== null && askedAt >= joining.askedAt - SLACK ? this.#join(workspace, id, run) : null);
    if (limit !== null && decided?.decision !== "refused" && this.#isOurs(seen, agent)) {
      const { reasons, reopens } = known()(workspace, id, agent, seen.model.model);
      store.decide({ workspace, thread: id, run, decision: "refused", at: now(), why: null, since: store.heldSince(workspace, id) ?? now(), reasons, reopens, continued: null });
    } else if (decided?.decision === "refused" && (limit === null || (agent === "antigravity" && !this.#isOurs(seen, agent)))) {
      store.decide({ ...decided, decision: "admitted", why: "it went on although it was refused", since: null, reasons: [], reopens: null });
    }
  }

  /** Whether a run that ended on a usage limit was refused by Broam, and not by the provider. Xolotl can fail to record a refusal, and T3 Code's report is then all there is. */
  #isOurs({ workspace, id, latest }: ThreadSeen, agent: CodingAgent | null): boolean {
    const [from, to] = [latest!.askedAt - SLACK, (latest!.endedAt ?? Date.now()) + SLACK];
    const told = this.#parts.store.toldTo(workspace, id, from, to);
    if (told.length === 0) return false;
    if (this.#parts.store.wasRefused(told.map(({ session }) => session), from, to)) return true;
    const { message, resetsAt } = latest!.limit!;
    if (agent === "antigravity") return told.some(({ reason }) => message.includes(reason));
    // T3 Code reports no reason for the others. While a conversation is on hold nothing reaches its provider, and the time is the hold's: counted from now by Claude Code, and rounded up to a minute by Codex.
    const late = agent === "codex" ? 60 : CLAUDE_COUNTS;
    return resetsAt !== null && told.some(({ reopensAt }) => resetsAt >= reopensAt - CLAUDE_COUNTS && resetsAt <= reopensAt + late);
  }

  #patience(): AbortSignal {
    return AbortSignal.any([this.#stop.signal, AbortSignal.timeout(PATIENCE)]);
  }

  #agentOf({ workspace, model }: Pick<ThreadSeen, "workspace" | "model">): CodingAgent | null {
    return this.#parts.server(workspace)?.agentOf(model.instance) ?? null;
  }

  // What follows when something else blocks a thread, or nothing does.

  /** Looks at every hold and every held thread again. It is called whenever a blocker can have changed. */
  review(): void {
    const { blockers, isCurrent } = this.#parts;
    if (!isCurrent()) return;
    const known = blockers();
    for (const hold of this.#holds.all()) {
      if (!hold.isUp) continue;
      const { reasons, reopens } = known(hold.workspace, hold.thread, hold.agent, hold.model);
      const isGone = this.#seen.get(keyOf(hold.workspace, hold.thread))?.isGone ?? false;
      if (reasons.length === 0 || isGone) this.#run(this.#holds.end(hold.session), "A hold does not end");
      else this.#holds.tell(hold.session, reasonOf(reasons), Math.ceil(Date.parse(reopens!.at) / 1000));
    }
    for (const { seen, after } of this.held()) {
      const { reasons, reopens } = known(seen.workspace, seen.id, this.#agentOf(seen), seen.model.model);
      if (reasons.length > 0 && reasonOf(reasons) !== reasonOf(after.reasons)) this.#parts.store.decide({ ...after, reasons, reopens });
    }
    for (const seen of this.#seen.values()) this.#holdIdle(seen, () => known);
    this.#run(this.#release(), "A held thread does not go on");
  }

  /** Sends the holds again, and tries once more to go on with what could not go on. It is called every five seconds. */
  async renew(): Promise<void> {
    // T3 Code says nothing when a run has been going for a minute.
    this.#judge([...this.#seen.values()].filter(({ active }) => active !== null));
    const isCurrent = this.#parts.isCurrent();
    this.#behind(isCurrent ? "" : "What Broam knows is too old to decide by. Until it has caught up, every turn goes ahead and no held thread goes on.");
    if (!isCurrent) return;
    this.#tried.clear();
    // A reset can have come since anything was worked out.
    this.review();
    await this.#holds.send();
  }

  forget(): void {
    this.#parts.store.forget(this.#parts.now() - KEPT);
  }

  /** Puts the conversation of a blocked and idle Codex thread on hold, because Codex can begin a turn without its hook. */
  #holdIdle(seen: ThreadSeen, blockers: () => Blockers): void {
    const { workspace, id, active, latest, isGone, model } = seen;
    const key = keyOf(workspace, id);
    if (isGone || active !== null || latest === null || !latest.isOver || this.#agentOf(seen) !== "codex" || !this.#parts.isCurrent()) return;
    if (latest.askedAt < (this.#parts.now() - IN_USE) * 1000 || this.#placing.has(key) || this.#toPlace.has(key)) return;
    const left = this.#left.get(key);
    if (left?.run === latest.id && Date.now() < left.until) return;
    if (this.#holds.all().some((hold) => hold.workspace === workspace && hold.thread === id && hold.agent === "codex")) return;
    // What Broam sent to go on after this run is about to begin.
    if (this.#parts.store.decided(workspace, latest.id)?.continued === "sent") return;
    if (blockers()(workspace, id, "codex", model.model).reasons.length === 0) return;
    this.#toPlace.set(key, seen);
    this.#run(this.#place(), "A conversation that waits is not on hold");
  }

  /** Puts them on hold, a few at a time, so that a hook which reads its thread does not stand behind them all. */
  async #place(): Promise<void> {
    while (this.#placing.size < READERS && this.#toPlace.size > 0) {
      const [key, seen] = this.#toPlace.entries().next().value!;
      this.#toPlace.delete(key);
      this.#placing.add(key);
      try {
        await this.#holdThis(key, seen);
      } finally {
        this.#placing.delete(key);
      }
    }
  }

  async #holdThis(key: string, { workspace, id, model, latest }: ThreadSeen): Promise<void> {
    const server = this.#parts.server(workspace);
    const read = await server?.read(id, this.#patience());
    if (read == null || read.isGone || read.present !== null) return;
    const leave = (milliseconds: number): void => void this.#left.set(key, { run: latest!.id, until: Date.now() + milliseconds });
    const { last } = read;
    // Its latest run can have been another coding agent's. Codex then begins a conversation, and runs its hook for that.
    if (last === null || last.conversation === null || server!.agentOf(last.instance) !== "codex") return leave(Infinity);
    const { reasons, reopens } = this.#parts.blockers()(workspace, id, "codex", model.model);
    if (reasons.length === 0) return;
    const became = await this.#holds.ask({ workspace, thread: id, agent: "codex", session: sessionDigest("codex", last.conversation), clients: this.#clientsOf(workspace), model: model.model, reason: reasonOf(reasons), reopensAt: Math.ceil(Date.parse(reopens!.at) / 1000), quietSince: last.endedAt!, waitsUntil: null });
    // A turn has begun there. It is looked at again once that one has ended, or later when T3 Code does not show it, as when it compacts a conversation by itself.
    if (became !== "held") leave(BUSY_FOR);
  }

  /** The threads that are held, in the order in which that began. */
  held(): HeldThread[] {
    return this.#parts.store.heldRuns().flatMap((after) => {
      const seen = this.#seen.get(keyOf(after.workspace, after.thread));
      return seen !== undefined && !seen.isGone && seen.active === null && seen.latest?.id === after.run && seen.latest.isOver ? [{ seen, after }] : [];
    });
  }

  /** Goes on with every held thread that nothing blocks, one after another. */
  async #release(): Promise<void> {
    if (this.#isReleasing || !this.#parts.isCurrent()) return;
    this.#isReleasing = true;
    try {
      for (;;) {
        const known = once(this.#parts.blockers);
        const next = this.held().find(({ seen, after }) => !["sent", "refused"].includes(after.continued ?? "") && !this.#tried.has(after.run) && known()(seen.workspace, seen.id, this.#agentOf(seen), seen.model.model).reasons.length === 0);
        if (next === undefined || this.#stop.signal.aborted) return;
        // Whatever comes of it, it is tried again only in the next round.
        this.#tried.add(next.after.run);
        await this.#goOn(next.after).catch((error: unknown) => this.#wrong(`The thread ${next.seen.title} does not go on yet: ${(error as Error).message}`));
      }
    } finally {
      this.#isReleasing = false;
    }
  }

  async #goOn(after: Decided): Promise<void> {
    const { store, blockers } = this.#parts;
    const { workspace, thread, run } = after;
    const server = this.#parts.server(workspace);
    if (server === undefined) return;
    /** The thread, when this run is still what T3 Code would go on with. */
    const read = async (): Promise<ThreadRead | null> => {
      const found = await server.read(thread, this.#patience());
      return found !== null && !found.isGone && found.present === null && found.last?.id === run ? found : null;
    };
    const send = async (kind: "resume" | "message", text: string): Promise<string | null> => {
      const { refused } = await server.goOn({ thread, ...idsAfter(run, kind), text, continues: kind === "resume" ? run : null }, this.#patience());
      return refused;
    };
    const found = await read();
    if (found === null) return;
    const { model, last } = found;
    const agent = server.agentOf(model.instance);
    if (blockers()(workspace, thread, agent, model.model).reasons.length > 0) return;
    // The conversation goes on where it stopped, so the gateway has to let it through first.
    if (agent !== null && last!.conversation !== null && agent === server.agentOf(last!.instance) && !(await this.#holds.end(sessionDigest(agent, last!.conversation)))) return;

    // A coding agent that cannot resume needs a message, and so does a wake that was paused, because it did not fail.
    if (after.continued === null && last!.canResume && last!.limit !== null) {
      if ((await send("resume", RESUME)) === null) return store.decide({ ...after, continued: "sent" });
      store.decide({ ...after, continued: "asked" });
      if ((await read()) === null) return;
    }
    const refused = await send("message", CARRY_ON);
    store.decide({ ...after, continued: refused === null ? "sent" : "refused" });
    if (refused !== null) this.#parts.log.bad("Turns", `T3 Code does not go on with the thread ${thread}: ${refused}`);
  }
}
