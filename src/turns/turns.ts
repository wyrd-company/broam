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
import { GoingOn, idsAfter, type Waiting } from "./going-on.ts";
import { Holds } from "./holds.ts";
import type { Decided, Hold, Milliseconds, Run, Refusal, ThreadRead, ThreadSeen, Wait, Waits } from "./types.ts";
import { pauseNote, reasonOf, refusalOf } from "./words.ts";

/** How long a hook waits at most, whatever it says. */
const HOOK_WAITS = 2000;
/** How much sooner than its hook Broam gives up: for the question to get here and be taken, for the answer to get back, and for how far Xolotl's clock can be from Broam's. */
const ON_THE_WAY = 500;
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
const STILL_ON_HOLD = "nothing blocks it, but Xolotl did not say that its conversation is off hold";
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
  readonly server: (workspace: string) => Pick<T3Code, "connect" | "read" | "goOn" | "resumeQueue" | "agentOf" | "instances"> | undefined;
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

/** A thread that is held, with what is remembered of it. */
export type HeldThread = Waiting;

/** A decision about a turn whose run T3 Code has not shown yet. */
type Unjoined = Omit<Decided, "run"> & { readonly waits: Waits | null; readonly session: string; readonly askedAt: Milliseconds };

/** Works something out when it is first needed, and only once. */
function once<Value>(work: () => Value): () => Value {
  let found: { readonly value: Value } | undefined;
  return () => (found ??= { value: work() }).value;
}

const keyOf = (workspace: string, thread: string): string => `${workspace}\n${thread}`;
/** Decides about each run once, keeps the conversations of blocked threads on hold, and goes on with held threads when nothing blocks them. */
export class Turns {
  readonly #parts: Parts;
  readonly #holds: Holds;
  readonly #goingOn: GoingOn;
  readonly #instances: Asking;
  readonly #seen = new Map<string, ThreadSeen>();
  /** The threads that a hook has shown before their server did. */
  readonly #met = new Map<string, Thread>();
  /** When Broam saw the latest run of each thread begin, by its own clock, because a server's can be another. */
  readonly #began = new Map<string, Milliseconds>();
  /** The questions that are being decided, by the conversation. */
  readonly #asking = new Map<string, { readonly until: Milliseconds; readonly answer: Promise<TurnAnswer> }>();
  readonly #unjoined = new Map<string, Unjoined>();
  /** Idle threads whose conversation is to be put on hold, and how many of them are being looked at. */
  readonly #toPlace = new Map<string, ThreadSeen>();
  readonly #placing = new Set<string>();
  /** The run after which there was nothing to put on hold in an idle thread, and until when that is taken to be so. */
  readonly #left = new Map<string, { readonly run: string; readonly until: Milliseconds }>();
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<unknown>>();
  /** What was said to be wrong, so that it is said once. */
  readonly #said = new Set<string>();
  readonly #behind: (text: string) => void;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#behind = onChange((text) => parts.log.bad("Turns", text));
    this.#instances = new Asking({ store: parts.store, server: parts.server, read: async (workspace, id) => (await parts.server(workspace)?.read(id, this.#patience())) ?? null });
    this.#holds = new Holds(parts.store, parts.xolotl, (refusals) => this.#refused(refusals));
    this.#goingOn = new GoingOn({ ...parts, holds: this.#holds, shown: (workspace, thread) => this.#seen.get(keyOf(workspace, thread)), patience: () => this.#patience(), stop: this.#stop.signal, wrong: (text) => this.#wrong(text) });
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
  async begin(workspace: string, question: TurnRequest, arrived: Milliseconds = Date.now()): Promise<TurnAnswer> {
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
    this.#instances.asked(workspace, session, shown !== undefined && this.#agentOf(shown) === agent ? shown.model.instance : null, arrived);
    if (!this.#parts.isLimited(workspace) || !this.#parts.isCurrent()) return BEGIN;
    // The hook says how long it waits and not until when. Its clock could be ahead, and a hold be taken up after it has let its turn go.
    const until = arrived + Math.min(question["waits-for"], HOOK_WAITS) - ON_THE_WAY;
    let asked = this.#asking.get(session);
    if (asked === undefined || asked.until < Date.now()) {
      asked = { until, answer: this.#decide(workspace, question, session, arrived, until) };
      this.#asking.set(session, asked);
      const own = asked;
      // Broam does not close its store under a question.
      const decided = own.answer.catch(() => undefined).finally(() => this.#work.delete(decided));
      this.#work.add(decided);
      void own.answer.finally(() => this.#asking.get(session) === own && this.#asking.delete(session)).catch(() => undefined);
    }
    return Promise.race([asked.answer, sleep(Math.max(0, until - Date.now()), BEGIN, { ref: false })]);
  }

  async #decide(workspace: string, question: TurnRequest, session: string, askedAt: Milliseconds, until: Milliseconds): Promise<TurnAnswer> {
    const { store, blockers, now } = this.#parts;
    const { "coding-agent": agent } = question;
    let found: ThreadRead | null;
    try {
      found = await this.#find(workspace, question, session, AbortSignal.timeout(Math.max(1, until - Date.now())));
    } catch (error) {
      const thread = question.thread ?? this.#parts.known.threadOf(workspace, session);
      if (thread === null) return BEGIN;
      const { reasons } = blockers()(workspace, thread, agent, question.model ?? this.#seen.get(keyOf(workspace, thread))?.model.model ?? null);
      this.#keep(workspace, thread, null, { session, askedAt }, "admitted", reasons.length > 0 ? `T3 Code did not say which run it was (${(error as Error).message})` : this.#holds.has(workspace, thread) ? STILL_ON_HOLD : null);
      return BEGIN;
    }
    if (found === null) return BEGIN;
    const { thread, present: run, last } = found;
    this.#meet(found, session);
    const keep = (decision: Decided["decision"], why: string | null = null, waits: Waits | null = null): void => this.#keep(workspace, thread.id, run, { session, askedAt }, decision, why, waits);
    const before = run === null ? this.#joining(workspace, thread.id, session) : (store.decided(workspace, run.id) ?? this.#join(workspace, thread.id, run, session));
    /** Keeps what became of the run once the gateway has answered. That can have refused it already, and T3 Code have said meanwhile how it ended. */
    const settle = (decision: Decided["decision"], why: string | null, waits: Waits | null = null): TurnAnswer => {
      if (run === null || before?.decision === "refused" || store.decided(workspace, run.id)?.decision !== "refused") keep(decision, why, waits);
      const seen = this.#seen.get(keyOf(workspace, thread.id));
      if (seen !== undefined) this.#take([seen]);
      return BEGIN;
    };
    /** Lets the run begin, also in the gateway. That can refuse it until it says that its conversation is off hold, and the hook does not wait for that for ever. */
    const admit = async (why: string | null): Promise<TurnAnswer> => {
      if (this.#holds.has(workspace, thread.id)) return settle("admitted", (await this.#holds.end(session)) && Date.now() < until ? why : (why ?? STILL_ON_HOLD));
      if (before?.decision !== "admitted") keep("admitted", why);
      return BEGIN;
    };
    const { reasons, reopens } = blockers()(workspace, thread.id, agent, question.model ?? (run ?? found.model).model);
    const reason = reasonOf(reasons);
    const reopensAt = reopens === null ? now() : Math.ceil(Date.parse(reopens.at) / 1000);
    const pause: TurnAnswer = { action: "begin", note: pauseNote(reason, reopensAt) };

    if (before?.decision === "admitted") return admit(before.why);
    if (before?.decision === "paused" && reasons.length > 0) return pause;
    // A refusal that arrives ends its run, so the first one was lost or came too late. A hold stands, and needs no second one.
    if (before?.decision === "refused") return agent === "antigravity" ? admit("its refusal did not arrive") : BEGIN;

    if (reasons.length === 0) return admit(null);
    // It began before Broam was asked, or it is what Broam itself sent to go on with the thread.
    if (run?.hasWorked) return admit(BEGAN_UNSEEN);
    if (run !== null && last !== null && this.#isOwn(run.message, last.id) && ["refused", "paused"].includes(store.decided(workspace, last.id)?.decision ?? "")) return admit(null);

    if (Date.now() >= until) return admit("the decision came too late");
    const waits: Waits = { reasons, reopens, since: this.#waitsSince(workspace, thread.id) };
    if (agent === "antigravity") {
      if (run === null || run.isWake) {
        // Antigravity begins a turn that its own background work began again when a hook ends it.
        keep("paused", null, waits);
        return pause;
      }
      keep("refused", reason, waits);
      return { action: "refuse", refusal: refusalOf(reason, reopensAt, now()) };
    }
    const became = await this.#holds.ask({
      workspace, thread: thread.id, run, agent, session, clients: this.#clientsOf(workspace), model: question.model ?? (run ?? found.model).model, reason, reopensAt,
      // Codex can compact its conversation before its hook asks. Claude Code sends requests between two turns, so nothing says since when it is quiet.
      quietSince: agent === "codex" ? (this.#began.get(run?.id ?? "") ?? askedAt) : null,
      waitsUntil: until,
    });
    // Whether it came in time is not known when Broam stops here. It is found out after the restart, as after a crash.
    if (this.#stop.signal.aborted) return BEGIN;
    return became === "held" ? settle("refused", null, waits) : settle("admitted", WHY[became]);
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
  #keep(workspace: string, thread: string, run: Pick<Run, "id" | "began"> | null, asked: Pick<Unjoined, "session" | "askedAt">, decision: Decided["decision"], why: string | null = null, waits: Waits | null = null): void {
    const decided = { workspace, thread, decision, at: this.#parts.now(), why };
    if (run === null) this.#unjoined.set(keyOf(workspace, thread), { ...decided, ...asked, waits });
    else this.#settle({ ...decided, run: run.id }, run.began, waits);
    if (decision === "admitted" && why !== null) this.#parts.log.bad("Turns", `A turn of the thread ${this.#seen.get(keyOf(workspace, thread))?.title ?? thread} went ahead: ${why}`);
  }

  /** Decides about a run. One that is refused or paused makes its thread wait after it, whatever that waited for before. */
  #settle(decided: Decided, began: Milliseconds, waits: Waits | null, by: Refusal | null = null): void {
    const { workspace, thread, run } = decided;
    this.#parts.store.decide(decided, waits === null ? null : { workspace, thread, run, began, state: "waiting", ...waits }, by);
  }

  /** Since when a thread waits that is refused another run now. */
  #waitsSince(workspace: string, thread: string): Seconds {
    return this.#parts.store.wait(workspace, thread)?.since ?? this.#parts.now();
  }

  /** What was decided for a turn of this conversation whose run is not there yet. */
  #joining(workspace: string, thread: string, session: string | null): Unjoined | null {
    const decided = this.#unjoined.get(keyOf(workspace, thread));
    return decided !== undefined && Date.now() - decided.askedAt < JOINS_WITHIN && (session === null || decided.session === session) ? decided : null;
  }

  /** Gives such a decision to its run. */
  #join(workspace: string, thread: string, run: Pick<Run, "id" | "began">, session: string | null = null): Decided | null {
    const found = this.#joining(workspace, thread, session);
    if (found === null) return null;
    this.#unjoined.delete(keyOf(workspace, thread));
    const { session: _, askedAt: __, waits, ...rest } = found;
    const decided = { ...rest, run: run.id };
    this.#settle(decided, run.began, waits);
    return decided;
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
    const changed = isWhole ? seen : seen.filter((one) => JSON.stringify(this.#seen.get(keyOf(workspace, one.id))) !== JSON.stringify(one));
    for (const one of changed) {
      const before = this.#seen.get(keyOf(workspace, one.id));
      for (const run of [before?.active, before?.latest?.id]) if (run != null && run !== one.active && run !== one.latest?.id) this.#began.delete(run);
      // A list of all threads also has runs that began long before.
      if (!isWhole && one.active !== null && !this.#began.has(one.active)) this.#began.set(one.active, Date.now());
      this.#seen.set(keyOf(workspace, one.id), one);
      this.#met.delete(keyOf(workspace, one.id));
    }
    if (changed.length > 0) this.#take(changed, isWhole);
    // What is in progress when Broam begins to follow a server can have begun while it was away.
    if (!isWhole) changed.forEach((one) => this.#instances.saw(one));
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
      else if (seen.latest?.isOver) this.#takeOver(seen, seen.latest, known);
      this.#follow(seen);
      this.#holdIdle(seen, known);
    }
    this.#run(this.#goingOn.work(), "A held thread does not go on");
  }

  #takeRunning(seen: ThreadSeen, run: string, isWhole: boolean, known: () => Blockers): void {
    const { workspace, id, latest } = seen;
    const agent = this.#agentOf(seen);
    const isRefused = latest?.id === run && this.#takeRefusals(seen, latest, known);
    if (agent === null || this.#parts.store.decided(workspace, run) !== null || (latest?.id === run && this.#join(workspace, id, latest) !== null)) return;
    // It began while nothing blocked it or while Broam was away. Otherwise its hook is about to ask, or the gateway refused it or may still do so.
    if (isWhole || (!isRefused && !this.#holds.has(workspace, id) && known()(workspace, id, agent, seen.model.model).reasons.length === 0)) this.#parts.store.decide({ workspace, thread: id, run, decision: "admitted", at: this.#parts.now(), why: isWhole ? BEGAN_UNSEEN : null });
  }

  #takeOver(seen: ThreadSeen, run: Run, known: () => Blockers): void {
    const { workspace, id } = seen;
    const agent = this.#agentOf(seen);
    const joining = this.#joining(workspace, id, null);
    // The run that a hook asked for before it was there can have come and gone.
    if (this.#parts.store.decided(workspace, run.id) === null && joining !== null && run.askedAt >= joining.askedAt - SLACK) this.#join(workspace, id, run);
    this.#takeRefusals(seen, run, known);
    const decided = this.#parts.store.decided(workspace, run.id);
    const isOurs = run.limit !== null && this.#isOurs(seen, run, decided, agent);
    if (isOurs && decided?.decision !== "refused") this.#refuse(workspace, id, run, known()(workspace, id, agent, seen.model.model));
    else if (!isOurs && decided?.decision === "refused") this.#settle({ ...decided, decision: "admitted", why: "it went on although it was refused" }, run.began, null);
  }

  /** Keeps that a run was refused, as it turned out only now. */
  #refuse(workspace: string, thread: string, { id, began }: Pick<Run, "id" | "began">, { reasons, reopens }: Decision, by: Refusal | null = null): void {
    this.#settle({ workspace, thread, run: id, decision: "refused", at: this.#parts.now(), why: null }, began, { reasons, reopens, since: this.#waitsSince(workspace, thread) }, by);
  }

  /** Whether a run that ended on a usage limit was refused by Broam, and not by the provider. */
  #isOurs({ workspace, id }: ThreadSeen, { began, endedAt, limit }: Run, decided: Decided | null, agent: CodingAgent | null): boolean {
    if (agent === "antigravity") return decided?.decision === "refused" && limit!.message.includes(decided.why!);
    // One that was let through because nothing blocked it met its provider. Of one that was let through in doubt nobody knows that.
    if (decided?.decision === "refused" || this.#isSure(decided)) return decided?.decision === "refused";
    // Xolotl can fail to record a refusal, and T3 Code's report is then all there is. It says no reason, but a time that is the hold's: counted from now by Claude Code, and rounded up to a minute by Codex.
    const late = agent === "codex" ? 60 : CLAUDE_COUNTS;
    const isToldBy = ({ told }: Hold): boolean => told.some((reopensAt) => limit!.resetsAt !== null && limit!.resetsAt >= reopensAt - CLAUDE_COUNTS && limit!.resetsAt <= reopensAt + late);
    return this.#parts.store.holdsOf(workspace, id, began - SLACK).some((hold) => hold.askedAt <= (endedAt ?? Infinity) + SLACK && isToldBy(hold));
  }

  /** Whether a run was let through because nothing blocked it, and not because nobody could tell. */
  #isSure(decided: Decided | null): boolean {
    return decided?.decision === "admitted" && decided.why === null;
  }

  /** Takes what the gateway refused, as it reports that. */
  #refused(refusals: readonly Refusal[]): void {
    const holds = refusals.flatMap(({ hold }) => this.#parts.store.hold(hold) ?? []);
    const seen = new Set(holds.flatMap(({ workspace, thread }) => this.#seen.get(keyOf(workspace, thread)) ?? []));
    if (seen.size > 0) this.#take([...seen]);
  }

  /**
   * Joins each refusal of a thread to the run that was being executed when the gateway refused it, by the gateway's time,
   * and never to one that began later. When no such run is known it says nothing of any. Each is used once, whether it is
   * reported now, was reported late or was known when Broam stopped. It says whether the run in progress has one, which is
   * joined once that is over.
   */
  #takeRefusals(seen: ThreadSeen, latest: Run, known: () => Blockers): boolean {
    const { store } = this.#parts;
    const { workspace, id, model } = seen;
    let isRefused = false;
    for (const refusal of store.openRefusals(workspace, id)) {
      const { at } = refusal;
      // T3 Code has not shown its run yet.
      if (at > (latest.endedAt ?? Infinity)) continue;
      const hold = store.hold(refusal.hold)!;
      const run = at > (this.#began.get(latest.id) ?? latest.began) ? latest : at >= hold.askedAt ? hold.run : null;
      const isLatest = run?.id === latest.id;
      if (isLatest && !latest.isOver) {
        isRefused = true;
        continue;
      }
      const decided = run === null ? null : store.decided(workspace, run.id);
      // What is known of it already stays, and so does that it went on.
      if (run === null || decided?.decision === "refused" || this.#isSure(decided) || (isLatest && latest.limit === null)) store.joinRefusal(refusal, run?.id ?? null);
      else this.#refuse(workspace, id, run, known()(workspace, id, this.#agentOf(seen), model.model), refusal);
    }
    return isRefused;
  }

  #isLater(run: Run | null | undefined, { run: before, began }: Wait): run is Run {
    return run != null && run.id !== before && run.began >= began;
  }

  /** What the latest run of a thread makes of what is remembered of it. */
  #follow({ workspace, id, latest }: ThreadSeen): void {
    const { store } = this.#parts;
    const wait = store.wait(workspace, id);
    if (wait === null || !this.#isLater(latest, wait)) return;
    // T3 Code lets the queue follow what Broam sent.
    if (wait.state === "sent") store.moveWait(wait, null);
    else if (wait.state !== "passed") store.moveWait(wait, { ...wait, state: "passed" });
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
      if (reasons.length > 0 && reasonOf(reasons) !== reasonOf(after.reasons)) this.#parts.store.moveWait(after, { ...after, reasons, reopens });
    }
    for (const seen of this.#seen.values()) this.#holdIdle(seen, () => known);
    this.#run(this.#goingOn.work(), "A held thread does not go on");
  }

  /** Sends the holds again, and tries once more to go on with what could not go on. It is called every five seconds. */
  async renew(): Promise<void> {
    // T3 Code says nothing when a run has been going for a minute.
    this.#judge([...this.#seen.values()].filter(({ active }) => active !== null));
    const isCurrent = this.#parts.isCurrent();
    this.#behind(isCurrent ? "" : "What Broam knows is too old to decide by. Until it has caught up, every turn goes ahead and no held thread goes on.");
    if (!isCurrent) return;
    this.#goingOn.again();
    // A reset can have come since anything was worked out.
    this.review();
    await this.#holds.send();
  }

  /** Forgets what is old, and looks once more at what nobody reports. It is called every minute. */
  forget(): void {
    this.#parts.store.forget(this.#parts.now() - KEPT);
    this.#goingOn.lookAgain();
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
    const wait = this.#parts.store.wait(workspace, id);
    if (wait?.state === "sent" && wait.run === latest.id) return;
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
    // No run is in progress when the server answers this, so whatever ends later has begun a turn.
    const quietSince = Date.now();
    const read = await server?.read(id, this.#patience());
    if (read == null || read.isGone || read.present !== null) return;
    const leave = (milliseconds: number): void => void this.#left.set(key, { run: latest!.id, until: Date.now() + milliseconds });
    const { last } = read;
    // Its latest run can have been another coding agent's. Codex then begins a conversation, and runs its hook for that.
    if (last === null || last.conversation === null || server!.agentOf(last.instance) !== "codex") return leave(Infinity);
    const { reasons, reopens } = this.#parts.blockers()(workspace, id, "codex", model.model);
    // A turn that began since then is its hook's to ask for, or was let through already.
    if (reasons.length === 0 || this.#seen.get(key)?.active != null) return;
    const became = await this.#holds.ask({ workspace, thread: id, run: null, agent: "codex", session: sessionDigest("codex", last.conversation), clients: this.#clientsOf(workspace), model: model.model, reason: reasonOf(reasons), reopensAt: Math.ceil(Date.parse(reopens!.at) / 1000), quietSince, waitsUntil: null });
    // A turn has begun there. It is looked at again once that one has ended, or later when T3 Code does not show it, as when it compacts a conversation by itself.
    if (became !== "held") leave(BUSY_FOR);
  }

  /** The threads that are held, in the order in which that began: what they stopped at waits for the budget, or only their queue does. */
  held(): HeldThread[] {
    return this.#parts.store.waits().flatMap((after) => {
      const seen = this.#seen.get(keyOf(after.workspace, after.thread));
      if (seen === undefined || seen.isGone || seen.active !== null || !seen.latest?.isOver) return [];
      const isHeld = after.state === "passed" ? this.#goingOn.isQueueBlocked(seen.latest.id) : after.state !== "sent" && seen.latest.id === after.run;
      return isHeld ? [{ seen, after }] : [];
    });
  }
}
