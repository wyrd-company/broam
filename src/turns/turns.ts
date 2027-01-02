import { setTimeout as sleep } from "node:timers/promises";

import type { ActiveOverride } from "../allowances/overrides.ts";
import { UNASSIGNED } from "../budgets/division.ts";
import type { Held } from "../budgets/waiting.ts";
import type { TurnStartContext } from "../decisions/blockers.ts";
import type { Decision, NarrowedHolder } from "../decisions/decisions.ts";
import type { Going, GoingClaim } from "../decisions/standing.ts";
import type { BudgetId, CodingAgent, KnownProvider, PoolId, TurnAnswer, TurnEndAnswer, TurnEndRequest, TurnRequest } from "../interface/v0-2/http-api.generated.ts";
import { onChange, type Log } from "../log.ts";
import { MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { providerOf, sessionDigest } from "../sources/sessions.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { HoldStatus, Xolotl } from "../sources/xolotl.ts";
import type { KnownThread, Store, StoredMove, StoredNeed, Thread } from "../store/store.ts";
import { readObserved, recordRunsFromRead, type ObservedRead, type TurnStore } from "../store/turn-store.ts";
import type { WorkspacePicture } from "../workspaces/workspaces.ts";
import { Asking, type InstanceSeen } from "./asking.ts";
import { Claims } from "./claims.ts";
import { GoingOn, autoMoveHeldRunOf, continuationOf, idsAfter, idsOfOverride, isMoveMessageOf, type AutoMovePlan, type AutoTargetPick, type QuestionHeldRunOf, type RoomCheck, type Waiting } from "./going-on.ts";
import { Holds } from "./holds.ts";
import { ASK_END_REASON, askNote, needIdsFromMessage, parseNeedAnswer, type ParsedNeed } from "./need.ts";
import { classifyRunSpan, runOriginOf, type RunSpanContext } from "./origin.ts";
import { askedNumberOf, askedQuestion, displayWaitOf, gonePendingQuestion, goneQuestion, holdOf, hookEndsOwed, hookQuestionOf, isQuestionOwed, isQuestionSatisfied, owedQuestion, pendingPress, type ActiveHold } from "./question.ts";
import type { Decided, Hold, Milliseconds, Model, Question, Run, RunOrigin, RunRead, ThreadRead, ThreadSeen, Wait, Waits } from "./types.ts";
import { overrideNote, pauseNote, reasonOf, refusalOf, toldOf } from "./words.ts";

/** How long a hook waits at most, whatever it says. */
const HOOK_WAITS = 2000;
/** How much sooner than its hook Broam gives up: for the question to get here and be taken, and for the answer to get back. */
const ON_THE_WAY = 500;
/**
 * Margins for `asked_at_ms = arrival + min(waits-for, HOOK_WAITS) - ASKED_AT_TRANSIT_MARGIN`. With the hook's start as
 * 0, the hook waits `HOOK_WAITS` before the turn can send a request; the question arrives at `s + d` (`s` used before
 * sending, `d` on its way) and Xolotl's clock offset errs early by its reply transit `r`, so `asked_at_ms` lands at
 * `ASKED_AT_REPLY_MARGIN + d - r` after the hook's start:
 * - any request of the turn (from 2000 ms on) is after it for every question transit `d <= ASKED_AT_TRANSIT_MARGIN`;
 * - any earlier turn's request or dropped suggestion (before 0) is before it for every reply transit `r <= ASKED_AT_REPLY_MARGIN` (and more when `d > 0`).
 */
const ASKED_AT_REPLY_MARGIN = 500;
const ASKED_AT_TRANSIT_MARGIN = HOOK_WAITS - ASKED_AT_REPLY_MARGIN;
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
/** Short pause before one retry when an idle hold gets `busy`, in case the turn that just ended finished within the gateway answer's transit. */
const BUSY_RETRY = 500;
/** How long ago a thread can have run whose conversation is put on hold while it is idle: in this period or in the one before. */
const IN_USE = 2 * WEEK;
/** How long a question turn runs before Broam polls Xolotl with an immediate quiet-time hold so no further request begins after the in-flight one. */
const ASK_HOLD_AFTER = 15_000;
/** How often Broam polls Xolotl with an immediate quiet-time hold once `ASK_HOLD_AFTER` has elapsed. */
const ASK_HOLD_POLL = 200;
/** How long an unbegun start or pending Broam continuation holds its narrowed place before expiring. */
const BEGINS_WITHIN = 10 * MINUTE;
/** How long what was decided is kept. */
const KEPT = 5 * WEEK;

/** A matched pair of Broam's monotonic and wall clocks read together before waiting, used solely for monotonic hold timing and translating external dates onto the monotonic clock (separate from `readObserved`'s post-answer wall-clock timestamp). */
export interface ClockSample {
  readonly mono: Milliseconds;
  readonly wall: Milliseconds;
}

/** Brings an external wall-clock date onto Broam's monotonic clock using a `(wall, mono)` pair taken before waiting. */
const toMonoAt = (externalWall: Milliseconds, pair: ClockSample): Milliseconds => pair.mono - Math.max(0, pair.wall - externalWall);

const BEGIN: TurnAnswer = { action: "begin" };
const END: TurnEndAnswer = { action: "end" };
const BEGAN_UNSEEN = "it had begun before Broam saw it";
const STILL_ON_HOLD = "nothing blocks it, but Xolotl did not say that its conversation is off hold";
const WHY: Record<Exclude<HoldStatus, "held">, string> = {
  busy: "another turn of its conversation had begun",
  late: "Xolotl did not take up its hold in time",
};

export interface Parts {
  readonly store: TurnStore;
  /** What was written about threads and workspaces. It can be a little behind what a hook or a server showed. */
  readonly known: Pick<Store, "thread" | "threadOf" | "workspaces"> & Partial<Pick<Store, "activeMove" | "movesOf" | "latestNeed" | "needsOf" | "needs" | "removals" | "childCount" | "workTypes">>;
  /** Keeps whose a conversation is, and the thread itself when only its hook has shown it. */
  readonly meet: (workspace: string, id: string, session: string, thread: Thread | null) => void;
  readonly xolotl: Pick<Xolotl, "hold"> & Partial<Pick<Xolotl, "clock" | "offset" | "nowMonotonic">>;
  /** The T3 Code server of a workspace. */
  readonly server: (workspace: string) => (Pick<T3Code, "isConnected" | "read" | "goOn" | "resumeQueue" | "agentOf" | "instances"> & Partial<Pick<T3Code, "hasCatalog">>) | undefined;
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
  readonly endMovesOf?: (workspace: string, thread: string, endedAt: Seconds, upTo?: number) => Promise<number>;
  /** Records the run ID and start time of a need question off the hook's path (history/paying only). */
  readonly markNeedRun?: (number: number, askRun: string, askBeganAt: Seconds) => Promise<boolean>;
  /** Records the parsed bounded answer read from T3 Code once a question turn ends (display/paying only). */
  readonly recordNeedAnswer?: (number: number, askRun: string, askBeganAt: Seconds, answeredAt: Seconds, answer: ParsedNeed) => Promise<boolean>;
  /** Override of the 15-second delay before polling Xolotl for a Claude Code / Codex question turn's hold (for tests). */
  readonly askHoldAfter?: Milliseconds;
  /** Matches a run synchronously against an admitted start on the hook path. */
  readonly matchStart?: (workspace: string, thread: Pick<Thread, "id" | "parent">, run: Pick<RunRead, "id" | "began" | "message">, at?: Seconds) => TurnStartContext | null;
  /** Why a start's turn may not begin at all, because its ready work went to another workspace. `null` for the message says that T3 Code does not show the turn yet. */
  readonly takenFrom?: (workspace: string, thread: string, message: string | null) => string | null;
  /** Returns live reservation and pending label context for a run already matched to a start. */
  readonly startContext?: (workspace: string, thread: string, run: string) => TurnStartContext | null;
  /** Whether an unbegun admitted caller or delegated start expects its first run on this thread (so `#takeRunning` lets the hook decide it). */
  readonly hasUnbegunStart?: (workspace: string, thread: string, parent: string | null) => boolean;
  /** Notifies `Starts` of thread updates from T3 Code before turns act on them. */
  readonly startsHeard?: (workspace: string, seen: readonly ThreadSeen[], isWhole: boolean, gone: readonly string[]) => void;
  /** Begun weekly pools that a provider and model draw on (for narrowed-gate holder derivation). */
  readonly drawnPools?: (provider: KnownProvider, model: string | null) => readonly PoolId[];
  /** Present budget covering `(workspace, thread)` against the current division (for narrowed-gate holder derivation). */
  readonly budgetOf?: (workspace: string, thread: string) => BudgetId;
  /** Currently narrowed `(budget, pool)` pairs (used to hold narrowed gates while a joined, held workspace is catching up). */
  readonly narrowedGates?: () => readonly { readonly budget: BudgetId; readonly pool: PoolId }[];
  /** Whether a workspace's shell picture is `current`, `catching-up`, or `out-of-reach`. */
  readonly workspacePicture?: (workspace: string) => WorkspacePicture;
  /** Notifies `Starts` whenever a run ends or a narrowed place frees so waiting starts can be admitted at once. */
  readonly onRunEnded?: () => void;
  /** Notifies gate events whenever live loan claims change. */
  readonly onClaimsChanged?: () => void;
  readonly log: Log;
  readonly now: () => Seconds;
}
export type Blockers = (workspace: string, thread: string, agent: CodingAgent | null, model: string | null, start?: TurnStartContext) => Decision;

/** A thread that is held, with its canonical `holdOf` state and display record. */
export interface HeldThread extends Waiting {
  readonly hold: ActiveHold;
  /** `null` when Broam does not know the coding agent that it is set to. */
  readonly agent: CodingAgent | null;
  /** Whether Broam goes on with it by itself once its budget is open. */
  readonly goesOn: boolean;
}

/** A thread currently running a turn that Broam's own continuation IDs began after a hold. */
export interface ContinuedThread {
  readonly workspace: string;
  readonly thread: string;
  readonly after: Wait;
  readonly kind: "open" | "override";
  readonly at: Seconds;
}

/** Threads that wait (by stored wait or `owed` question), as far as Broam wrote that down, before their server has shown them again. */
export function unseen(waits: readonly Wait[], questions: readonly Question[] = []): Held[] {
  const waitKeys = new Set(waits.map(({ workspace, thread }) => keyOf(workspace, thread)));
  const fromWaits: Held[] = waits.flatMap(({ workspace, thread, state, pool, model }) => (state === "sent" ? [] : [{ workspace, thread, provider: pool.split("/")[0] as KnownProvider, model, goesOn: false }]));
  const fromOwed: Held[] = questions.flatMap((q) =>
    isQuestionOwed(q) && q.agent !== null && !waitKeys.has(keyOf(q.workspace, q.thread))
      ? [{ workspace: q.workspace, thread: q.thread, provider: providerOf(q.agent), model: q.model, goesOn: false }]
      : [],
  );
  return [...fromWaits, ...fromOwed];
}

/** A decision about a turn whose run T3 Code has not shown yet. */
type Unjoined = Omit<Decided, "run"> & { readonly waits: Waits | null; readonly session: string; readonly askedAt: Milliseconds; readonly askedMono: Milliseconds; readonly provider: KnownProvider | null; readonly isAutomation?: boolean };

/** Works something out when it is first needed, and only once. */
function once<Value>(work: () => Value): () => Value {
  let found: { readonly value: Value } | undefined;
  return () => (found ??= { value: work() }).value;
}

const keyOf = (workspace: string, thread: string): string => `${workspace}\n${thread}`;
const runKeyOf = (workspace: string, thread: string, run: string): string => `${workspace}\n${thread}\n${run}`;
const hasFreedHolder = (before: ReadonlySet<string>, after: ReadonlySet<string>): boolean => {
  for (const key of before) if (!after.has(key)) return true;
  return false;
};
/** What is decided of a run. */
type Verdict = Pick<Decided, "decision"> & { readonly why?: string | null; readonly clearSince?: Milliseconds | null; readonly waits?: Waits | null; readonly isAutomation?: boolean; readonly model?: string | null; readonly origin?: RunOrigin | null };

/** Decides about each run once, keeps the conversations of blocked threads on hold, and goes on with held threads when nothing blocks them. */
export class Turns {
  readonly #parts: Parts;
  readonly #holds: Holds;
  readonly #claims: Claims;
  readonly #goingOn: GoingOn;
  readonly #instances: Asking;
  readonly #seen = new Map<string, ThreadSeen>();
  /** In-memory origin cache for active/preparing runs whose thread detail was already read (cleaned on run end or workspace removal). */
  readonly #runOrigin = new Map<string, RunOrigin>();
  /** The workspaces whose server has given all of its threads since Broam started. */
  readonly #listed = new Set<string>();
  /** The threads that a hook has shown before their server did. */
  readonly #met = new Map<string, Thread>();
  /** When Broam first saw the latest run of each thread, on both wall and monotonic clocks. */
  readonly #saw = new Map<string, { readonly run: string; readonly at: Milliseconds; readonly mono: Milliseconds }>();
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
  readonly #left = new Map<string, { readonly run: string; readonly until: Milliseconds; readonly retried?: boolean }>();
  readonly #stop = new AbortController();
  readonly #work = new Set<Promise<unknown>>();
  /** Need question numbers whose T3 Code reply read is currently in flight. */
  readonly #readingNeed = new Set<number>();
  /** One shared timer polling `asked` question rows older than 15 seconds, and its scheduled fire time on the monotonic clock. */
  #boundTimer: ReturnType<typeof setTimeout> | null = null;
  #boundAt: Milliseconds = Infinity;
  /** Monotonic start of each active `asked` row's 15-second bound, seeded once from `boundFrom` after restart. */
  readonly #boundMono = new Map<string, { readonly run: string; readonly from: Milliseconds }>();
  /** Conversations with a bound-hold request currently in flight (at most one per conversation per round). */
  readonly #bounding = new Set<string>();
  /** Latest `(questionNumber:runId)` already checked against T3 Code for ending an `owed` question. */
  readonly #checkedOwed = new Map<string, string>();
  /** Confirmed continuation kind for the active run following a `state: "sent"` wait (rebuilt from T3 Code after restart). */
  readonly #continued = new Map<string, { readonly run: string; readonly kind: "open" | "override" | null; readonly at: Seconds }>();
  /** Threads whose active run is currently being checked against T3 Code for `continued`. */
  readonly #checkingContinued = new Set<string>();
  /** Shell-sighted runs currently being read from T3 Code so `classifyRunSpan` can see their message ID. */
  readonly #inspectingSpans = new Set<string>();
  /** Threads currently being inspected via a T3 Code thread detail read (claims, run origins, pending sends, or deleted/archived runs). */
  readonly #inspectingThreads = new Set<string>();
  readonly #inspectThreadsAgain = new Set<string>();
  /** What was said to be wrong, so that it is said once. */
  readonly #said = new Set<string>();
  readonly #behind: (text: string) => void;

  constructor(parts: Parts) {
    this.#parts = parts;
    this.#behind = onChange((text) => parts.log.bad("Turns", text));
    this.#instances = new Asking({ store: parts.store, server: parts.server, read: async (workspace, id) => (await parts.server(workspace)?.read(id, this.#patience())) ?? null });
    this.#holds = new Holds(parts.store, parts.xolotl);
    this.#claims = new Claims(parts);
    const { endMove, ...goingParts } = parts;
    this.#goingOn = new GoingOn({
      ...goingParts,
      ...(endMove === undefined ? {} : { endMove: (number, endedAt) => this.#run(endMove(number, endedAt), "A move does not end") }),
      holds: this.#holds,
      claims: this.#claims,
      onPendingSendDropped: () => {
        this.#parts.onRunEnded?.();
        this.review(true);
      },
      sends: ({ workspace, thread, run }, clearSince, message, agent) => void this.#sent.set(keyOf(workspace, thread), { after: run, clearSince, message, agent }),
      shown: (workspace, thread) => this.#seen.get(keyOf(workspace, thread)),
      stop: this.#stop.signal,
      wrong: (text) => this.#wrong(text),
    });
    this.#syncAskBound();
  }

  #wrong(text: string): void {
    if (this.#stop.signal.aborted || this.#said.has(text)) return;
    this.#said.add(text);
    this.#parts.log.bad("Turns", text);
  }

  /** Stops, and waits for what is under way. */
  async stop(): Promise<void> {
    this.#stop.abort();
    this.#clearBoundTimer();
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

  /** Broam's monotonic clock in milliseconds, shared with `Holds` and `Xolotl` so hook arrivals, deadlines, quiet points and offsets use one clock. */
  nowMonotonic(): Milliseconds {
    return this.#mono();
  }

  /** Matched pre-wait `(mono, wall)` clock pair taken at arrival for monotonic hold timing and external-date conversion (never mixed with `readObserved`'s post-answer wall seconds). */
  clock(): ClockSample {
    return { mono: this.#mono(), wall: Date.now() };
  }

  #mono(): Milliseconds {
    return this.#parts.xolotl.nowMonotonic?.() ?? Date.now();
  }

  // A hook asks.

  /** Whether a turn may begin. `arrived` is a `(mono, wall)` clock pair taken at arrival (or a monotonic ms reading). It answers before the hook stops waiting, and lets the turn begin when it is not decided by then. */
  async begin(workspace: string, question: TurnRequest, arrived: Milliseconds | ClockSample = this.clock()): Promise<TurnAnswer> {
    if (question.trial === true) {
      this.#instances.setUp(workspace);
      return BEGIN;
    }
    const arrival: ClockSample = typeof arrived === "number" ? { mono: arrived, wall: Date.now() } : arrived;
    const { "coding-agent": agent, conversation, "root-conversation": root = conversation, thread } = question;
    const session = sessionDigest(agent, conversation);
    const shown = this.#seen.get(keyOf(workspace, thread ?? this.#parts.known.threadOf(workspace, session) ?? ""));
    this.#instances.asked(workspace, agent, shown !== undefined && this.#agentOf(shown) === agent ? shown.model.instance : null, arrival.wall);
    if (root !== conversation) {
      // A subagent's use is its thread's, and it is never refused.
      if (thread !== undefined) this.#parts.meet(workspace, thread, session, null);
      return BEGIN;
    }
    const waits = Math.min(question["waits-for"], HOOK_WAITS);
    const until = arrival.mono + waits - ON_THE_WAY;
    if (!this.#parts.isLimited(workspace) || !this.#parts.isCurrent()) {
      if (this.#holds.hasSession(session)) {
        await Promise.race([this.#holds.end(session), sleep(Math.max(0, Math.ceil(until - this.#mono())), undefined, { ref: false })]);
      }
      return BEGIN;
    }
    // The hook says how long it waits and not until when. Its clock could be ahead, and a hold be taken up after it has let its turn go.
    let asked = this.#asking.get(session);
    if (asked === undefined || asked.until < this.#mono()) {
      asked = { until, answer: this.#decide(workspace, question, session, arrival, until) };
      this.#asking.set(session, asked);
      const own = asked;
      // Broam does not close its store under a question.
      const decided = own.answer.catch(() => undefined).finally(() => this.#work.delete(decided));
      this.#work.add(decided);
      void own.answer.finally(() => this.#asking.get(session) === own && this.#asking.delete(session)).catch(() => undefined);
    }
    return Promise.race([asked.answer, sleep(Math.max(0, Math.ceil(until - this.#mono())), BEGIN, { ref: false })]);
  }

  async #decide(workspace: string, question: TurnRequest, session: string, arrival: ClockSample, until: Milliseconds): Promise<TurnAnswer> {
    const { mono: askedMono, wall: wallAskedAt } = arrival;
    const { store, blockers, now } = this.#parts;
    const { "coding-agent": agent } = question;
    /** Turns what became of the turn into the hook's answer. Every admitted turn gets the current override note when an override covers it; only a paused wake keeps its pause note; an estimate turn gets its ask note. */
    const answer = (outcome: Decided["decision"], decision: Decision, noteForAsk?: string, at: Seconds = now()): TurnAnswer => {
      if (outcome === "asked") return { action: "begin", note: noteForAsk ?? askNote(0) };
      if (outcome === "paused") return { action: "begin", note: pauseNote(decision) };
      if (outcome === "refused") return agent === "antigravity" ? { action: "refuse", refusal: refusalOf(toldOf(decision, at), at) } : BEGIN;
      return decision.overrides.length === 0 ? BEGIN : { action: "begin", note: overrideNote(decision.overrides) };
    };
    /** Refuses a turn for good. Its thread waits for nothing afterwards, so Broam never goes on with it, and what a person sends there is a turn like any other. */
    const refuse = async (thread: string, run: RunRead | null, model: string | null, reason: string): Promise<TurnAnswer> => {
      const at = now();
      const told = { reason, reopensAt: at };
      const keep = (verdict: Verdict): void => this.#keep(workspace, thread, run, { session, askedAt: wallAskedAt, askedMono, provider: providerOf(agent) }, { ...verdict, isAutomation: true, model, origin: "automation" }, now());
      if (agent === "antigravity") {
        keep({ decision: "refused", why: reason });
        return { action: "refuse", refusal: refusalOf(told, at) };
      }
      const became = await this.#holds.ask({
        workspace, thread, agent, session, clients: this.#clientsOf(workspace), model, pool: `${providerOf(agent)}/7d`, ...told, isAutomation: true, isForGood: true,
        quietSince: agent === "codex" ? this.#beganMonoOf(workspace, thread, run, arrival) : null,
        waitsUntil: until,
        hookAskedAt: askedMono + Math.min(question["waits-for"], HOOK_WAITS) - ASKED_AT_TRANSIT_MARGIN,
      });
      // T3 Code can have said meanwhile that it was refused all the same.
      const isRefused = became === "held" || (run !== null && store.decided(workspace, run.id)?.decision === "refused");
      if (!this.#stop.signal.aborted) keep(isRefused ? { decision: "refused" } : { decision: "admitted", why: WHY[became] });
      return BEGIN;
    };
    /** Why the present turn may not begin at all. A turn that goes on with one without a new message is refused with it. */
    const takenFrom = ({ thread, present, runs }: ThreadRead): string | null => {
      if (present === null) return this.#parts.takenFrom?.(workspace, thread.id, null) ?? null;
      for (let one: RunRead | undefined = present; one !== undefined; one = runs.find(({ id }) => id === one!.continues)) {
        const reason = this.#parts.takenFrom?.(workspace, thread.id, one.message) ?? null;
        if (reason !== null) return reason;
      }
      return null;
    };
    const alreadyLate = this.#mono() >= until;
    let observed: ObservedRead | undefined;
    try {
      observed = await readObserved(() => this.#find(workspace, question, session, AbortSignal.timeout(Math.max(1, Math.ceil(until - this.#mono())))), now);
    } catch (error) {
      const thread = question.thread ?? this.#parts.known.threadOf(workspace, session);
      const why = alreadyLate ? "the decision came too late" : `T3 Code did not say which run it was (${(error as Error).message})`;
      if (thread === null) {
        this.#parts.log.bad("Turns", `A turn went ahead: ${this.#mono() >= until ? "the decision came too late" : why}`);
        return BEGIN;
      }
      const seen = this.#seen.get(keyOf(workspace, thread));
      const decision = blockers()(workspace, thread, agent, question.model ?? seen?.model.model ?? null);
      const { reasons } = decision;
      this.#claims.make({ workspace, thread, run: seen?.active ?? null, after: seen?.latest?.id ?? null }, decision);
      if (Object.keys(decision.loans).length > 0) this.#parts.onClaimsChanged?.();
      const isClear = !this.#holds.hasSession(session);
      this.#keep(workspace, thread, null, { session, askedAt: wallAskedAt, askedMono, provider: providerOf(agent) }, { decision: "admitted", why: reasons.length > 0 ? why : isClear ? null : STILL_ON_HOLD, clearSince: isClear ? Date.now() : null });
      this.#retirePendingQuestion(workspace, thread);
      return answer("admitted", decision);
    }
    // `arrival` (pre-wait mono/wall pair) drives monotonic deadlines and Xolotl hold times; `observedAt` (post-answer wall seconds from `readObserved`) dates `run_span`, reservations, stored decisions, and display.
    if (observed === undefined || observed.found === null) return BEGIN;
    const { found, at: observedAt } = observed;
    const { thread, present: run, last } = found;
    this.#meet(found, session);
    const questionHeldRun = this.#questionHeldRunOf(workspace, thread.id);
    const readUpdates = store.transaction(() => {
      const endedAny = recordRunsFromRead(store, workspace, found, observedAt, null, {
        skipBeginRunId: run?.id ?? null,
        providerOf: (instance) => this.#providerOfInstance(workspace, instance),
        presses: this.#needPressesOf(workspace, thread.id),
        questionHeldRun,
      });
      const claimChanged = this.#claims.followRead(workspace, thread.id, found, observedAt);
      return { endedAny, claimChanged };
    });
    if (readUpdates.endedAny) this.#parts.onRunEnded?.();
    if (readUpdates.claimChanged) this.#parts.onClaimsChanged?.();
    // Record that an automatic move's run was seen off the hook's path so a slow or failed write never delays admission.
    const movedFrom = run === null ? null : autoMoveHeldRunOf(run.message);
    if (movedFrom !== null && this.#parts.markMoveRan !== undefined) {
      const move = this.#parts.known.activeMove?.(workspace, thread.id, movedFrom) ?? null;
      if (move !== null && move.kind === "auto" && move.ranAt === null) {
        this.#run(this.#parts.markMoveRan(move.number, Math.floor(run!.began / 1000)), "An automatic move is not recorded");
      }
    }
    if (run !== null && askedNumberOf(run.message) !== null && this.#parts.markMoveRan !== undefined) {
      const sentWait = store.wait(workspace, thread.id);
      const move = sentWait === null ? null : (this.#parts.known.activeMove?.(workspace, thread.id, sentWait.run) ?? null);
      if (move !== null && move.kind === "auto" && move.ranAt === null && move.to.instance === run.instance && move.to.model === run.model) {
        this.#run(this.#parts.markMoveRan(move.number, Math.floor(run.began / 1000)), "An automatic move is not recorded");
      }
    }
    // A hook that asked before its run was there can have been for one that has ended since.
    if (last !== null && store.decided(workspace, last.id) === null) this.#join(workspace, thread.id, last, session, observedAt);
    const keep = (verdict: Verdict, at?: Seconds): void => this.#keep(workspace, thread.id, run, { session, askedAt: wallAskedAt, askedMono, provider: providerOf(agent) }, verdict, at);
    const before = run === null ? this.#joining(workspace, thread.id, session) : (store.decided(workspace, run.id) ?? this.#join(workspace, thread.id, run, session, observedAt));
    const model = question.model ?? (run ?? found.model).model;
    // It comes before what was decided earlier, because a turn that the list showed first was only taken to be admitted.
    const taken = run?.hasWorked || (run === null && last !== null) ? null : takenFrom(found);
    if (taken !== null) return refuse(thread.id, run, model, taken);
    const startContext = run === null ? null : (this.#parts.matchStart?.(workspace, thread, run, observedAt) ?? null);
    const starts = store.startsOfThread(workspace, thread.id);
    const pendingMessages = new Set(store.pendingSendsOfThread(workspace, thread.id).map(({ messageId }) => messageId));
    const spanKind = run === null ? null : classifyRunSpan(run, this.#spanContext(workspace, thread.id)).kind;
    // Ruling 3: only what is known to be automation is narrowed. When the hook arrives before T3 Code shows its run,
    // pass the narrowed gate like a person's; as soon as the run shows as automation, it counts for the place.
    const isAutomation =
      startContext !== null ||
      (run !== null && (pendingMessages.has(run.message) || runOriginOf(found.runs, run.id, starts, questionHeldRun, spanKind!) === "automation"));
    const knownOrigin: RunOrigin | null = run === null ? null : (isAutomation ? "automation" : "person");
    if (run !== null) {
      const rKey = runKeyOf(workspace, thread.id, run.id);
      const prevOrigin = store.runSpan(workspace, thread.id, run.id)?.origin ?? this.#runOrigin.get(rKey) ?? null;
      this.#runOrigin.set(rKey, knownOrigin!);
      if (prevOrigin === null && knownOrigin === "person" && this.#seen.get(keyOf(workspace, thread.id))?.active === run.id) {
        this.#parts.onRunEnded?.();
        this.review(true);
      }
    }
    const turnContext: TurnStartContext | undefined =
      startContext !== null
        ? { ...startContext, isAutomation: true, ...(run === null ? {} : { run: run.id, messageId: run.message }) }
        : isAutomation && run !== null
          ? { isAutomation: true, run: run.id, messageId: run.message }
          : undefined;
    const decision = blockers()(workspace, thread.id, agent, model, turnContext);
    /** Persists an admitted run's span metadata (and drops any matching pending send) when needed before or without `keep`. */
    const persistSpanNow = (): void => {
      if (run === null) return;
      store.transaction(() => {
        const classified = classifyRunSpan(run, this.#spanContext(workspace, thread.id));
        store.recordRunBegan(workspace, thread.id, run.id, observedAt, {
          provider: providerOf(agent),
          model,
          origin: knownOrigin,
          ...classified,
          needAdmittedAt: null,
          beganMs: run.began,
        });
        store.deletePendingSend(workspace, thread.id, run.message);
      });
    };
    const { reasons, reopens } = decision;
    const told = toldOf(decision, observedAt);
    if (run !== null) {
      const sentWait = store.wait(workspace, thread.id);
      if (sentWait !== null && sentWait.state === "sent" && run.id !== sentWait.run && run.began > sentWait.began) {
        this.#continued.set(keyOf(workspace, thread.id), { run: run.id, kind: this.#continuationKind(workspace, thread.id, sentWait, run, decision), at: Math.floor(run.began / 1000) });
      }
    }

    // Advance the thread's single authoritative question row synchronously before making any decision.
    let qRow = store.question(workspace, thread.id);
    if (qRow?.state === "asked" && run !== null && run.id !== qRow.run) {
      qRow = owedQuestion(qRow);
      store.saveQuestion(qRow);
      if (qRow.run !== null) this.#readNeedAnswer(workspace, thread.id, qRow.run, qRow.number);
    }
    if (qRow?.state === "owed") {
      const starts = store.startsOfThread(workspace, thread.id);
      if (isQuestionSatisfied(qRow, found.runs, starts) || hookEndsOwed(qRow, run, starts, startContext !== null)) {
        qRow = goneQuestion(qRow);
        store.saveQuestion(qRow);
      }
    }

    const noteOfAsk = (): string => askNote(this.#childCount(workspace, thread.id), this.#parts.known.workTypes?.() ?? []);
    /** Keeps what became of the run once the gateway has answered. T3 Code can have said meanwhile how it ended. */
    const settle = (verdict: Verdict, askText?: string, at?: Seconds): TurnAnswer => {
      if (run === null || before?.decision === "refused" || store.decided(workspace, run.id)?.decision !== "refused") keep(verdict, at);
      if (verdict.decision === "admitted") this.#retirePendingQuestion(workspace, thread.id);
      const seen = this.#seen.get(keyOf(workspace, thread.id));
      if (seen !== undefined) this.#take([seen]);
      return answer(verdict.decision, decision, askText, at);
    };
    /** Lets the run begin, also in the gateway. That can refuse it until it says that its conversation is off hold, and the hook does not wait for that for ever. */
    const admit = async (why: string | null): Promise<TurnAnswer> => {
      if (this.#holds.hasSession(session)) {
        // An untracked automated run (neither a start nor a pending send) claims its narrowed place before awaiting Xolotl; starts, pending sends, and person runs date `run_span` at post-`holds.end` `settledAt`.
        if (run !== null && isAutomation && startContext === null && !pendingMessages.has(run.message)) persistSpanNow();
        const isClear = (await this.#holds.end(session)) && this.#mono() < until;
        const settledAt = now();
        return settle({ decision: "admitted", why: why ?? (isClear ? null : STILL_ON_HOLD), clearSince: isClear ? Date.now() : null, model, origin: knownOrigin }, undefined, settledAt);
      }
      if (before?.decision !== "admitted" || before.clearSince === null) keep({ decision: "admitted", why, clearSince: Date.now(), model, origin: knownOrigin }, observedAt);
      else persistSpanNow();
      this.#retirePendingQuestion(workspace, thread.id);
      return answer("admitted", decision, undefined, observedAt);
    };
    /** Admits one turn solely to answer what the thread needs, writing its `asked` row synchronously in `TurnStore`. */
    const admitAsk = async (press: StoredNeed): Promise<TurnAnswer> => {
      const priorWait = store.wait(workspace, thread.id);
      const pool = reasons[0]?.pool ?? priorWait?.pool ?? `${providerOf(agent)}/7d`;
      const makeWaits = (at: Seconds): Waits => ({
        pool,
        reasons: reasons.length > 0 ? reasons : (priorWait?.reasons ?? []),
        reopens: reasons.length > 0 ? reopens : (priorWait?.reopens ?? null),
        model,
        since: priorWait?.since ?? at,
      });
      const askText = noteOfAsk();
      if (run !== null) {
        const started = this.clock();
        store.transaction(() => {
          store.saveQuestion(askedQuestion(press, run, { agent, session, model, boundFrom: started.wall }));
          const classified = classifyRunSpan(run, this.#spanContext(workspace, thread.id));
          store.recordRunBegan(workspace, thread.id, run.id, observedAt, {
            provider: providerOf(agent),
            model,
            origin: "person",
            ...classified,
            needAdmittedAt: observedAt,
            beganMs: run.began,
          });
        });
        this.#boundMono.set(keyOf(workspace, thread.id), { run: run.id, from: started.mono });
        if (this.#parts.markNeedRun !== undefined) {
          this.#run(this.#parts.markNeedRun(press.number, run.id, Math.floor(run.began / 1000)), "A question run is not recorded");
        }
      }
      if (this.#holds.hasSession(session)) {
        const isClear = (await this.#holds.end(session)) && this.#mono() < until;
        const settledAt = now();
        const out = settle({ decision: "asked", clearSince: isClear ? Date.now() : null, waits: makeWaits(settledAt), model, origin: "person" }, askText, settledAt);
        if (run !== null && store.question(workspace, thread.id)?.state === "asked" && store.question(workspace, thread.id)?.run === run.id) {
          const started = this.clock();
          store.saveQuestion(askedQuestion(press, run, { agent, session, model, boundFrom: started.wall }));
          this.#boundMono.set(keyOf(workspace, thread.id), { run: run.id, from: started.mono });
        }
        this.#syncAskBound();
        return out;
      }
      keep({ decision: "asked", clearSince: Date.now(), waits: makeWaits(observedAt), model, origin: "person" }, observedAt);
      this.#syncAskBound();
      return answer("asked", decision, askText, observedAt);
    };

    if (before?.decision === "admitted") return admit(before.why);
    // Repeated begin hook for the same `asked` run gets the exact same answer and touches neither hold nor timer.
    const latestPress = this.#parts.known.latestNeed?.(workspace, thread.id) ?? null;
    const removals = this.#parts.known.removals?.() ?? [];
    const hookQ = hookQuestionOf(latestPress, qRow, run, reasons, found.isGone, removals);
    if (hookQ?.kind === "repeat" || before?.decision === "asked") return answer("asked", decision, noteOfAsk(), observedAt);
    if (before?.decision === "paused" && reasons.length > 0) return answer("paused", decision, undefined, observedAt);
    // A refusal that arrives ends its run, so the first one was lost or came too late. A hold stands, and needs no second one.
    if (before?.decision === "refused") return agent === "antigravity" ? admit("its refusal did not arrive") : answer("refused", decision, undefined, observedAt);

    if (hookQ?.kind === "admit") return admitAsk(hookQ.press);

    if (reasons.length === 0) {
      this.#claims.make({ workspace, thread: thread.id, run: run?.id ?? null, after: last?.id ?? null }, decision, observedAt);
      if (Object.keys(decision.loans).length > 0) this.#parts.onClaimsChanged?.();
      return admit(null);
    }
    // It began before Broam was asked, or it is what Broam itself sent to go on with the thread.
    if (run?.hasWorked) return admit(BEGAN_UNSEEN);
    if (run !== null && last !== null && this.#isOwn(workspace, thread.id, run.message, last.id, decision.overrides) && ["refused", "paused"].includes(store.decided(workspace, last.id)?.decision ?? "")) return admit(null);

    if (this.#mono() >= until) return admit("the decision came too late");
    const pool = reasons[0]!.pool;
    if (agent === "antigravity") {
      const waits: Waits = { pool, reasons, reopens, model, since: this.#waitsSince(workspace, thread.id, observedAt) };
      if (run === null || run.isWake) {
        // Antigravity begins a turn that its own background work began again when a hook ends it.
        keep({ decision: "paused", waits, isAutomation, model, origin: knownOrigin }, observedAt);
        return answer("paused", decision, undefined, observedAt);
      }
      keep({ decision: "refused", why: told.reason, waits, isAutomation, model, origin: knownOrigin }, observedAt);
      return answer("refused", decision, undefined, observedAt);
    }
    const hookAskedAt = askedMono + Math.min(question["waits-for"], HOOK_WAITS) - ASKED_AT_TRANSIT_MARGIN;
    const became = await this.#holds.ask({
      workspace, thread: thread.id, agent, session, clients: this.#clientsOf(workspace), model, pool, ...told,
      ...(isAutomation ? { isAutomation: true } : {}),
      // Codex can compact its conversation before its hook asks. Claude Code sends requests between two turns, so nothing says since when it is quiet.
      quietSince: agent === "codex" ? this.#beganMonoOf(workspace, thread.id, run, arrival) : null,
      waitsUntil: until,
      hookAskedAt,
    });
    // Whether it came in time is not known when Broam stops here. It is found out after the restart, as after a crash.
    if (this.#stop.signal.aborted) return answer("admitted", decision);
    const heldAt = now();
    const waits: Waits = { pool, reasons, reopens, model, since: this.#waitsSince(workspace, thread.id, heldAt) };
    return settle(became === "held" ? { decision: "refused", waits, isAutomation, model, origin: knownOrigin } : { decision: "admitted", why: WHY[became], model, origin: knownOrigin }, undefined, heldAt);
  }

  /**
   * Decides how an estimate (`asked`) turn ends, so the thread is held behind its answer unless an override or reset
   * opened it meanwhile. Ordinary turns always get `{ action: "end" }`. `arrived` is on Broam's monotonic clock.
   */
  async end(workspace: string, request: TurnEndRequest, arrived: Milliseconds | ClockSample = this.clock()): Promise<TurnEndAnswer> {
    const { "coding-agent": agent, conversation, "root-conversation": root = conversation, thread } = request;
    if (root !== conversation || !this.#parts.isLimited(workspace) || !this.#parts.isCurrent()) return END;
    const arrivedMono = typeof arrived === "number" ? arrived : arrived.mono;
    const waits = Math.min(request["waits-for"], HOOK_WAITS);
    const until = arrivedMono + waits - ON_THE_WAY;
    if (this.#mono() >= until) return END;

    const { store, blockers, now } = this.#parts;
    const session = sessionDigest(agent, conversation);
    const knownThread = thread ?? this.#parts.known.threadOf(workspace, session);
    const seen = knownThread === null ? undefined : this.#seen.get(keyOf(workspace, knownThread));

    let threadId: string | null = null;
    let runId: string | null = null;
    let decided: Decided | null = null;
    let model: string | null = null;

    if (knownThread !== null && seen?.active != null) {
      const fast = store.decided(workspace, seen.active);
      if (fast?.decision === "asked") {
        threadId = knownThread;
        runId = seen.active;
        decided = fast;
        model = seen.model.model;
      }
    }
    let observedAt: Seconds | null = null;
    if (decided === null) {
      const observed = await readObserved(
        () => this.#find(
          workspace,
          { "coding-agent": agent, conversation, ...(thread === undefined ? {} : { thread }), "waits-for": request["waits-for"] },
          session,
          AbortSignal.timeout(Math.max(1, Math.ceil(until - this.#mono()))),
        ).catch(() => null),
        now,
      );
      if (observed === undefined || observed.found === null) return END;
      const { found, at } = observed;
      observedAt = at;
      const run = found.present ?? found.last;
      if (run === null) return END;
      threadId = found.thread.id;
      runId = run.id;
      model = run.model;
      decided = store.decided(workspace, run.id) ?? this.#join(workspace, threadId, run, session, at);
    }

    if (decided === null || decided.decision !== "asked" || decided.endActed === true || threadId === null || runId === null) return END;
    const decision = blockers()(workspace, threadId, agent, model);
    if (decision.reasons.length === 0 || this.#mono() >= until) return END;

    const at = observedAt ?? now();
    const told = toldOf(decision, at);
    if (agent === "antigravity") {
      store.markEndActed(workspace, runId);
      return { action: "refuse", refusal: refusalOf(told, at) };
    }
    // If the 15-second bounded waiting hold already stands for this conversation, keep it current and ask the agent to go on into it.
    if (this.#holds.all().some((hold) => hold.session === session && hold.isUp)) {
      this.#holds.tell(session, told, decision.reasons[0]!.pool);
      store.markEndActed(workspace, runId);
      return { action: "go-on", reason: ASK_END_REASON };
    }
    const hookAskedAt = arrivedMono + waits - ASKED_AT_TRANSIT_MARGIN;
    const became = await this.#holds.ask({
      workspace, thread: threadId, agent, session, clients: this.#clientsOf(workspace), model, pool: decision.reasons[0]!.pool, ...told,
      quietSince: null,
      waitsUntil: until,
      hookAskedAt,
    });
    if (this.#stop.signal.aborted || became !== "held") return END;
    store.markEndActed(workspace, runId);
    return { action: "go-on", reason: ASK_END_REASON };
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
    for (const began = this.#mono(); ; await sleep(AGAIN, undefined, { signal })) {
      const running = [...this.#seen.values()].filter((seen) => seen.workspace === workspace && seen.active !== null && server.agentOf(seen.model.instance) === "codex");
      const reads = running.map(({ id }) => server.read(id, signal));
      const has = (one: ThreadRead | null): boolean => one !== null && one.conversations.some(({ id }) => id === conversation);
      // Once it is found, no other thread has to answer.
      const found = await Promise.any(reads.map(async (one) => (has(await one) ? one : Promise.reject(new Error("It is another thread's."))))).catch(() => null);
      if (found !== null) return own(found) ? found : null;
      const read = await Promise.all(reads);
      const isUnknown = read.some((one) => one?.present != null && one.present.conversation === null);
      if (!isUnknown && this.#mono() - began > APPEARS_WITHIN) return null;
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
  #keep(workspace: string, thread: string, run: (Pick<Run, "id" | "began"> & Partial<Pick<RunRead, "message">>) | null, asked: Pick<Unjoined, "session" | "askedAt" | "askedMono" | "provider">, { decision, why = null, clearSince = null, waits = null, isAutomation = false, model = null, origin = null }: Verdict, at: Seconds = this.#parts.now()): void {
    const decided = { workspace, thread, decision, at, why, clearSince };
    if (run === null) this.#unjoined.set(keyOf(workspace, thread), { ...decided, ...asked, waits, ...(isAutomation ? { isAutomation: true } : {}) });
    else this.#settle({ ...decided, run: run.id }, run.began, waits, asked.provider, run.message ?? null, isAutomation, model, origin);
    if (decision === "admitted" && why !== null) this.#parts.log.bad("Turns", `A turn of the thread ${this.#seen.get(keyOf(workspace, thread))?.title ?? thread} went ahead: ${why}`);
  }

  /** Decides about a run. One that is refused, paused or asked makes its thread wait after it, whatever that waited for before. */
  #settle(decided: Decided, began: Milliseconds, waits: Waits | null, knownProvider?: KnownProvider | null, message: string | null = null, isAutomation = false, knownModel: string | null = null, knownOrigin: RunOrigin | null = null): void {
    const { workspace, thread, run } = decided;
    let freedPlace = false;
    this.#parts.store.transaction(() => {
      const wasActiveHolder =
        (decided.decision === "refused" || decided.decision === "paused") &&
        this.#seen.get(keyOf(workspace, thread))?.active === run &&
        (this.#parts.store.runSpan(workspace, thread, run)?.origin ?? this.#runOrigin.get(runKeyOf(workspace, thread, run)) ?? null) !== "person";
      this.#parts.store.decide(
        decided,
        waits === null
          ? null
          : {
              workspace,
              thread,
              run,
              began,
              state: "waiting",
              ...waits,
              ...(isAutomation ? { isAutomation: true } : {}),
            },
      );
      const droppedPending = message !== null && this.#parts.store.deletePendingSend(workspace, thread, message);
      if (decided.decision === "admitted" || decided.decision === "asked") {
        const seen = this.#seen.get(keyOf(workspace, thread));
        const agent = seen === undefined ? null : this.#agentOf(seen);
        const provider = knownProvider ?? (agent !== null ? providerOf(agent) : (seen === undefined ? null : this.#providerOfInstance(workspace, seen.model.instance)));
        const model = knownModel ?? seen?.model.model ?? null;
        const needAdmittedAt = decided.decision === "asked" ? decided.at : null;
        const origin: RunOrigin | null = decided.decision === "asked" ? "person" : (knownOrigin ?? (isAutomation ? "automation" : null));
        if (message !== null) {
          const classified = classifyRunSpan({ id: run, message }, this.#spanContext(workspace, thread));
          this.#parts.store.recordRunBegan(workspace, thread, run, decided.at, { provider, model, origin, ...classified, needAdmittedAt, beganMs: began });
        } else {
          this.#recordShellRunSpan(workspace, thread, { id: run, began }, decided.at, provider, needAdmittedAt);
        }
      } else if (droppedPending || wasActiveHolder) {
        freedPlace = true;
      }
      if (waits !== null && decided.decision !== "asked") this.#retirePendingQuestion(workspace, thread, run);
    });
    if (freedPlace) {
      this.#parts.onRunEnded?.();
      this.review(true);
    }
  }

  /** Since when a thread waits that is refused another run now. */
  #waitsSince(workspace: string, thread: string, at: Seconds = this.#parts.now()): Seconds {
    return this.#parts.store.wait(workspace, thread)?.since ?? at;
  }

  /** What was decided for a turn of this conversation whose run is not there yet. */
  #joining(workspace: string, thread: string, session: string | null): Unjoined | null {
    const decided = this.#unjoined.get(keyOf(workspace, thread));
    return decided !== undefined && this.#mono() - decided.askedMono < JOINS_WITHIN && (session === null || decided.session === session) ? decided : null;
  }

  /** Gives such a decision to its run: the one that was in progress when the hook asked, or that began soon after. */
  #join(workspace: string, thread: string, run: Pick<Run, "id" | "began" | "endedAt"> & Partial<Pick<RunRead, "message">>, session: string | null = null, at: Seconds = this.#parts.now()): Decided | null {
    const found = this.#joining(workspace, thread, session);
    if (found === null || (run.endedAt ?? Infinity) < found.askedAt || this.#beganOf(workspace, thread, run) > found.askedAt + JOINS_WITHIN) return null;
    this.#unjoined.delete(keyOf(workspace, thread));
    const { session: _, askedAt: __, askedMono: ___, provider, waits, isAutomation = false, ...rest } = found;
    const decided = { ...rest, at, run: run.id };
    this.#settle(decided, run.began, waits, provider, run.message ?? null, isAutomation);
    return decided;
  }

  /** When a run began: as T3 Code says, and no later than Broam saw it, because a server's clock can be ahead. */
  #beganOf(workspace: string, thread: string, { id, began }: Pick<Run, "id" | "began">): Milliseconds {
    const saw = this.#saw.get(keyOf(workspace, thread));
    return Math.min(began, saw?.run === id ? saw.at : Date.now());
  }

  /** When a Codex run began on Broam's monotonic clock, converted via the arrival clock pair and never later than Broam's monotonic sighting. */
  #beganMonoOf(workspace: string, thread: string, run: Pick<Run, "id" | "began"> | null, arrival: ClockSample): Milliseconds {
    if (run === null) return arrival.mono;
    const fromArrival = toMonoAt(run.began, arrival);
    const saw = this.#saw.get(keyOf(workspace, thread));
    return saw?.run === run.id ? Math.min(fromArrival, saw.mono) : fromArrival;
  }

  #isOverrideMessage(workspace: string, thread: string, message: string, after: string, overrides: readonly ActiveOverride[]): boolean {
    const sent = this.#sent.get(keyOf(workspace, thread));
    return message.startsWith("broam:override:") && ((sent?.after === after && sent.message === message) || overrides.some(({ changeId }) => idsOfOverride(changeId, after).message === message));
  }

  #isOwn(workspace: string, thread: string, message: string, after: string, overrides: readonly ActiveOverride[]): boolean {
    return (["resume", "message"] as const).some((kind) => idsAfter(after, kind).message === message) || this.#isOverrideMessage(workspace, thread, message, after, overrides);
  }

  /** Reads a thread once when a newer run appears after an unconfirmed automatic move, so lost replies or restarts still report `moved`. */
  #recordAutoMoveRan(workspace: string, id: string, move: StoredMove): void {
    const mark = this.#parts.markMoveRan;
    if (mark === undefined) return;
    this.#run(
      (async () => {
        const found = await this.#parts.server(workspace)?.read(id, this.#patience());
        const started = found?.runs.find(
          (one) =>
            one.hasBegun &&
            (isMoveMessageOf(one.message, move) || (askedNumberOf(one.message) !== null && one.instance === move.to.instance && one.model === move.to.model)),
        );
        if (started !== undefined) await mark(move.number, Math.floor(started.began / 1000));
      })(),
      "An automatic move is not recorded",
    );
  }

  /** Records the models and message IDs that an admitted start allows for a thread, and reviews held threads at once. */
  recordStart(workspace: string, thread: string, models: readonly Model[], messageIds: readonly string[] = []): void {
    this.#parts.store.saveStart({ workspace, thread, models, messageIds, at: this.#parts.now() });
    this.review();
  }

  #clientsOf(workspace: string): readonly string[] {
    return this.#parts.known.workspaces().find(({ id }) => id === workspace)?.clients ?? [];
  }

  #childCount(workspace: string, thread: string): number {
    const knownCount = this.#parts.known.childCount?.(workspace, thread) ?? 0;
    const seenIds = new Set<string>();
    for (const one of this.#seen.values()) if (one.workspace === workspace && one.parent === thread) seenIds.add(one.id);
    return Math.max(knownCount, seenIds.size);
  }

  #needPressesOf(workspace: string, thread: string): readonly StoredNeed[] {
    if (this.#parts.known.needsOf !== undefined) return this.#parts.known.needsOf(workspace, thread);
    if (this.#parts.known.needs !== undefined) return this.#parts.known.needs().filter((one) => one.workspace === workspace && one.thread === thread);
    const latest = this.#parts.known.latestNeed?.(workspace, thread) ?? null;
    return latest === null ? [] : [latest];
  }

  #spanContext(workspace: string, thread: string): RunSpanContext {
    return {
      question: this.#parts.store.question(workspace, thread),
      presses: this.#needPressesOf(workspace, thread),
      starts: this.#parts.store.startsOfThread(workspace, thread),
    };
  }

  #questionHeldRunOf(workspace: string, thread: string): QuestionHeldRunOf {
    return (number: number): string | null => {
      const row = this.#parts.store.question(workspace, thread);
      if (row !== null && row.number === number) return row.heldRun;
      const press = this.#parts.known.latestNeed?.(workspace, thread) ?? null;
      if (press !== null && press.number === number) return press.heldRun;
      return this.#needPressesOf(workspace, thread).find((one) => one.number === number)?.heldRun ?? null;
    };
  }

  /**
   * Narrowed-gate holder keys currently attributable to `(workspace, thread)` in `Turns` (active non-person run,
   * unended automated `run_span`, or unexpired `pending_send`). Comparing before/after detects any freed place.
   */
  #threadHolderKeys(workspace: string, thread: string): Set<string> {
    const { store } = this.#parts;
    const keys = new Set<string>();
    const seen = this.#seen.get(keyOf(workspace, thread));
    if (seen !== undefined && !seen.isGone && seen.active !== null) {
      const decided = store.decided(workspace, seen.active);
      if (decided?.decision !== "refused" && decided?.decision !== "paused") {
        const origin = store.runSpan(workspace, thread, seen.active)?.origin ?? this.#runOrigin.get(runKeyOf(workspace, thread, seen.active)) ?? null;
        if (origin !== "person") keys.add(`run:${seen.active}`);
      }
    }
    for (const run of store.unendedRunSpansOfThread(workspace, thread)) {
      const span = store.runSpan(workspace, thread, run);
      if (span === null || span.refusedAt !== null || span.origin !== "automation") continue;
      const decided = store.decided(workspace, run);
      if (decided?.decision !== "refused" && decided?.decision !== "paused") keys.add(`run:${run}`);
    }
    const cutoff = this.#parts.now() - BEGINS_WITHIN;
    for (const pending of store.pendingSendsOfThread(workspace, thread)) {
      if (pending.at > cutoff) keys.add(`pending:${pending.messageId}`);
    }
    return keys;
  }

  /** Updates the in-memory run-origin cache from a fresh T3 Code thread detail read, pruning runs that have ended. */
  #cacheReadOrigins(workspace: string, found: ThreadRead): void {
    const thread = found.thread.id;
    const spanContext = this.#spanContext(workspace, thread);
    const pendingMessages = new Set(this.#parts.store.pendingSendsOfThread(workspace, thread).map(({ messageId }) => messageId));
    const questionHeldRun = this.#questionHeldRunOf(workspace, thread);
    for (const one of found.runs) {
      const rKey = runKeyOf(workspace, thread, one.id);
      if (one.isOver) {
        this.#runOrigin.delete(rKey);
      } else {
        const { kind } = classifyRunSpan(one, spanContext);
        const origin: RunOrigin =
          pendingMessages.has(one.message)
            ? "automation"
            : runOriginOf(found.runs, one.id, spanContext.starts ?? [], questionHeldRun, kind);
        this.#runOrigin.set(rKey, origin);
      }
    }
  }

  /**
   * Records a run span from a shell-only sighting (`ThreadSeen`, which lacks `run.message`) through `classifyRunSpan`
   * only when the message ID cannot change its classification (already linked to `question.run` or a `start.runId`, or
   * no pending press and no unbegun start exist on the thread). Otherwise reads the thread from T3 Code so
   * `classifyRunSpan` classifies the run directly from its message ID.
   */
  #recordShellRunSpan(
    workspace: string,
    thread: string,
    run: Pick<Run, "id" | "began">,
    at: Seconds,
    provider: KnownProvider | null,
    needAdmittedAt: Seconds | null,
    knownModel: string | null = null,
  ): void {
    const ctx = this.#spanContext(workspace, thread);
    const seen = this.#seen.get(keyOf(workspace, thread));
    const model = knownModel ?? seen?.model.model ?? null;
    if (ctx.question?.run === run.id) {
      const classified = classifyRunSpan({ id: run.id, message: ctx.question.message }, ctx);
      this.#parts.store.recordRunBegan(workspace, thread, run.id, at, { provider, model, origin: "person", ...classified, needAdmittedAt, beganMs: run.began });
      return;
    }
    const matchedStart = ctx.starts?.find((one) => one.runId === run.id);
    if (matchedStart !== undefined) {
      const classified = classifyRunSpan({ id: run.id, message: matchedStart.messageId ?? "" }, ctx);
      this.#parts.store.recordRunBegan(workspace, thread, run.id, at, { provider, model, origin: "automation", ...classified, needAdmittedAt, beganMs: run.began });
      return;
    }
    const presses = this.#needPressesOf(workspace, thread);
    const latestPress = this.#parts.known.latestNeed?.(workspace, thread) ?? presses.at(-1) ?? null;
    const hasPendingPress = pendingPress(latestPress, this.#parts.store.question(workspace, thread), this.#parts.known.removals?.() ?? []) !== null;
    const hasUnbegunStart =
      this.#parts.hasUnbegunStart?.(workspace, thread, seen?.parent ?? null) === true ||
      (ctx.starts ?? []).some((one) => one.runId === null && one.messageId !== null && one.messageId !== "");
    if (!hasPendingPress && !hasUnbegunStart) {
      const classified = classifyRunSpan({ id: run.id, message: "" }, ctx);
      const origin = this.#runOrigin.get(runKeyOf(workspace, thread, run.id)) ?? null;
      this.#parts.store.recordRunBegan(workspace, thread, run.id, at, { provider, model, origin, ...classified, needAdmittedAt, beganMs: run.began });
      return;
    }
    this.#inspectRunSpan(workspace, thread, run.id, needAdmittedAt !== null);
  }

  #activeStartRuns(cutoff: Seconds, workspace?: string): Set<string> {
    return new Set(
      this.#parts.store
        .activeNarrowedStarts(cutoff)
        .flatMap((start) =>
          (workspace === undefined || start.workspace === workspace) && start.threadId !== null && start.runId !== null
            ? [runKeyOf(start.workspace, start.threadId, start.runId)]
            : [],
        ),
    );
  }

  /** Reconciles one T3 Code thread detail read (`found` or deleted `null`) into `run_span`, `pending_send`, `#runOrigin`, and optional extra work, firing wakeup callbacks whenever any narrowed place or claim changed. */
  #applyThreadRead(
    workspace: string,
    id: string,
    found: ThreadRead | null,
    at: Seconds,
    options?: {
      readonly followClaims?: boolean;
      readonly afterFound?: (found: ThreadRead, questionHeldRun: QuestionHeldRunOf) => void;
    },
  ): void {
    const before = this.#threadHolderKeys(workspace, id);
    const result = this.#parts.store.transaction(() => {
      const endedDeleted = found === null ? this.#parts.store.endThreadRuns(workspace, id, at) : false;
      if (found === null) {
        this.#parts.store.markDelegatedChildGone(workspace, id);
        this.#clearThreadOrigins(workspace, id);
      }
      const questionHeldRun = this.#questionHeldRunOf(workspace, id);
      const endedRead = found !== null
        ? recordRunsFromRead(this.#parts.store, workspace, found, at, null, {
            providerOf: (instance) => this.#providerOfInstance(workspace, instance),
            presses: this.#needPressesOf(workspace, id),
            questionHeldRun,
          })
        : false;
      if (found !== null) {
        this.#cacheReadOrigins(workspace, found);
        options?.afterFound?.(found, questionHeldRun);
      }
      const claimChanged = options?.followClaims === true ? this.#claims.followRead(workspace, id, found, at) : false;
      return { claimChanged, endedAny: endedDeleted || endedRead };
    });
    const freed = result.endedAny || hasFreedHolder(before, this.#threadHolderKeys(workspace, id));
    if (freed) this.#parts.onRunEnded?.();
    if (result.claimChanged) this.#parts.onClaimsChanged?.();
    if (result.claimChanged || freed) this.review(freed);
  }

  #inspectRunSpan(workspace: string, thread: string, runId: string, isNeedAdmitted: boolean): void {
    const key = `${workspace}\n${thread}\n${runId}`;
    if (this.#inspectingSpans.has(key)) return;
    this.#inspectingSpans.add(key);
    this.#run(
      (async () => {
        try {
          const observed = await readObserved(() => this.#parts.server(workspace)?.read(thread, this.#patience()) ?? Promise.resolve(undefined), this.#parts.now);
          if (observed === undefined) return;
          const { found, at } = observed;
          this.#applyThreadRead(workspace, thread, found, at, {
            afterFound: (read, questionHeldRun) => {
              const own = read.run(runId);
              if (own === null || !own.hasBegun || (!own.isOver && !isNeedAdmitted)) return;
              const decided = this.#parts.store.decided(workspace, own.id);
              if (decided?.decision === "refused" || decided?.decision === "paused" || (decided === null && own.limit !== null)) return;
              const spanContext = this.#spanContext(workspace, thread);
              const classified = classifyRunSpan(own, spanContext);
              const origin = runOriginOf(read.runs, own.id, spanContext.starts ?? [], questionHeldRun, classified.kind);
              this.#parts.store.recordRunBegan(workspace, thread, own.id, at, {
                provider: this.#providerOfInstance(workspace, own.instance),
                model: own.model,
                origin,
                ...classified,
                needAdmittedAt: isNeedAdmitted ? at : null,
                beganMs: own.began,
              });
              if (own.isOver) this.#parts.store.recordRunEnded(workspace, thread, own.id, at, own.endedAt ?? at * 1000);
            },
          });
        } finally {
          this.#inspectingSpans.delete(key);
        }
      })(),
      "A run span is not classified",
    );
  }

  #clearThreadOrigins(workspace: string, thread: string): void {
    const prefix = `${workspace}\n${thread}\n`;
    for (const rKey of this.#runOrigin.keys()) if (rKey.startsWith(prefix)) this.#runOrigin.delete(rKey);
  }

  #providerOfInstance(workspace: string, instance: string): KnownProvider | null {
    const agent = this.#parts.server(workspace)?.agentOf(instance) ?? null;
    if (agent !== null) return providerOf(agent);
    return this.#parts.store.workspaceDrivers(workspace)[instance] ?? null;
  }

  #clearBoundTimer(): void {
    if (this.#boundTimer !== null) clearTimeout(this.#boundTimer);
    this.#boundTimer = null;
    this.#boundAt = Infinity;
  }

  #boundFromMono(row: Question & { readonly run: string; readonly boundFrom: Milliseconds }, pair: ClockSample = this.clock()): Milliseconds {
    const key = keyOf(row.workspace, row.thread);
    const kept = this.#boundMono.get(key);
    if (kept?.run === row.run) return kept.from;
    const from = toMonoAt(row.boundFrom, pair);
    this.#boundMono.set(key, { run: row.run, from });
    return from;
  }

  #armBoundTimer(target: Milliseconds): void {
    if (this.#boundTimer !== null && this.#boundAt <= target) return;
    this.#clearBoundTimer();
    this.#boundAt = target;
    this.#boundTimer = setTimeout(() => {
      this.#clearBoundTimer();
      this.#pollAskBounds();
    }, Math.max(0, Math.ceil(target - this.#mono())));
    this.#boundTimer.unref();
  }

  /** Whether an `asked` row's run is still eligible for the 15-second polling bound (not known to be over). */
  #isAskBoundRow(row: Question): row is Question & { readonly run: string; readonly boundFrom: Milliseconds; readonly agent: CodingAgent; readonly session: string } {
    if (row.state !== "asked" || row.run === null || row.boundFrom === null || row.agent === null || row.agent === "antigravity" || row.session === null) return false;
    const seen = this.#seen.get(keyOf(row.workspace, row.thread));
    return seen === undefined || (!seen.isGone && (seen.active === row.run || (seen.active === null && seen.latest?.id === row.run && !seen.latest.isOver)));
  }

  /** Arms or stops the single shared bound timer from `TurnStore.question` rows, ticking every 200 ms only while a row is older than 15 seconds. */
  #syncAskBound(): void {
    if (this.#stop.signal.aborted) return;
    const pair = this.clock();
    const after = this.#parts.askHoldAfter ?? ASK_HOLD_AFTER;
    let earliest = Infinity;
    const active = new Set<string>();
    for (const row of this.#parts.store.questions()) {
      if (!this.#isAskBoundRow(row)) continue;
      active.add(keyOf(row.workspace, row.thread));
      earliest = Math.min(earliest, this.#boundFromMono(row, pair) + after);
    }
    for (const key of this.#boundMono.keys()) if (!active.has(key)) this.#boundMono.delete(key);
    if (!Number.isFinite(earliest)) return this.#clearBoundTimer();
    this.#armBoundTimer(Math.max(pair.mono, earliest));
  }

  /** One 200 ms round over all `asked` rows older than 15 seconds, issuing at most one hold request per conversation. */
  #pollAskBounds(): void {
    if (this.#stop.signal.aborted) return;
    const pair = this.clock();
    const nowMono = pair.mono;
    const after = this.#parts.askHoldAfter ?? ASK_HOLD_AFTER;
    const eligible = this.#parts.store.questions().filter((row) => this.#isAskBoundRow(row));
    const active = new Set(eligible.map((row) => keyOf(row.workspace, row.thread)));
    for (const key of this.#boundMono.keys()) if (!active.has(key)) this.#boundMono.delete(key);
    if (eligible.length === 0) return;
    if (this.#parts.isCurrent()) {
      const known = this.#parts.blockers();
      for (const row of eligible) {
        if (nowMono < this.#boundFromMono(row, pair) + after || !this.#parts.isLimited(row.workspace) || this.#bounding.has(row.session)) continue;
        if (this.#holds.all().some((hold) => hold.session === row.session && hold.isUp)) continue;
        const decision = known(row.workspace, row.thread, row.agent, row.model);
        if (decision.reasons.length === 0) continue;
        this.#bounding.add(row.session);
        this.#run(
          this.#holds
            .ask({
              workspace: row.workspace, thread: row.thread, agent: row.agent, session: row.session,
              clients: this.#clientsOf(row.workspace), model: row.model, pool: decision.reasons[0]!.pool, ...toldOf(decision, this.#parts.now()),
              quietSince: this.#mono(), waitsUntil: null,
            })
            .finally(() => this.#bounding.delete(row.session)),
          "A question's hold does not stand",
        );
      }
    }
    const nextDue = Math.min(...eligible.map((row) => this.#boundFromMono(row, pair) + after));
    this.#armBoundTimer(nextDue > nowMono ? nextDue : nowMono + ASK_HOLD_POLL);
  }

  /** Determines whether a run after a `state: "sent"` wait is Broam's continuation (`"open"` / `"override"`) or not (`null`). */
  #continuationKind(workspace: string, id: string, wait: Wait, run: Pick<RunRead, "message" | "instance" | "model">, decision?: Decision): "open" | "override" | null {
    const direct = continuationOf(run.message, wait.run);
    if (direct !== null) return direct;
    if (askedNumberOf(run.message) === null) return null;
    const move = this.#parts.known.activeMove?.(workspace, id, wait.run) ?? null;
    if (move !== null && move.to.instance === run.instance && move.to.model === run.model) return null;
    const knownDecision = decision ?? this.#parts.blockers()(workspace, id, this.#parts.server(workspace)?.agentOf(run.instance) ?? null, run.model);
    return knownDecision.overrides.length > 0 ? "override" : "open";
  }

  /** Confirms whether the active run following a `state: "sent"` wait was begun by Broam's own continuation IDs. */
  #checkContinued(workspace: string, id: string, wait: Wait, run: Run): void {
    const key = keyOf(workspace, id);
    if (this.#continued.get(key)?.run === run.id || this.#checkingContinued.has(key)) return;
    this.#checkingContinued.add(key);
    this.#run(
      (async () => {
        try {
          const found = await this.#parts.server(workspace)?.read(id, this.#patience());
          const own = found?.run(run.id) ?? found?.present ?? null;
          if (own === null || own.id !== run.id) return;
          this.#continued.set(key, { run: own.id, kind: this.#continuationKind(workspace, id, wait, own), at: Math.floor(own.began / 1000) });
        } finally {
          this.#checkingContinued.delete(key);
        }
      })(),
      "A continued run is not read",
    );
  }

  /** Reads a thread once when a later run appears while a question is `owed`, ending `owed` if satisfied or superseded. */
  #checkOwed(workspace: string, id: string, row: Question, latestRunId: string): void {
    const key = keyOf(workspace, id);
    const mark = `${row.number}:${latestRunId}`;
    if (this.#checkedOwed.get(key) === mark) return;
    this.#checkedOwed.set(key, mark);
    this.#run(
      (async () => {
        const found = await this.#parts.server(workspace)?.read(id, this.#patience());
        if (found === null || found === undefined) {
          if (this.#checkedOwed.get(key) === mark) this.#checkedOwed.delete(key);
          return;
        }
        const current = this.#parts.store.question(workspace, id);
        if (current !== null && current.number === row.number && current.state === "owed" && isQuestionSatisfied(current, found.runs, this.#parts.store.startsOfThread(workspace, id))) {
          this.#parts.store.saveQuestion(goneQuestion(current));
          const seen = this.#seen.get(key);
          if (seen !== undefined) this.#follow(seen);
        }
      })(),
      "An owed question is not checked",
    );
  }

  /** Ends a thread's question synchronously in `TurnStore` (archive, deletion, workspace removal, or measured-only). */
  #endQuestion(workspace: string, id: string): void {
    const row = this.#parts.store.question(workspace, id);
    const press = this.#parts.known.latestNeed?.(workspace, id) ?? null;
    const pending = pendingPress(press, row, this.#parts.known.removals?.() ?? []);
    if (pending !== null) this.#parts.store.saveQuestion(gonePendingQuestion(pending));
    else if (row !== null && row.state !== "gone") this.#parts.store.saveQuestion(goneQuestion(row));
    this.#syncAskBound();
  }

  /**
   * Ends only a pending press (`press.number > row.number`) in `TurnStore`, never touching an `asked` or `owed` row.
   * When `currentRun` is given, only held-thread presses naming a different `heldRun` are retired (drafts stay allowed).
   */
  #retirePendingQuestion(workspace: string, id: string, currentRun?: string): void {
    const row = this.#parts.store.question(workspace, id);
    const press = this.#parts.known.latestNeed?.(workspace, id) ?? null;
    const pending = pendingPress(press, row, this.#parts.known.removals?.() ?? []);
    if (pending === null) return;
    if (currentRun !== undefined && (pending.heldRun === null || pending.heldRun === currentRun)) return;
    this.#parts.store.saveQuestion(gonePendingQuestion(pending));
  }

  /** Reads the assistant's reply from T3 Code once an estimate (`asked`) run ends, parses it at the boundary, and writes history off the hook path. */
  #readNeedAnswer(workspace: string, id: string, runId: string, number: number): void {
    const record = this.#parts.recordNeedAnswer;
    if (record === undefined || this.#readingNeed.has(number)) return;
    this.#readingNeed.add(number);
    this.#run(
      (async () => {
        try {
          const observed = await readObserved(() => this.#parts.server(workspace)?.read(id, this.#patience()) ?? Promise.resolve(undefined), this.#parts.now);
          if (observed === undefined) return;
          const { found, at } = observed;
          if (found === null) {
            this.#applyThreadRead(workspace, id, null, at);
            return;
          }
          const own = found.run(runId);
          if (own === null) return;
          this.#applyThreadRead(workspace, id, found, at, {
            afterFound: (read, questionHeldRun) => {
              const spanContext = this.#spanContext(workspace, id);
              for (const one of read.runs) {
                if (!one.hasBegun) continue;
                const decided = this.#parts.store.decided(workspace, one.id);
                if (decided?.decision === "refused" || decided?.decision === "paused" || (decided === null && one.limit !== null)) continue;
                const provider = this.#providerOfInstance(workspace, one.instance);
                const classified = classifyRunSpan(one, spanContext);
                const origin = runOriginOf(read.runs, one.id, spanContext.starts ?? [], questionHeldRun, classified.kind);
                this.#parts.store.recordRunBegan(workspace, id, one.id, at, { provider, model: one.model, origin, ...classified, needAdmittedAt: null, beganMs: one.began });
                if (one.isOver) this.#parts.store.recordRunEnded(workspace, id, one.id, at, one.endedAt ?? at * 1000);
              }
            },
          });
          const mode = this.#childCount(workspace, id) > 0 ? "tasks" : "requests";
          // A turn that was still using tools when cut off counts as no estimate.
          const parsed = own.usedTools === true ? ({ kind: "none" } as const) : parseNeedAnswer(own.reply, mode);
          await record(number, runId, Math.floor(own.began / 1000), at, parsed);
        } finally {
          this.#readingNeed.delete(number);
        }
      })(),
      "A question's answer is not recorded",
    );
  }

  /** Records synchronously on a live wait that its active moves have ended, then asks the worker to write `ended_at` up to that move number. */
  #retireMove(workspace: string, id: string): void {
    const wait = this.#parts.store.wait(workspace, id);
    const question = this.#parts.store.question(workspace, id);
    if (wait === null && !isQuestionOwed(question)) return;
    const seen = this.#seen.get(keyOf(workspace, id));
    const hold = holdOf(wait, question, seen, this.#parts.now());
    const active = this.#parts.known.movesOf?.(workspace, id).filter(({ endedAt, ranAt }) => endedAt === null && ranAt === null)
      ?? (() => {
        const run = hold.kind === "none" ? (seen?.latest?.id ?? wait?.run ?? null) : hold.run;
        const one = run === null ? null : (this.#parts.known.activeMove?.(workspace, id, run) ?? null);
        return one !== null && one.ranAt === null ? [one] : [];
      })();
    if (active.length === 0) return;
    const upTo = Math.max(...active.map(({ number }) => number));
    if (wait !== null && (wait.endedMove ?? 0) < upTo) this.#parts.store.moveWait(wait, { ...wait, endedMove: upTo });
    if (this.#parts.endMovesOf !== undefined) {
      this.#run(this.#parts.endMovesOf(workspace, id, this.#parts.now(), upTo), "A move of an archived thread does not end");
    }
  }

  // T3 Code reports.

  /** Takes what a server says of its threads. `isWhole` is the list of all that are not archived, as it comes when Broam begins to follow the server. */
  heard(workspace: string, seen: readonly ThreadSeen[], isWhole = false, gone: readonly string[] = []): void {
    const at = this.#parts.now();
    const { store } = this.#parts;
    let freedPlace = false;
    let claimsChanged = false;
    const inspectThreads = new Set<string>();
    const beforeHolders = new Map<string, Set<string>>();
    const noteBefore = (id: string): void => {
      if (!beforeHolders.has(id)) beforeHolders.set(id, this.#threadHolderKeys(workspace, id));
    };
    const activeStartRuns = this.#activeStartRuns(at - BEGINS_WITHIN, workspace);
    const leave = (id: string): void => {
      noteBefore(id);
      this.#retireMove(workspace, id);
      this.#endQuestion(workspace, id);
      this.#continued.delete(keyOf(workspace, id));
      this.#checkedOwed.delete(keyOf(workspace, id));
      const before = this.#seen.get(keyOf(workspace, id));
      if (
        before?.active != null ||
        store.claims().some((c) => c.workspace === workspace && c.thread === id && c.endedAt === null) ||
        store.pendingSendsOfThread(workspace, id).length > 0 ||
        store.unendedRunSpansOfThread(workspace, id).length > 0
      ) {
        inspectThreads.add(id);
      }
      if (before === undefined) return;
      const { isDeleted: _, ...rest } = before;
      const goneSeen: ThreadSeen = { ...rest, isGone: true };
      this.#seen.set(keyOf(workspace, id), goneSeen);
      this.#findAsking([goneSeen], false);
    };
    if (isWhole) {
      const there = new Set(seen.map(({ id }) => id));
      for (const { workspace: of, id } of this.#seen.values()) if (of === workspace && !there.has(id)) leave(id);
      for (const wait of store.waits()) if (wait.workspace === workspace && !there.has(wait.thread)) leave(wait.thread);
      for (const q of store.questions()) if (q.workspace === workspace && !there.has(q.thread)) leave(q.thread);
    }
    gone.forEach(leave);
    const changed = isWhole ? seen : seen.filter((one) => JSON.stringify(this.#seen.get(keyOf(workspace, one.id))) !== JSON.stringify(one));
    for (const one of changed) {
      noteBefore(one.id);
      const key = keyOf(workspace, one.id);
      if (one.isGone) {
        this.#retireMove(workspace, one.id);
        this.#endQuestion(workspace, one.id);
        this.#continued.delete(keyOf(workspace, one.id));
        this.#checkedOwed.delete(keyOf(workspace, one.id));
      }
      if (one.isDeleted === true) {
        if (store.endThreadRuns(workspace, one.id, at)) freedPlace = true;
        this.#clearThreadOrigins(workspace, one.id);
      } else if (one.latest !== null && one.latest.isOver) {
        store.recordRunEnded(workspace, one.id, one.latest.id, at, one.latest.endedAt);
        this.#runOrigin.delete(runKeyOf(workspace, one.id, one.latest.id));
      }
      const run = one.active ?? one.latest?.id;
      if (run !== undefined && this.#saw.get(key)?.run !== run) this.#saw.set(key, { run, at: Date.now(), mono: this.#mono() });
      this.#seen.set(key, one);
      this.#met.delete(key);
      const claimsBefore = store.claims().length;
      const openBefore = store.claims().filter((c) => c.endedAt === null).length;
      if (this.#claims.follow(one)) inspectThreads.add(one.id);
      const openAfter = store.claims().filter((c) => c.endedAt === null).length;
      if (openAfter !== openBefore || store.claims().length !== claimsBefore) claimsChanged = true;

      const hasPending = store.pendingSendsOfThread(workspace, one.id).length > 0;
      const unendedSpans = store.unendedRunSpansOfThread(workspace, one.id);
      if (one.isGone && one.isDeleted !== true) {
        if (hasPending || unendedSpans.length > 0) inspectThreads.add(one.id);
      } else if (!one.isGone) {
        if (one.active !== null) {
          const decided = store.decided(workspace, one.active);
          if (decided?.decision !== "refused" && decided?.decision !== "paused") {
            const rKey = runKeyOf(workspace, one.id, one.active);
            const hasKnownOrigin =
              activeStartRuns.has(rKey) ||
              store.runSpan(workspace, one.id, one.active)?.origin != null ||
              this.#runOrigin.has(rKey);
            if (!hasKnownOrigin) inspectThreads.add(one.id);
          }
        }
        if (hasPending && (one.active !== null || one.latest !== null)) inspectThreads.add(one.id);
        if (unendedSpans.some((spanRun) => spanRun !== one.active)) inspectThreads.add(one.id);
      }
    }
    const wasUnlisted = !this.#listed.has(workspace);
    if (isWhole) {
      this.#listed.add(workspace);
      const ids = new Set(seen.map(({ id }) => id));
      for (const claim of store.claims()) {
        if (claim.workspace === workspace && claim.endedAt === null && !ids.has(claim.thread)) inspectThreads.add(claim.thread);
      }
      for (const pending of store.pendingSendsOfWorkspace(workspace)) {
        if (!ids.has(pending.thread)) inspectThreads.add(pending.thread);
      }
      for (const span of store.unendedRunSpansOfWorkspace(workspace)) {
        if (!ids.has(span.thread)) inspectThreads.add(span.thread);
      }
    }
    for (const [id, before] of beforeHolders) {
      if (hasFreedHolder(before, this.#threadHolderKeys(workspace, id))) {
        freedPlace = true;
        break;
      }
    }
    for (const id of inspectThreads) this.#inspectThread(workspace, id);
    this.#parts.startsHeard?.(workspace, seen, isWhole, gone);
    if (changed.length > 0) this.#take(changed, isWhole);
    this.#findAsking(changed, isWhole);
    if (freedPlace || (isWhole && wasUnlisted && this.#parts.workspacePicture === undefined)) this.#parts.onRunEnded?.();
    if (claimsChanged) this.#parts.onClaimsChanged?.();
    if (freedPlace || isWhole || gone.length > 0 || changed.some(({ isGone }) => isGone)) this.review(freedPlace || (isWhole && wasUnlisted && this.#parts.workspacePicture === undefined));
  }

  #inspectThread(workspace: string, id: string): void {
    const key = keyOf(workspace, id);
    if (this.#inspectingThreads.has(key)) {
      this.#inspectThreadsAgain.add(key);
      return;
    }
    this.#inspectingThreads.add(key);
    this.#run(
      (async () => {
        try {
          const server = this.#parts.server(workspace);
          if (server === undefined) return;
          const observed = await readObserved(() => server.read(id, this.#patience()), this.#parts.now);
          if (observed === undefined) return;
          this.#applyThreadRead(workspace, id, observed.found, observed.at, { followClaims: true });
        } finally {
          this.#inspectingThreads.delete(key);
          if (this.#inspectThreadsAgain.delete(key) && !this.#stop.signal.aborted) this.#inspectThread(workspace, id);
        }
      })(),
      `A thread ${id} is not inspected`,
    );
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

  /** Ends every hold, pending move, and active need question of a workspace that is set to be measured only. */
  unhold(workspace: string): void {
    const threads = new Set<string>();
    for (const wait of this.#parts.store.waits()) {
      if (wait.workspace !== workspace) continue;
      this.#retireMove(workspace, wait.thread);
      threads.add(wait.thread);
    }
    for (const q of this.#parts.store.questions()) if (q.workspace === workspace) threads.add(q.thread);
    for (const need of this.#parts.known.needs?.() ?? []) if (need.workspace === workspace) threads.add(need.thread);
    for (const thread of threads) this.#endQuestion(workspace, thread);
    this.#run(this.#holds.endWorkspace(workspace), "A hold does not end");
  }

  /** Ends everything in memory for a workspace that was removed: its runs in progress, claims, held threads in view and holds in the gateway. */
  remove(workspace: string): void {
    this.#claims.remove(workspace);
    const hadPending = this.#parts.store.removePendingSends(workspace);
    const hadSpans = this.#parts.store.unendedRunSpansOfWorkspace(workspace).length > 0;
    this.heard(workspace, [], true);
    for (const need of this.#parts.known.needs?.() ?? []) {
      if (need.workspace === workspace) this.#endQuestion(workspace, need.thread);
    }
    this.#listed.delete(workspace);
    for (const map of [this.#seen, this.#runOrigin, this.#met, this.#saw, this.#sent, this.#lookedBack, this.#unjoined, this.#toPlace, this.#left, this.#continued, this.#checkedOwed, this.#boundMono]) {
      for (const key of map.keys()) if (key.startsWith(`${workspace}\n`)) map.delete(key);
    }
    this.#goingOn.remove(workspace);
    this.#run(this.#holds.endWorkspace(workspace), "A hold does not end");
    if (hadPending || hadSpans) this.#parts.onRunEnded?.();
    this.#parts.onClaimsChanged?.();
  }

  /** Forgets what was remembered in the turn store of a workspace that joined again after it had been removed. */
  forgetWorkspace(workspace: string): void {
    this.#parts.store.forgetWorkspace(workspace);
    this.#syncAskBound();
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
    // A run still preparing (no T3 Code start yet) has not begun; wait for its hook or start evidence.
    if (run !== null && !run.hasBegun) return;
    // It began while nothing blocked it or while Broam was away. Otherwise its hook is about to ask, or the gateway can have refused it.
    if (!isWhole && this.#parts.hasUnbegunStart?.(workspace, id, seen.parent) === true) return;
    if (!isWhole && (run === null || this.#refusingHold(workspace, id, agent, run) !== undefined)) return;
    const startContext = this.#parts.startContext?.(workspace, id, active) ?? undefined;
    const decision = known()(workspace, id, agent, seen.model.model, startContext);
    if (!isWhole && (decision.reasons.length > 0 || decision.isNarrowed === true)) return;
    const at = this.#parts.now();
    this.#claims.make({ workspace, thread: id, run: active, after: null }, decision);
    if (Object.keys(decision.loans).length > 0) this.#parts.onClaimsChanged?.();
    this.#parts.store.decide({ workspace, thread: id, run: active, decision: "admitted", at, why: isWhole && decision.reasons.length > 0 ? BEGAN_UNSEEN : null, clearSince: isWhole ? null : Date.now() });
    if (run !== null && run.hasBegun) {
      this.#recordShellRunSpan(workspace, id, run, at, providerOf(agent), null);
    }
    this.#retirePendingQuestion(workspace, id);
  }

  #takeOver(seen: ThreadSeen, run: Run, known: () => Blockers): void {
    const { workspace, id, model } = seen;
    const agent = this.#agentOf(seen);
    const at = this.#parts.now();
    // The run that a hook asked for before it was there can have come and gone.
    if (this.#parts.store.decided(workspace, run.id) === null) this.#join(workspace, id, run, null, at);
    const question = this.#parts.store.question(workspace, id);
    if (question?.state === "asked" && question.run === run.id) {
      this.#parts.store.saveQuestion(owedQuestion(question));
      this.#readNeedAnswer(workspace, id, run.id, question.number);
    }
    this.#judge(workspace, id, agent, run, () => known()(workspace, id, agent, model.model), at);
    const decided = this.#parts.store.decided(workspace, run.id);
    const isAsked = decided?.decision === "asked" || question?.run === run.id;
    if (run.hasBegun && (isAsked || decided?.decision === "admitted" || (decided === null && run.limit === null))) {
      const provider = agent !== null ? providerOf(agent) : this.#providerOfInstance(workspace, model.instance);
      this.#recordShellRunSpan(workspace, id, run, at, provider, null);
    }
    this.#parts.store.recordRunEnded(workspace, id, run.id, at, run.endedAt ?? at * 1000);
  }

  /**
   * Finds out whether Broam refused a run that is over. When it ended on a usage limit and a hold could have refused it,
   * it counts as refused. To go on after a limit of the provider's own costs one request, which that refuses again. Not to
   * go on after a refusal of Broam's leaves the thread standing.
   */
  #judge(workspace: string, thread: string, agent: CodingAgent | null, run: Run & Partial<Pick<RunRead, "message">>, blockers: () => Decision, at: Seconds = this.#parts.now()): void {
    const decided = this.#parts.store.decided(workspace, run.id);
    // An estimate turn keeps `decision: "asked"` whether it ended in a refusal or plainly.
    if (decided?.decision === "asked") return;
    if (decided?.decision === "refused") {
      // Antigravity says what it was told, and any other limit is its provider's.
      if ((run.hasBegun || !run.isStopped) && (run.limit === null || (decided.why !== null && !run.limit.message.includes(decided.why)))) {
        this.#settle({ ...decided, decision: "admitted", at, why: "it went on although it was refused" }, run.began, null, agent === null ? null : providerOf(agent), run.message ?? null);
      }
    } else if (run.limit !== null) {
      const hold = this.#refusingHold(workspace, thread, agent, run);
      if (hold === undefined) return;
      const { reasons, reopens } = blockers();
      this.#settle(
        { workspace, thread, run: run.id, decision: "refused", at, why: null, clearSince: null },
        run.began,
        hold.isForGood ? null : { pool: reasons[0]?.pool ?? hold.pool, reasons, reopens, model: this.#seen.get(keyOf(workspace, thread))?.model.model ?? null, since: this.#waitsSince(workspace, thread, at) },
        agent === null ? null : providerOf(agent),
        run.message ?? null,
        hold.isAutomation === true,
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
      const observed = await readObserved(() => server?.read(id, this.#patience()) ?? Promise.resolve(undefined), this.#parts.now);
      if (observed === undefined) return;
      const { found, at } = observed;
      this.#applyThreadRead(workspace, id, found, at);
      if (found !== null) {
        for (const run of found.limited) {
          const { instance, model } = run;
          const agent = server!.agentOf(instance);
          this.#judge(workspace, id, agent, run, () => this.#parts.blockers()(workspace, id, agent, model), at);
        }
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
  #follow({ workspace, id, active, latest, isQueueWaiting }: ThreadSeen): void {
    const { store } = this.#parts;
    let question = store.question(workspace, id);
    if (question?.state === "asked") {
      if (active !== question.run && (latest === null || latest.id !== question.run || latest.isOver)) {
        question = owedQuestion(question);
        store.saveQuestion(question);
        if (question.run !== null) this.#readNeedAnswer(workspace, id, question.run, question.number);
      }
      this.#syncAskBound();
    }
    if (question?.state === "owed" && latest !== null && latest.id !== question.run && (latest.hasBegun || latest.isOver)) {
      this.#checkOwed(workspace, id, question, latest.id);
    }
    const wait = store.wait(workspace, id);
    if (wait === null || latest === null) return;
    const isLater = this.#isLater(latest, wait);
    if (isLater) {
      const move = this.#parts.known.activeMove?.(workspace, id, wait.run) ?? null;
      if (move !== null && move.ranAt === null) {
        if (this.#parts.startContext?.(workspace, id, latest.id) != null) {
          this.#retireMove(workspace, id);
        } else if (move.kind === "auto") {
          if (!latest.hasBegun) return;
          this.#recordAutoMoveRan(workspace, id, move);
        }
      }
    }
    // T3 Code lets the queue follow what Broam sent. Keep the `sent` wait while the following run is in progress so `continued` works (also across restarts), and clear it once the run ends.
    if (isLater && wait.state === "sent") {
      if (!latest.isOver) {
        const sent = this.#sent.get(keyOf(workspace, id));
        if (sent === undefined || needIdsFromMessage(sent.message) === null) this.#checkContinued(workspace, id, wait, latest);
        return;
      }
      this.#continued.delete(keyOf(workspace, id));
      return store.moveWait(wait, null);
    }
    // Only retire a pending held-thread need once a later non-asked run has finished (refusals already retire in #settle); a running turn whose dispatch reply was lost may be the question turn itself before its hook asks.
    if (isLater && latest.isOver && store.decided(workspace, latest.id)?.decision !== "asked") {
      this.#retirePendingQuestion(workspace, id, latest.id);
    }
    const now: Wait = isLater ? { ...wait, state: "passed" } : wait;
    // Behind a run that got through nothing is left to do once the queue is empty, and whoever stopped a run decides about the queue; an `owed` question row wakes on its own without keeping a wait alive.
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
  review(freed = false): void {
    const { blockers, isCurrent } = this.#parts;
    if (!isCurrent()) return;
    if (freed) this.#goingOn.again();
    const known = blockers();
    for (const hold of this.#holds.all()) {
      if (!hold.isUp) continue;
      const decision = known(hold.workspace, hold.thread, hold.agent, hold.model, hold.isAutomation ? { isAutomation: true } : undefined);
      const isGone = this.#seen.get(keyOf(hold.workspace, hold.thread))?.isGone ?? false;
      // One for good stands until a hook lets another turn begin there, because T3 Code can go on by itself with what was refused, and Codex runs no hook for that.
      if (hold.isForGood && !isGone) continue;
      if (decision.reasons.length === 0 || isGone) this.#run(this.#holds.end(hold.session), "A hold does not end");
      else this.#holds.tell(hold.session, toldOf(decision, this.#parts.now()), decision.reasons[0]!.pool);
    }
    for (const { seen, hold, after } of this.held()) {
      const qRow = this.#parts.store.question(seen.workspace, seen.id);
      if (qRow?.state === "owed" && qRow.run !== null) {
        const press = this.#parts.known.latestNeed?.(seen.workspace, seen.id) ?? null;
        if (press !== null && press.number === qRow.number && press.answeredAt === null) {
          this.#readNeedAnswer(seen.workspace, seen.id, qRow.run, qRow.number);
        }
      }
      if ((hold.kind === "after-run" && hold.isLeft) || hold.wait === null) continue;
      const { model } = seen.model;
      const { reasons, reopens } = known(seen.workspace, seen.id, this.#agentOf(seen), model, hold.wait.isAutomation ? { isAutomation: true } : undefined);
      // When it reopens can change while the reason stays, as with a loan, whose time is an estimate.
      const pool = reasons[0]?.pool;
      const isSame = pool === hold.wait.pool && reasonOf(reasons) === reasonOf(hold.wait.reasons) && reopens?.at === hold.wait.reopens?.at && reopens?.about === hold.wait.reopens?.about && model === hold.wait.model;
      if (pool !== undefined && !isSame) this.#parts.store.moveWait(hold.wait, { ...hold.wait, pool, reasons, reopens, model });
      void after;
    }
    for (const seen of this.#seen.values()) {
      this.#lookBack(seen);
      this.#holdIdle(seen, () => known);
    }
    this.#syncAskBound();
    this.#run(this.#goingOn.work(), "A held thread does not go on");
  }

  /** Sends the holds again, and tries once more to go on with what could not go on. It is called every five seconds. */
  async renew(): Promise<void> {
    // T3 Code says nothing when a run has been going for a minute.
    this.#run(this.#instances.tick(), "Broam does not know whether a turn asked");
    const cutoff = this.#parts.now() - BEGINS_WITHIN;
    const staleToInspect = new Set<string>();
    for (const span of this.#parts.store.unendedRunSpans()) {
      if (span.origin !== "automation") continue;
      if (this.#workspacePicture(span.workspace) !== "current" || this.#parts.server(span.workspace)?.isConnected !== true) continue;
      const seen = this.#seen.get(keyOf(span.workspace, span.thread));
      if (seen === undefined || seen.isGone || seen.active !== span.run) staleToInspect.add(keyOf(span.workspace, span.thread));
    }
    for (const pending of this.#parts.store.pendingSends()) {
      if (pending.at <= cutoff) continue;
      if (this.#workspacePicture(pending.workspace) !== "current" || this.#parts.server(pending.workspace)?.isConnected !== true) continue;
      const seen = this.#seen.get(keyOf(pending.workspace, pending.thread));
      if (seen === undefined || seen.isGone) staleToInspect.add(keyOf(pending.workspace, pending.thread));
    }
    const activeStartRuns = this.#activeStartRuns(cutoff);
    for (const seen of this.#seen.values()) {
      if (seen.isGone || seen.active === null) continue;
      if (this.#workspacePicture(seen.workspace) !== "current" || this.#parts.server(seen.workspace)?.isConnected !== true) continue;
      const decided = this.#parts.store.decided(seen.workspace, seen.active);
      if (decided?.decision === "refused" || decided?.decision === "paused") continue;
      const rKey = runKeyOf(seen.workspace, seen.id, seen.active);
      if (activeStartRuns.has(rKey) || this.#parts.store.runSpan(seen.workspace, seen.id, seen.active)?.origin != null || this.#runOrigin.has(rKey)) continue;
      staleToInspect.add(keyOf(seen.workspace, seen.id));
    }
    for (const key of staleToInspect) {
      const [workspace, thread] = key.split("\n") as [string, string];
      this.#inspectThread(workspace, thread);
    }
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
    const isUnseen = (workspace: string, thread: string): boolean => joined.has(workspace) && !this.#listed.has(workspace) && !this.#seen.has(keyOf(workspace, thread));
    const unseenWaits = this.#parts.store.waits().filter(({ workspace, thread }) => isUnseen(workspace, thread));
    const unseenQuestions = this.#parts.store.questions().filter(({ workspace, thread }) => isUnseen(workspace, thread));
    return {
      held: [...held, ...unseen(unseenWaits, unseenQuestions)],
      claims: this.claims().filter(({ workspace }) => joined.has(workspace)),
    };
  }

  /** What runs that go on a loan have set aside, each with whether its run is going on. Only T3 Code can show that, so it is not so for one that Broam sent and nobody has seen, nor while its server is gone. */
  claims(): GoingClaim[] {
    return this.#claims.live().map((claim) => ({ ...claim, isRunning: claim.run !== null && this.#parts.server(claim.workspace)?.isConnected === true && this.#seen.get(keyOf(claim.workspace, claim.thread))?.active === claim.run }));
  }

  #workspacePicture(workspace: string): WorkspacePicture {
    return this.#parts.workspacePicture?.(workspace) ?? (this.#listed.has(workspace) ? "current" : "catching-up");
  }

  /**
   * Automated runs and pending Broam sends currently holding a narrowed budget's one place on joined, held workspaces.
   * Derived directly from T3 Code's active runs (unknown origin counts as taken until read), persisted unended
   * automated `run_span`s (surviving restarts and archiving), and unexpired `pending_send`s (keyed by message ID).
   * In-progress runs of an `out-of-reach` workspace do not count until that workspace becomes `current` again; while
   * any joined, held workspace is `catching-up`, narrowed gates count as taken.
   */
  narrowedHolders(): NarrowedHolder[] {
    const { store } = this.#parts;
    const now = this.#parts.now();
    const joined = new Set(this.#parts.known.workspaces().map(({ id }) => id));
    const activeStartRuns = this.#activeStartRuns(now - BEGINS_WITHIN);
    const holders: NarrowedHolder[] = [];
    const emittedRuns = new Set<string>();
    const addRun = (workspace: string, thread: string, run: string, provider: KnownProvider | null, model: string | null, at: Seconds): void => {
      if (!joined.has(workspace) || !this.#parts.isLimited(workspace) || provider === null) return;
      if (this.#workspacePicture(workspace) === "out-of-reach") return;
      const rKey = runKeyOf(workspace, thread, run);
      if (activeStartRuns.has(rKey) || emittedRuns.has(rKey)) return;
      const decided = store.decided(workspace, run);
      if (decided?.decision === "refused" || decided?.decision === "paused") return;
      const pools = this.#parts.drawnPools?.(provider, model) ?? [];
      if (pools.length === 0) return;
      const budget = this.#parts.budgetOf?.(workspace, thread) ?? UNASSIGNED;
      emittedRuns.add(rKey);
      holders.push({ startId: null, workspace, thread, run, messageId: null, at, budget, pools });
    };

    for (const seen of this.#seen.values()) {
      if (seen.isGone || seen.active === null) continue;
      const rKey = runKeyOf(seen.workspace, seen.id, seen.active);
      const span = store.runSpan(seen.workspace, seen.id, seen.active);
      const origin = span?.origin ?? this.#runOrigin.get(rKey) ?? null;
      if (origin === "person") continue;
      const agent = this.#agentOf(seen);
      const provider = span?.provider ?? (agent !== null ? providerOf(agent) : this.#providerOfInstance(seen.workspace, seen.model.instance));
      const model = span?.model ?? seen.model.model;
      const saw = this.#saw.get(keyOf(seen.workspace, seen.id));
      const at = span?.beganAt ?? (saw?.run === seen.active ? Math.floor(saw.at / 1000) : now);
      addRun(seen.workspace, seen.id, seen.active, provider, model, at);
    }

    for (const span of store.unendedRunSpans()) {
      if (span.origin !== "automation") continue;
      addRun(span.workspace, span.thread, span.run, span.provider, span.model ?? null, span.beganAt);
    }

    const cutoff = now - BEGINS_WITHIN;
    for (const pending of store.pendingSends()) {
      if (pending.at <= cutoff || !joined.has(pending.workspace) || !this.#parts.isLimited(pending.workspace) || pending.pools.length === 0) continue;
      holders.push({
        startId: null,
        workspace: pending.workspace,
        thread: pending.thread,
        run: null,
        messageId: pending.messageId,
        at: pending.at,
        budget: pending.budget,
        pools: pending.pools,
      });
    }

    // While any joined, held workspace is catching up on its current connection's shell state, narrowed gates count as taken.
    if (this.#parts.narrowedGates !== undefined) {
      const catchingUp = [...joined].find((id) => this.#parts.isLimited(id) && this.#workspacePicture(id) === "catching-up");
      if (catchingUp !== undefined) {
        for (const { budget, pool } of this.#parts.narrowedGates()) {
          holders.push({ startId: null, workspace: catchingUp, thread: "", run: null, messageId: null, at: now, budget, pools: [pool] });
        }
      }
    }
    return holders;
  }

  forget(kept?: ReadonlySet<string>): void {
    this.#claims.forget();
    this.#parts.store.forgetPendingSends(this.#parts.now() - BEGINS_WITHIN);
    this.#parts.store.forget(this.#parts.now() - KEPT, kept);
  }

  /** Puts the conversation of a blocked and idle Codex thread on hold, because Codex can begin a turn without its hook. */
  #holdIdle(seen: ThreadSeen, blockers: () => Blockers): void {
    const { workspace, id, active, latest, isGone, model } = seen;
    const key = keyOf(workspace, id);
    if (isGone || active !== null || latest === null || !latest.isOver || this.#agentOf(seen) !== "codex" || !this.#parts.isCurrent() || !this.#parts.server(workspace)?.isConnected) return;
    if (latest.askedAt < (this.#parts.now() - IN_USE) * 1000 || this.#placing.has(key) || this.#toPlace.has(key)) return;
    const left = this.#left.get(key);
    if (left?.run === latest.id && this.#mono() < left.until) return;
    if (this.#holds.all().some((hold) => hold.workspace === workspace && hold.thread === id && hold.agent === "codex")) return;
    // What Broam sent to go on after this run is about to begin.
    if (holdOf(this.#parts.store.wait(workspace, id), this.#parts.store.question(workspace, id), seen, this.#parts.now()).kind === "on-its-way") return;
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
    const quietSince = this.#mono();
    const read = await server?.read(id, this.#patience());
    if (read == null || read.isGone || read.present !== null) return;
    const leave = (milliseconds: number): void => void this.#left.set(key, { run: latest!.id, until: this.#mono() + milliseconds });
    const { last } = read;
    // Its latest run can have been another coding agent's. Codex then begins a conversation, and runs its hook for that.
    if (last === null || last.conversation === null || server!.agentOf(last.instance) !== "codex") return leave(Infinity);
    const decision = this.#parts.blockers()(workspace, id, "codex", model.model);
    if (decision.reasons.length === 0) return;
    const session = sessionDigest("codex", last.conversation);
    const became = await this.#holds.ask({ workspace, thread: id, agent: "codex", session, clients: this.#clientsOf(workspace), model: model.model, pool: decision.reasons[0]!.pool, ...toldOf(decision, this.#parts.now()), quietSince, waitsUntil: null });
    // A turn has begun there, or the just-finished turn ended within the answer's transit before `quietSince`. Try once more after a short pause before leaving it alone for `BUSY_FOR`.
    if (became === "busy" && !(this.#left.get(key)?.run === latest!.id && this.#left.get(key)?.retried)) {
      this.#left.set(key, { run: latest!.id, until: this.#mono() + BUSY_RETRY, retried: true });
      this.#run(
        sleep(BUSY_RETRY, undefined, { signal: this.#stop.signal }).then(
          () => {
            if (this.#left.get(key)?.run === latest!.id) this.#left.set(key, { run: latest!.id, until: 0, retried: true });
            const current = this.#seen.get(key);
            if (current !== undefined) this.#holdIdle(current, once(() => this.#parts.blockers()));
          },
          () => undefined,
        ),
        "A conversation that waits is not on hold",
      );
    } else if (became !== "held") leave(BUSY_FOR);
    else if (this.#parts.blockers()(workspace, id, "codex", model.model).reasons.length === 0) this.#run(this.#holds.end(session), "A hold does not end");
  }

  /** Whether T3 Code currently reports `run` as the active run of `(workspace, thread)`. */
  isRunActive(workspace: string, thread: string, run: string): boolean {
    const seen = this.#seen.get(keyOf(workspace, thread));
    return seen !== undefined && !seen.isGone && seen.active === run;
  }

  /** The threads that have a run in progress now. */
  running(): { readonly workspace: string; readonly thread: string; readonly run: string }[] {
    return [...this.#seen.values()].flatMap(({ workspace, id, isGone, active }) => (isGone || active === null ? [] : [{ workspace, thread: id, run: active }]));
  }

  /** Threads currently running a turn that Broam's own continuation IDs began after a hold (never moves, need asks, or a person's own Continue/message). */
  continued(): ContinuedThread[] {
    return this.#parts.store.waits().flatMap((after) => {
      const key = keyOf(after.workspace, after.thread);
      const seen = this.#seen.get(key);
      const hold = holdOf(after, this.#parts.store.question(after.workspace, after.thread), seen, this.#parts.now());
      if (hold.kind !== "on-its-way" || seen === undefined || seen.active === null || seen.latest === null || seen.latest.isOver) return [];
      if (!this.#isLater(seen.latest, hold.wait)) return [];
      const confirmed = this.#continued.get(key);
      if (confirmed === undefined || confirmed.run !== seen.active || confirmed.kind === null) return [];
      return [{ workspace: after.workspace, thread: after.thread, after: hold.wait, kind: confirmed.kind, at: confirmed.at }];
    });
  }

  /** Authoritative per-thread question rows from `TurnStore`. */
  questions(): Question[] {
    return this.#parts.store.questions();
  }

  /** Threads whose hold state is `on-its-way` (a Broam dispatch is in flight), worked out through `holdOf`. */
  sentWaits(): { readonly workspace: string; readonly thread: string; readonly run: string }[] {
    return this.#parts.store.waits().flatMap((wait) => {
      const seen = this.#seen.get(keyOf(wait.workspace, wait.thread));
      const hold = holdOf(wait, this.#parts.store.question(wait.workspace, wait.thread), seen, this.#parts.now());
      return hold.kind === "on-its-way" ? [{ workspace: wait.workspace, thread: wait.thread, run: hold.run }] : [];
    });
  }

  /** The threads that are held, worked out through `holdOf` in the order in which waiting began. */
  held(): HeldThread[] {
    const store = this.#parts.store;
    const now = this.#parts.now();
    const keys = new Map<string, readonly [string, string]>();
    for (const one of store.waits()) keys.set(keyOf(one.workspace, one.thread), [one.workspace, one.thread]);
    for (const q of store.questions()) if (isQuestionOwed(q)) keys.set(keyOf(q.workspace, q.thread), [q.workspace, q.thread]);
    const known = once(this.#parts.blockers);
    const list: HeldThread[] = [];
    for (const [key, [workspace, thread]] of keys) {
      const seen = this.#seen.get(key);
      const q = store.question(workspace, thread);
      const hold = holdOf(store.wait(workspace, thread), q, seen, now);
      if (hold.kind !== "after-run" && hold.kind !== "queue-only") continue;
      const agent = this.#agentOf(seen!);
      let decision: Decision | undefined;
      if (hold.kind === "after-run" && hold.owed) {
        decision = known()(workspace, thread, agent, seen!.model.model);
        if (decision.reasons.length === 0) continue;
      }
      const after = displayWaitOf(hold, q, seen!, decision);
      list.push({ seen: seen!, hold, after, agent, goesOn: this.#goingOn.goesOn(workspace, hold) });
    }
    return list.toSorted((a, b) => a.hold.since - b.hold.since);
  }
}
