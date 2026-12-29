import { setTimeout as sleep } from "node:timers/promises";

import type { ActiveOverride } from "../allowances/overrides.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Held } from "../budgets/waiting.ts";
import type { Going, GoingClaim } from "../decisions/standing.ts";
import type { CodingAgent, KnownProvider, TurnAnswer, TurnRequest } from "../interface/http-api.generated.ts";
import { onChange, type Log } from "../log.ts";
import { WEEK, type Seconds } from "../pools/types.ts";
import { providerOf, sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { HoldStatus, Xolotl } from "../sources/xolotl.ts";
import type { KnownThread, Store, StoredMove, Thread } from "../store/store.ts";
import type { TurnStore } from "../store/turn-store.ts";
import { Asking, type InstanceSeen } from "./asking.ts";
import { Claims } from "./claims.ts";
import { GoingOn, idsAfter, idsOfOverride, isMoveMessageOf, type AutoMovePlan, type AutoTargetPick, type RoomCheck, type Waiting } from "./going-on.ts";
import { Holds } from "./holds.ts";
import type { Decided, Hold, Milliseconds, Model, Run, RunRead, ThreadRead, ThreadSeen, Wait, Waits } from "./types.ts";
import { overrideNote, pauseNote, reasonOf, refusalOf, toldOf } from "./words.ts";

/** How long a hook waits at most, whatever it says. */
const HOOK_WAITS = 2000;
/** How much sooner than its hook Broam gives up: for the question to get here and be taken, for the answer to get back, and for how far Xolotl's clock can be from Broam's. */
const ON_THE_WAY = 500;
/** How long T3 Code can take for anything that no hook waits for. */
const PATIENCE = 30_000;
/** How long after a hook asked without a run the run that it was for can begin. */
const JOINS_WITHIN = 30_000;
/** How long T3 Code can take to show the run and the conversation that Codex asks for. */
const APPEARS_WITHIN = 300;
const AGAIN = 100;
/** How many idle threads of one workspace are looked at at once. */
const READERS = 3;
/** How long an idle conversation is left alone after the gateway found it busy. */
const BUSY_FOR = 60_000;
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
  readonly known: Pick<Store, "thread" | "threadOf" | "workspaces"> & Partial<Pick<Store, "activeMove" | "activeMoves" | "unconfirmedAutoMoves" | "movesOf">>;
  /** Keeps whose a conversation is, and the thread itself when only its hook has shown it. */
  readonly meet: (workspace: string, id: string, session: string, thread: Thread | null) => void;
  readonly xolotl: Pick<Xolotl, "hold">;
  /** The T3 Code server of a workspace. */
  readonly server: (workspace: string) => Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf" | "instances"> | undefined;
  /** Whether anything can block a turn in a workspace. */
  readonly isLimited: (workspace: string) => boolean;
  /** Whether what is known is current. When it is far behind, Broam holds nobody and goes on with nothing, as if it had stopped. */
  readonly isCurrent: () => boolean;
  /** Until when what was used is measured. */
  readonly through: () => Seconds;
  /** Reads what is known now, and says what blocks a turn of a thread. Nothing blocks a coding agent that Broam does not know. */
  readonly blockers: () => Blockers;
  /** Checks whether a thread has room on a target provider/model without taking from the reserve. */
  readonly room?: () => RoomCheck;
  /** Picks the best open model on another provider for an automatic move. */
  readonly autoTarget?: () => AutoTargetPick;
  /** Records an automatic move in the store before dispatching. */
  readonly recordAutoMove?: (plan: AutoMovePlan) => Promise<StoredMove | null>;
  /** Marks a recorded move as confirmed once Broam observes evidence of its run. */
  readonly markMoveRan?: (number: number, ranAt: Seconds) => Promise<boolean>;
  /** Ends one recorded move that has not run. */
  readonly endMove?: (number: number, endedAt: Seconds) => Promise<boolean>;
  /** Ends every unrun move of a thread (archived or deleted). */
  readonly endMovesOf?: (workspace: string, thread: string, endedAt: Seconds) => Promise<number>;
  readonly log: Log;
  readonly now: () => Seconds;
}
export type Blockers = (workspace: string, thread: string, agent: CodingAgent | null, model: string | null) => Decision;

/** A thread that is held, with what is remembered of it. */
export interface HeldThread extends Waiting {
  /** `null` when Broam does not know the coding agent that it is set to. */
  readonly agent: CodingAgent | null;
  /** Whether Broam goes on with it by itself once its budget is open. */
  readonly goesOn: boolean;
}

/** Threads that wait, as far as Broam wrote that down, before their server has shown them again. */
export const unseen = (waits: readonly Wait[]): Held[] => waits.flatMap(({ workspace, thread, state, pool, model }) => (state === "sent" ? [] : [{ workspace, thread, provider: pool.split("/")[0] as KnownProvider, model, goesOn: false }]));

/** A decision about a turn whose run T3 Code has not shown yet. */
type Unjoined = Omit<Decided, "run"> & { readonly waits: Waits | null; readonly session: string; readonly askedAt: Milliseconds };

/** Works something out when it is first needed, and only once. */
function once<Value>(work: () => Value): () => Value {
  let found: { readonly value: Value } | undefined;
  return () => (found ??= { value: work() }).value;
}

const keyOf = (workspace: string, thread: string): string => `${workspace}\n${thread}`;
/** What is decided of a run. */
type Verdict = Pick<Decided, "decision"> & { readonly why?: string | null; readonly clearSince?: Milliseconds | null; readonly waits?: Waits | null };

/** Decides about each run once, keeps the conversations of blocked threads on hold, and goes on with held threads when nothing blocks them. */
export class Turns {
  readonly #parts: Parts;
  readonly #holds: Holds;
  readonly #claims: Claims;
  readonly #goingOn: GoingOn;
  readonly #instances: Asking;
  readonly #seen = new Map<string, ThreadSeen>();
  /** The workspaces whose server has given all of its threads since Broam started. */
  readonly #listed = new Set<string>();
  /** The threads that a hook has shown before their server did. */
  readonly #met = new Map<string, Thread>();
  /** When Broam first saw the latest run of each thread. */
  readonly #saw = new Map<string, { readonly run: string; readonly at: Milliseconds }>();
  /** After which run Broam sent something last to go on with each thread, and on which coding agent. Whatever ran since on that agent began while its conversation was off hold. */
  readonly #sent = new Map<string, { readonly after: string; readonly clearSince: Milliseconds; readonly message: string; readonly agent: CodingAgent | null }>();
  /** The run behind which Broam looked last for one that it had missed, by the thread. */
  readonly #lookedBack = new Map<string, string>();
  /** The questions that are being decided, by the conversation. */
  readonly #asking = new Map<string, { readonly until: Milliseconds; readonly answer: Promise<TurnAnswer> }>();
  readonly #unjoined = new Map<string, Unjoined>();
  /** Idle threads whose conversation is to be put on hold, and how many of them are being looked at. */
  readonly #toPlace = new Map<string, ThreadSeen>();
  readonly #placing = new Map<string, ThreadSeen>();
  /** The run after which there was nothing to put on hold in an idle thread, and until when that is taken to be so. */
  readonly #left = new Map<string, { readonly run: string; readonly until: Milliseconds }>();
  /** Move numbers and thread keys with a retirement write currently in flight to the store worker. */
  readonly #endingMoves = new Set<number>();
  readonly #endingThreads = new Set<string>();
  /** Unconfirmed automatic move numbers currently being inspected against T3 Code. */
  readonly #checkingMoves = new Set<number>();
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<unknown>>();
  /** What was said to be wrong, so that it is said once. */
  readonly #said = new Set<string>();
  readonly #behind: (text: string) => void;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#behind = onChange((text) => parts.log.bad("Turns", text));
    this.#instances = new Asking({ store: parts.store, server: parts.server, read: async (workspace, id) => (await parts.server(workspace)?.read(id, this.#patience())) ?? null });
    this.#holds = new Holds(parts.store, parts.xolotl);
    this.#claims = new Claims(parts);
    this.#goingOn = new GoingOn({
      ...parts,
      holds: this.#holds,
      claims: this.#claims,
      sends: ({ workspace, thread, run }, clearSince, message, agent) => void this.#sent.set(keyOf(workspace, thread), { after: run, clearSince, message, agent }),
      shown: (workspace, thread) => this.#seen.get(keyOf(workspace, thread)),
      endMove: (number) => this.#retireMove(number),
      settleMoveFrom: (move, found) => this.#settleMoveFrom(move, found),
      isMoveEnding: (number, workspace, thread) => this.#endingMoves.has(number) || this.#endingThreads.has(keyOf(workspace, thread)),
      stop: this.#stop.signal,
      wrong: (text) => this.#wrong(text),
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
  async begin(workspace: string, question: TurnRequest, arrived: Milliseconds = Date.now()): Promise<TurnAnswer> {
    if (question.trial === true) {
      this.#instances.setUp(workspace);
      return BEGIN;
    }
    const { "coding-agent": agent, conversation, "root-conversation": root = conversation, thread } = question;
    const session = sessionDigest(agent, conversation);
    const shown = this.#seen.get(keyOf(workspace, thread ?? this.#parts.known.threadOf(workspace, session) ?? ""));
    this.#instances.asked(workspace, agent, shown !== undefined && this.#agentOf(shown) === agent ? shown.model.instance : null, arrived);
    if (root !== conversation) {
      // A subagent's use is its thread's, and it is never refused.
      if (thread !== undefined) this.#parts.meet(workspace, thread, session, null);
      return BEGIN;
    }
    if (!this.#parts.isLimited(workspace) || !this.#parts.isCurrent()) {
      if (this.#holds.hasSession(session)) {
        const until = arrived + Math.min(question["waits-for"], HOOK_WAITS) - ON_THE_WAY;
        await Promise.race([this.#holds.end(session), sleep(Math.max(0, until - Date.now()), undefined, { ref: false })]);
      }
      return BEGIN;
    }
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
    /** Turns what became of the turn into the hook's answer. Every admitted turn gets the current override note when an override covers it; only a paused wake keeps its pause note. */
    const answer = (outcome: Decided["decision"], decision: Decision): TurnAnswer => {
      if (outcome === "paused") return { action: "begin", note: pauseNote(decision) };
      if (outcome === "refused") return agent === "antigravity" ? { action: "refuse", refusal: refusalOf(toldOf(decision, now()), now()) } : BEGIN;
      return decision.overrides.length === 0 ? BEGIN : { action: "begin", note: overrideNote(decision.overrides) };
    };
    const alreadyLate = Date.now() >= until;
    let found: ThreadRead | null;
    try {
      found = await this.#find(workspace, question, session, AbortSignal.timeout(Math.max(1, until - Date.now())));
    } catch (error) {
      const thread = question.thread ?? this.#parts.known.threadOf(workspace, session);
      if (thread === null) {
        if (Date.now() >= until) this.#parts.log.bad("Turns", "A turn went ahead: the decision came too late");
        return BEGIN;
      }
      const seen = this.#seen.get(keyOf(workspace, thread));
      const decision = blockers()(workspace, thread, agent, question.model ?? seen?.model.model ?? null);
      const { reasons } = decision;
      this.#claims.make({ workspace, thread, run: seen?.active ?? null, after: seen?.latest?.id ?? null }, decision);
      const isClear = !this.#holds.hasSession(session);
      const why = alreadyLate ? "the decision came too late" : `T3 Code did not say which run it was (${(error as Error).message})`;
      this.#keep(workspace, thread, null, { session, askedAt }, { decision: "admitted", why: reasons.length > 0 ? why : isClear ? null : STILL_ON_HOLD, clearSince: isClear ? Date.now() : null });
      return answer("admitted", decision);
    }
    if (found === null) return BEGIN;
    const { thread, present: run, last } = found;
    this.#meet(found, session);
    await this.#confirmMovesFrom(workspace, thread.id, found, run);
    // A hook that asked before its run was there can have been for one that has ended since.
    if (last !== null && store.decided(workspace, last.id) === null) this.#join(workspace, thread.id, last, session);
    const keep = (verdict: Verdict): void => this.#keep(workspace, thread.id, run, { session, askedAt }, verdict);
    const before = run === null ? this.#joining(workspace, thread.id, session) : (store.decided(workspace, run.id) ?? this.#join(workspace, thread.id, run, session));
    const model = question.model ?? (run ?? found.model).model;
    const decision = blockers()(workspace, thread.id, agent, model);
    const { reasons, reopens } = decision;
    const told = toldOf(decision, now());
    /** Keeps what became of the run once the gateway has answered. T3 Code can have said meanwhile how it ended. */
    const settle = (verdict: Verdict): TurnAnswer => {
      if (run === null || before?.decision === "refused" || store.decided(workspace, run.id)?.decision !== "refused") keep(verdict);
      const seen = this.#seen.get(keyOf(workspace, thread.id));
      if (seen !== undefined) this.#take([seen]);
      return answer(verdict.decision, decision);
    };
    /** Lets the run begin, also in the gateway. That can refuse it until it says that its conversation is off hold, and the hook does not wait for that for ever. */
    const admit = async (why: string | null): Promise<TurnAnswer> => {
      if (this.#holds.hasSession(session)) {
        const isClear = (await this.#holds.end(session)) && Date.now() < until;
        return settle({ decision: "admitted", why: why ?? (isClear ? null : STILL_ON_HOLD), clearSince: isClear ? Date.now() : null });
      }
      if (before?.decision !== "admitted" || before.clearSince === null) keep({ decision: "admitted", why, clearSince: Date.now() });
      return answer("admitted", decision);
    };

    if (before?.decision === "admitted") return admit(before.why);
    if (before?.decision === "paused" && reasons.length > 0) return answer("paused", decision);
    // A refusal that arrives ends its run, so the first one was lost or came too late. A hold stands, and needs no second one.
    if (before?.decision === "refused") return agent === "antigravity" ? admit("its refusal did not arrive") : answer("refused", decision);

    if (reasons.length === 0) {
      this.#claims.make({ workspace, thread: thread.id, run: run?.id ?? null, after: last?.id ?? null }, decision);
      return admit(null);
    }
    // It began before Broam was asked, or it is what Broam itself sent to go on with the thread.
    if (run?.hasWorked) return admit(BEGAN_UNSEEN);
    if (run !== null && last !== null && this.#isOwn(workspace, thread.id, run.message, last.id, decision.overrides) && ["refused", "paused"].includes(store.decided(workspace, last.id)?.decision ?? "")) return admit(null);

    if (Date.now() >= until) return admit("the decision came too late");
    const pool = reasons[0]!.pool;
    const waits: Waits = { pool, reasons, reopens, model, since: this.#waitsSince(workspace, thread.id) };
    if (agent === "antigravity") {
      if (run === null || run.isWake) {
        // Antigravity begins a turn that its own background work began again when a hook ends it.
        keep({ decision: "paused", waits });
        return answer("paused", decision);
      }
      keep({ decision: "refused", why: told.reason, waits });
      return answer("refused", decision);
    }
    const became = await this.#holds.ask({
      workspace, thread: thread.id, agent, session, clients: this.#clientsOf(workspace), model, pool, ...told,
      // Codex can compact its conversation before its hook asks. Claude Code sends requests between two turns, so nothing says since when it is quiet.
      quietSince: agent === "codex" ? Math.min(askedAt, run === null ? Infinity : this.#beganOf(workspace, thread.id, run)) : null,
      waitsUntil: until,
    });
    // Whether it came in time is not known when Broam stops here. It is found out after the restart, as after a crash.
    if (this.#stop.signal.aborted) return answer("admitted", decision);
    return settle(became === "held" ? { decision: "refused", waits } : { decision: "admitted", why: WHY[became] });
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
      const reads = running.map(({ id }) => server.read(id, signal));
      const has = (one: ThreadRead | null): boolean => one !== null && one.conversations.some(({ id }) => id === conversation);
      // Once it is found, no other thread has to answer.
      const found = await Promise.any(reads.map(async (one) => (has(await one) ? one : Promise.reject(new Error("It is another thread's."))))).catch(() => null);
      if (found !== null) return own(found) ? found : null;
      const read = await Promise.all(reads);
      const isUnknown = read.some((one) => one?.present != null && one.present.conversation === null);
      if (!isUnknown && Date.now() - began > APPEARS_WITHIN) return null;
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
  #keep(workspace: string, thread: string, run: Pick<Run, "id" | "began"> | null, asked: Pick<Unjoined, "session" | "askedAt">, { decision, why = null, clearSince = null, waits = null }: Verdict): void {
    const decided = { workspace, thread, decision, at: this.#parts.now(), why, clearSince };
    if (run === null) this.#unjoined.set(keyOf(workspace, thread), { ...decided, ...asked, waits });
    else this.#settle({ ...decided, run: run.id }, run.began, waits);
    if (decision === "admitted" && why !== null) this.#parts.log.bad("Turns", `A turn of the thread ${this.#seen.get(keyOf(workspace, thread))?.title ?? thread} went ahead: ${why}`);
  }

  /** Decides about a run. One that is refused or paused makes its thread wait after it, whatever that waited for before. */
  #settle(decided: Decided, began: Milliseconds, waits: Waits | null): void {
    const { workspace, thread, run } = decided;
    this.#parts.store.decide(decided, waits === null ? null : { workspace, thread, run, began, state: "waiting", ...waits });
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

  /** Gives such a decision to its run: the one that was in progress when the hook asked, or that began soon after. */
  #join(workspace: string, thread: string, run: Pick<Run, "id" | "began" | "endedAt">, session: string | null = null): Decided | null {
    const found = this.#joining(workspace, thread, session);
    if (found === null || (run.endedAt ?? Infinity) < found.askedAt || this.#beganOf(workspace, thread, run) > found.askedAt + JOINS_WITHIN) return null;
    this.#unjoined.delete(keyOf(workspace, thread));
    const { session: _, askedAt: __, waits, ...rest } = found;
    const decided = { ...rest, run: run.id };
    this.#settle(decided, run.began, waits);
    return decided;
  }

  /** When a run began: as T3 Code says, and no later than Broam saw it, because a server's clock can be ahead. */
  #beganOf(workspace: string, thread: string, { id, began }: Pick<Run, "id" | "began">): Milliseconds {
    const saw = this.#saw.get(keyOf(workspace, thread));
    return Math.min(began, saw?.run === id ? saw.at : Date.now());
  }

  #isOverrideMessage(workspace: string, thread: string, message: string, after: string, overrides: readonly ActiveOverride[]): boolean {
    const sent = this.#sent.get(keyOf(workspace, thread));
    return message.startsWith("broam:override:") && ((sent?.after === after && sent.message === message) || overrides.some(({ changeId }) => idsOfOverride(changeId, after).message === message));
  }

  #isOwn(workspace: string, thread: string, message: string, after: string, overrides: readonly ActiveOverride[]): boolean {
    return (["resume", "message"] as const).some((kind) => idsAfter(after, kind).message === message) || this.#isOverrideMessage(workspace, thread, message, after, overrides);
  }

  async #retireMove(number: number): Promise<void> {
    if (this.#parts.endMove === undefined) return;
    this.#endingMoves.add(number);
    try {
      await this.#parts.endMove(number, this.#parts.now());
    } finally {
      this.#endingMoves.delete(number);
    }
  }

  async #retireMovesOf(workspace: string, thread: string): Promise<void> {
    if (this.#parts.endMovesOf === undefined) return;
    const key = keyOf(workspace, thread);
    this.#endingThreads.add(key);
    try {
      await this.#parts.endMovesOf(workspace, thread, this.#parts.now());
    } finally {
      this.#endingThreads.delete(key);
    }
  }

  async #confirmMoveRan(move: StoredMove, ranAt: Seconds): Promise<void> {
    if (this.#parts.markMoveRan === undefined || move.ranAt !== null) return;
    await this.#parts.markMoveRan(move.number, ranAt);
  }

  /** Confirms any unconfirmed automatic move whose run is evidenced by this hook call or by a started run in `found.runs`. */
  async #confirmMovesFrom(workspace: string, thread: string, found: ThreadRead, activeRun: RunRead | null): Promise<void> {
    const unconfirmed = this.#parts.known.unconfirmedAutoMoves?.(workspace, thread) ?? [];
    for (const move of unconfirmed) {
      if (activeRun !== null && isMoveMessageOf(activeRun.message, move)) {
        await this.#confirmMoveRan(move, Math.floor(activeRun.began / 1000));
        continue;
      }
      const started = found.runs.find((one) => one.hasBegun && isMoveMessageOf(one.message, move));
      if (started !== undefined) await this.#confirmMoveRan(move, Math.floor(started.began / 1000));
    }
  }

  /** Settles an active move after a newer run appeared: confirms `ranAt` if the move's own run started, else ends it. */
  async #settleMoveFrom(move: StoredMove, found: ThreadRead | null): Promise<void> {
    if (found === null) return;
    const started = found.runs.find((one) => one.hasBegun && isMoveMessageOf(one.message, move));
    if (started !== undefined) await this.#confirmMoveRan(move, Math.floor(started.began / 1000));
    else if (found.present === null && found.last?.id !== move.heldRun) await this.#retireMove(move.number);
  }

  /** Reads a thread once when an unconfirmed automatic move has a newer run, so lost replies or restarts still report `moved`. */
  #checkAutoMoves({ workspace, id, active, latest, isGone }: ThreadSeen): void {
    if (isGone) return;
    const unconfirmed = this.#parts.known.unconfirmedAutoMoves?.(workspace, id) ?? [];
    for (const move of unconfirmed) {
      if (this.#checkingMoves.has(move.number)) continue;
      if (active === null && (latest === null || latest.id === move.heldRun)) continue;
      this.#checkingMoves.add(move.number);
      const check = async (): Promise<void> => {
        try {
          const found = await this.#parts.server(workspace)?.read(id, this.#patience());
          if (found !== undefined) await this.#settleMoveFrom(move, found);
        } finally {
          this.#checkingMoves.delete(move.number);
        }
      };
      this.#run(check(), "An automatic move is not checked");
    }
  }

  /** Records the models and message IDs that an admitted start allows for a thread, and reviews held threads at once. */
  recordStart(workspace: string, thread: string, models: readonly Model[], messageIds: readonly string[] = []): void {
    this.#parts.store.saveStart({ workspace, thread, models, messageIds, at: this.#parts.now() });
    this.review();
  }

  #clientsOf(workspace: string): readonly string[] {
    return this.#parts.known.workspaces().find(({ id }) => id === workspace)?.clients ?? [];
  }

  // T3 Code reports.

  /** Takes what a server says of its threads. `isWhole` is the list of all that are not archived, as it comes when Broam begins to follow the server. */
  heard(workspace: string, seen: readonly ThreadSeen[], isWhole = false, gone: readonly string[] = []): void {
    const leave = (id: string): void => {
      this.#run(this.#retireMovesOf(workspace, id), "A move of an archived thread does not end");
      const before = this.#seen.get(keyOf(workspace, id));
      if (before === undefined) return;
      this.#seen.set(keyOf(workspace, id), { ...before, isGone: true });
      this.#claims.follow({ ...before, isGone: true });
      this.#findAsking([{ ...before, isGone: true }], false);
    };
    if (isWhole) {
      const there = new Set(seen.map(({ id }) => id));
      for (const { workspace: of, id } of this.#seen.values()) if (of === workspace && !there.has(id)) leave(id);
      for (const move of this.#parts.known.activeMoves?.(workspace) ?? []) if (!there.has(move.thread)) this.#run(this.#retireMovesOf(workspace, move.thread), "A move of an archived thread does not end");
    }
    gone.forEach(leave);
    const changed = isWhole ? seen : seen.filter((one) => JSON.stringify(this.#seen.get(keyOf(workspace, one.id))) !== JSON.stringify(one));
    for (const one of changed) {
      if (one.isGone) this.#run(this.#retireMovesOf(workspace, one.id), "A move of an archived thread does not end");
      const key = keyOf(workspace, one.id);
      const run = one.active ?? one.latest?.id;
      if (run !== undefined && this.#saw.get(key)?.run !== run) this.#saw.set(key, { run, at: Date.now() });
      this.#seen.set(key, one);
      this.#met.delete(key);
      this.#claims.follow(one);
      this.#checkAutoMoves(one);
    }
    if (isWhole) {
      this.#listed.add(workspace);
      this.#claims.keepOnly(workspace, new Set(seen.map(({ id }) => id)));
    }
    if (changed.length > 0) this.#take(changed, isWhole);
    this.#findAsking(changed, isWhole);
    if (isWhole || gone.length > 0 || changed.some(({ isGone }) => isGone)) this.review();
  }

  #findAsking(threads: Iterable<ThreadSeen>, isWhole: boolean): void {
    for (const seen of threads) this.#run(this.#instances.heard(seen, isWhole), "Broam does not know whether a turn asked");
  }

  /** Whether each provider instance of a workspace asks before its turns. */
  instancesOf(workspace: string): InstanceSeen[] {
    return this.#instances.of(workspace);
  }

  /** The runs in progress that Broam currently keeps for a workspace. */
  runningOf(workspace: string): string[] {
    return this.#instances.runningOf(workspace);
  }

  /** Ends every hold of a workspace that is set to be measured only. */
  unhold(workspace: string): void {
    this.#run(this.#holds.endWorkspace(workspace), "A hold does not end");
  }

  /** Ends everything in memory for a workspace that was removed: its runs in progress, claims, held threads in view and holds in the gateway. */
  remove(workspace: string): void {
    this.heard(workspace, [], true);
    this.#claims.remove(workspace);
    this.#listed.delete(workspace);
    for (const map of [this.#seen, this.#met, this.#saw, this.#sent, this.#lookedBack, this.#unjoined, this.#toPlace, this.#left]) {
      for (const key of map.keys()) if (key.startsWith(`${workspace}\n`)) map.delete(key);
    }
    this.#goingOn.remove(workspace);
    this.#run(this.#holds.endWorkspace(workspace), "A hold does not end");
  }

  /** Forgets what was remembered in the turn store of a workspace that joined again after it had been removed. */
  forgetWorkspace(workspace: string): void {
    this.#parts.store.forgetWorkspace(workspace);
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

  #takeRunning(seen: ThreadSeen, active: string, isWhole: boolean, known: () => Blockers): void {
    const { workspace, id, latest } = seen;
    const agent = this.#agentOf(seen);
    // The list does not say when a run began behind which a message waits.
    const run = latest?.id === active ? latest : null;
    if (agent === null || this.#parts.store.decided(workspace, active) !== null || (run !== null && this.#join(workspace, id, run) !== null)) return;
    // It began while nothing blocked it or while Broam was away. Otherwise its hook is about to ask, or the gateway can have refused it.
    if (!isWhole && (run === null || this.#refusingHold(workspace, id, agent, run) !== undefined)) return;
    const decision = known()(workspace, id, agent, seen.model.model);
    if (!isWhole && decision.reasons.length > 0) return;
    this.#claims.make({ workspace, thread: id, run: active, after: null }, decision);
    this.#parts.store.decide({ workspace, thread: id, run: active, decision: "admitted", at: this.#parts.now(), why: isWhole ? BEGAN_UNSEEN : null, clearSince: isWhole ? null : Date.now() });
  }

  #takeOver(seen: ThreadSeen, run: Run, known: () => Blockers): void {
    const { workspace, id, model } = seen;
    const agent = this.#agentOf(seen);
    // The run that a hook asked for before it was there can have come and gone.
    if (this.#parts.store.decided(workspace, run.id) === null) this.#join(workspace, id, run);
    this.#judge(workspace, id, agent, run, () => known()(workspace, id, agent, model.model));
  }

  /**
   * Finds out whether Broam refused a run that is over. When it ended on a usage limit and a hold could have refused it,
   * it counts as refused. To go on after a limit of the provider's own costs one request, which that refuses again. Not to
   * go on after a refusal of Broam's leaves the thread standing.
   */
  #judge(workspace: string, thread: string, agent: CodingAgent | null, run: Run, blockers: () => Decision): void {
    const decided = this.#parts.store.decided(workspace, run.id);
    if (decided?.decision === "refused") {
      // Antigravity says what it was told, and any other limit is its provider's.
      if (run.limit === null || (decided.why !== null && !run.limit.message.includes(decided.why))) this.#settle({ ...decided, decision: "admitted", why: "it went on although it was refused" }, run.began, null);
    } else if (run.limit !== null) {
      const hold = this.#refusingHold(workspace, thread, agent, run);
      if (hold === undefined) return;
      const { reasons, reopens } = blockers();
      this.#settle(
        { workspace, thread, run: run.id, decision: "refused", at: this.#parts.now(), why: null, clearSince: null },
        run.began,
        { pool: reasons[0]?.pool ?? hold.pool, reasons, reopens, model: this.#seen.get(keyOf(workspace, thread))?.model.model ?? null, since: this.#waitsSince(workspace, thread) },
      );
    }
  }

  /**
   * The hold that can have refused a run, or `undefined`: one of its conversation that Broam had asked for before the
   * run ended, and did not know to be gone when it began. Where Broam knew the conversation to be off hold, as when it
   * answered the run's hook or went on with the thread itself, that is only one that it has asked for since.
   */
  #refusingHold(workspace: string, thread: string, agent: CodingAgent | null, run: Pick<Run, "id" | "began" | "endedAt">): Hold | undefined {
    const { store } = this.#parts;
    const sent = this.#sent.get(keyOf(workspace, thread));
    const clearSince = store.decided(workspace, run.id)?.clearSince ?? (sent !== undefined && sent.after !== run.id && sent.agent === agent ? sent.clearSince : null);
    return store
      .holdsOf(workspace, thread, clearSince ?? this.#beganOf(workspace, thread, run))
      .filter((hold) => hold.agent === agent && hold.askedAt <= (run.endedAt ?? Infinity) && hold.askedAt >= (clearSince ?? 0))
      .toSorted((one, other) => one.askedAt - other.askedAt)
      .at(-1);
  }

  /** Looks for a run that was refused and that Broam missed, when T3 Code holds messages in the queue and nobody knows why. Something else can have run before Broam heard of the server again. */
  #lookBack(seen: ThreadSeen): void {
    const { store } = this.#parts;
    const { workspace, id, latest, isQueueWaiting, isGone } = seen;
    const key = keyOf(workspace, id);
    if (!isQueueWaiting || isGone || !latest?.isOver || latest.isFailed || latest.isStopped || this.#lookedBack.get(key) === latest.id || store.wait(workspace, id) !== null || store.holdsOf(workspace, id, 0).length === 0) return;
    this.#lookedBack.set(key, latest.id);
    const look = async (): Promise<void> => {
      const server = this.#parts.server(workspace);
      const found = await server?.read(id, this.#patience());
      for (const run of found?.limited ?? []) {
        const { instance, model } = run;
        const agent = server!.agentOf(instance);
        this.#judge(workspace, id, agent, run, () => this.#parts.blockers()(workspace, id, agent, model));
      }
      const now = this.#seen.get(key);
      if (now !== undefined) this.#take([now]);
    };
    this.#run(look().catch((error: unknown) => {
      this.#lookedBack.delete(key);
      throw error;
    }), "A queue is not looked at");
  }

  #isLater(run: Run | null | undefined, { run: before, began }: Wait): run is Run {
    return run != null && run.id !== before && run.began > began;
  }

  /** What the latest run of a thread makes of what is remembered of it. */
  #follow({ workspace, id, latest, isQueueWaiting }: ThreadSeen): void {
    const { store } = this.#parts;
    const wait = store.wait(workspace, id);
    if (wait === null || latest === null) return;
    const isLater = this.#isLater(latest, wait);
    // T3 Code lets the queue follow what Broam sent.
    if (isLater && wait.state === "sent") return store.moveWait(wait, null);
    const now: Wait = isLater ? { ...wait, state: "passed" } : wait;
    // Behind a run that got through nothing is left to do once the queue is empty, and whoever stopped a run decides about it. One that failed can be T3 Code's own resume of a coding agent that needs a message.
    const isDone = now.state === "passed" && latest.isOver && (latest.isStopped || (!isQueueWaiting && (!latest.isFailed || latest.id === now.run)));
    if (isDone || now.state !== wait.state) store.moveWait(wait, isDone ? null : now);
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
      const decision = known(hold.workspace, hold.thread, hold.agent, hold.model);
      const isGone = this.#seen.get(keyOf(hold.workspace, hold.thread))?.isGone ?? false;
      if (decision.reasons.length === 0 || isGone) this.#run(this.#holds.end(hold.session), "A hold does not end");
      else this.#holds.tell(hold.session, toldOf(decision, this.#parts.now()), decision.reasons[0]!.pool);
    }
    for (const { seen, after } of this.held()) {
      if (after.state === "left") continue;
      const { model } = seen.model;
      const { reasons, reopens } = known(seen.workspace, seen.id, this.#agentOf(seen), model);
      // When it reopens can change while the reason stays, as with a loan, whose time is an estimate.
      const pool = reasons[0]?.pool;
      const isSame = pool === after.pool && reasonOf(reasons) === reasonOf(after.reasons) && reopens?.at === after.reopens?.at && reopens?.about === after.reopens?.about && model === after.model;
      if (pool !== undefined && !isSame) this.#parts.store.moveWait(after, { ...after, pool, reasons, reopens, model });
    }
    const knownWorkspaces = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    for (const move of this.#parts.known.activeMoves?.() ?? []) {
      if (!knownWorkspaces.has(move.workspace)) this.#run(this.#retireMove(move.number), "A move of a removed workspace does not end");
    }
    for (const seen of this.#seen.values()) {
      this.#lookBack(seen);
      this.#holdIdle(seen, () => known);
      this.#checkAutoMoves(seen);
    }
    this.#run(this.#goingOn.work(), "A held thread does not go on");
  }

  /** Sends the holds again, and tries once more to go on with what could not go on. It is called every five seconds. */
  async renew(): Promise<void> {
    // T3 Code says nothing when a run has been going for a minute.
    this.#run(this.#instances.tick(), "Broam does not know whether a turn asked");
    const isCurrent = this.#parts.isCurrent();
    this.#behind(isCurrent ? "" : "What Broam knows is too old to decide by. Until it has caught up, every turn goes ahead and no held thread goes on.");
    if (!isCurrent) return;
    this.#goingOn.again();
    // A reset can have come since anything was worked out.
    this.review();
    await this.#holds.send();
  }

  /** What loans depend on: every thread that is held, also one whose server is still to show it, and what runs have set aside. */
  going(): Going {
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    const held = this.held().flatMap(({ seen, agent, goesOn }): Held[] => (agent === null ? [] : [{ workspace: seen.workspace, thread: seen.id, provider: providerOf(agent), model: seen.model.model, goesOn: goesOn && this.#parts.isLimited(seen.workspace) }]));
    return {
      held: [...held, ...unseen(this.#parts.store.waits().filter(({ workspace, thread }) => joined.has(workspace) && !this.#listed.has(workspace) && !this.#seen.has(keyOf(workspace, thread))))],
      claims: this.claims().filter(({ workspace }) => joined.has(workspace)),
    };
  }

  /** What runs that go on a loan have set aside, each with whether its run is going on. Only T3 Code can show that, so it is not so for one that Broam sent and nobody has seen, nor while its server is gone. */
  claims(): GoingClaim[] {
    return this.#claims.live().map((claim) => ({ ...claim, isRunning: claim.run !== null && this.#parts.server(claim.workspace)?.isConnected === true && this.#seen.get(keyOf(claim.workspace, claim.thread))?.active === claim.run }));
  }

  forget(kept?: ReadonlySet<string>): void {
    this.#claims.forget();
    this.#parts.store.forget(this.#parts.now() - KEPT, kept);
  }

  /** Puts the conversation of a blocked and idle Codex thread on hold, because Codex can begin a turn without its hook. */
  #holdIdle(seen: ThreadSeen, blockers: () => Blockers): void {
    const { workspace, id, active, latest, isGone, model } = seen;
    const key = keyOf(workspace, id);
    if (isGone || active !== null || latest === null || !latest.isOver || this.#agentOf(seen) !== "codex" || !this.#parts.isCurrent() || !this.#parts.server(workspace)?.isConnected) return;
    if (latest.askedAt < (this.#parts.now() - IN_USE) * 1000 || this.#placing.has(key) || this.#toPlace.has(key)) return;
    const left = this.#left.get(key);
    if (left?.run === latest.id && Date.now() < left.until) return;
    if (this.#holds.all().some((hold) => hold.workspace === workspace && hold.thread === id && hold.agent === "codex")) return;
    // What Broam sent to go on after this run is about to begin.
    const wait = this.#parts.store.wait(workspace, id);
    if (wait?.state === "sent" && wait.run === latest.id) return;
    if (blockers()(workspace, id, "codex", model.model).reasons.length === 0) return;
    this.#toPlace.set(key, seen);
    this.#run(this.#place(workspace), "A conversation that waits is not on hold");
  }

  /** Puts those of a workspace on hold, a few at a time, so that a hook which reads its thread does not stand behind them all. Another workspace does not stand behind them either. */
  async #place(workspace: string): Promise<void> {
    const isHere = (seen: ThreadSeen): boolean => seen.workspace === workspace;
    while (this.#placing.values().filter(isHere).toArray().length < READERS) {
      const next = this.#toPlace.entries().find(([, seen]) => isHere(seen));
      if (next === undefined) return;
      const [key, seen] = next;
      this.#toPlace.delete(key);
      this.#placing.set(key, seen);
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
    const decision = this.#parts.blockers()(workspace, id, "codex", model.model);
    if (decision.reasons.length === 0) return;
    const session = sessionDigest("codex", last.conversation);
    const became = await this.#holds.ask({ workspace, thread: id, agent: "codex", session, clients: this.#clientsOf(workspace), model: model.model, pool: decision.reasons[0]!.pool, ...toldOf(decision, this.#parts.now()), quietSince, waitsUntil: null });
    // A turn has begun there, or the workspace/budget opened while asking for the hold.
    if (became !== "held") leave(BUSY_FOR);
    else if (this.#parts.blockers()(workspace, id, "codex", model.model).reasons.length === 0) this.#run(this.#holds.end(session), "A hold does not end");
  }

  /** The threads that have a run in progress now. */
  running(): { readonly workspace: string; readonly thread: string }[] {
    return [...this.#seen.values()].filter(({ isGone, active }) => !isGone && active !== null).map(({ workspace, id }) => ({ workspace, thread: id }));
  }

  /** The threads that are held, in the order in which that began: what they stopped at waits for the budget, or only their queue does. */
  held(): HeldThread[] {
    return this.#parts.store.waits().flatMap((after) => {
      const seen = this.#seen.get(keyOf(after.workspace, after.thread));
      if (seen === undefined || seen.isGone || seen.active !== null || !seen.latest?.isOver) return [];
      const { latest, isQueueWaiting } = seen;
      const isHeld = after.state === "passed" ? isQueueWaiting && !latest.isFailed && latest.id !== after.run : after.state !== "sent" && latest.id === after.run;
      return isHeld ? [{ seen, after, agent: this.#agentOf(seen), goesOn: this.#goingOn.goesOn(after) }] : [];
    });
  }
}
