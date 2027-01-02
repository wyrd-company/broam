import type { Blocker, BudgetId, CodingAgent, KnownProvider, PoolId, Reopening } from "../interface/v0-2/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Thread } from "../store/store.ts";

/** A time in Unix milliseconds. What a hold is judged by is as exact as T3 Code and the hook give it. */
export type Milliseconds = number;

/** A provider instance of a T3 Code server, and one of its models. */
export interface Model {
  readonly instance: string;
  readonly model: string;
}

/** The usage limit that a run ended on. */
export interface LimitReached {
  /** What the coding agent or its provider said. */
  readonly message: string;
  readonly resetsAt: Seconds | null;
}

/** A run that T3 Code has begun to work on. One that waits in the queue is none. */
export interface Run {
  readonly id: string;
  /** Whether its coding agent works on it. Until then T3 Code prepares its folder, which can take minutes, or starts the coding agent. */
  readonly hasBegun: boolean;
  readonly isOver: boolean;
  /** Whether T3 Code has this run waiting in the thread's queue (neither active nor final). */
  readonly isQueued?: boolean;
  /** When T3 Code created it, which for a queued one is before it began. */
  readonly askedAt: Milliseconds;
  /** When T3 Code began it, which for one that waited in the queue is long after it was created. */
  readonly began: Milliseconds;
  /** `null` while it is in progress. */
  readonly endedAt: Milliseconds | null;
  readonly limit: LimitReached | null;
  /** Whether it ended without being completed: because of an error, or because somebody stopped it. */
  readonly isFailed: boolean;
  readonly isStopped: boolean;
}

/** What T3 Code's list says of a thread, and tells again with each change. */
export interface ThreadSeen extends Omit<Thread, "latestRun" | "latestRunAt"> {
  /** What it is set to, and what its next run uses when nothing else is named. */
  readonly model: Model;
  /** The run in progress. */
  readonly active: string | null;
  /** The latest one that T3 Code shows. It is `null` when that one waits in the queue, because then another one is about to begin. */
  readonly latest: Run | null;
  /** Whether messages wait in the queue of an idle thread, as they do behind a limit or when T3 Code holds them. It says nothing while a run is in progress. */
  readonly isQueueWaiting: boolean;
  /** Whether it was archived or deleted. */
  readonly isGone: boolean;
  /** Whether T3 Code deleted the thread (as distinct from archiving it). */
  readonly isDeleted?: boolean;
}

/** A run as the whole thread has it. */
export interface RunRead extends Run, Model {
  /** The ID that the coding agent gives the run's conversation, or `null` while T3 Code does not know it. */
  readonly conversation: string | null;
  /** The message that began it. */
  readonly message: string;
  /** Who created the message, as T3 Code recorded it. */
  readonly createdBy: "user" | "agent" | "system";
  /** The scheduled task that began it, or `null`. */
  readonly scheduledTaskId: string | null;
  /** Whether background work began it, so that it has a notification in the place of a message. */
  readonly isWake: boolean;
  /** Whether it begins with a message that is no command. For these alone every coding agent runs its hook: Claude Code runs none for its own commands, such as `/compact`. */
  readonly isPrompt: boolean;
  /** The run that it goes on with, without a message of its own. */
  readonly continues: string | null;
  /** Whether it has done something already. */
  readonly hasWorked: boolean;
  /** Whether its coding agent can go on with it without a message. */
  readonly canResume: boolean;
  /** The assistant's own text reply on this run, bounded at read time, or `null` when none was recorded. */
  readonly reply?: string | null;
  /** Whether the coding agent executed tools during this run (provider-owned tool items, excluding T3 Code's own setup items). */
  readonly usedTools?: boolean;
}

/** A thread as it is at one moment. */
export interface ThreadRead {
  readonly thread: Thread;
  readonly model: Model;
  readonly present: RunRead | null;
  /** The latest run that is over. T3 Code continues this one, and no message that waits in the queue changes that. */
  readonly last: RunRead | null;
  /** The run with an ID, or `null` when T3 Code has it no more. */
  readonly run: (id: string) => RunRead | null;
  /** Every run in the bounded snapshot, in the order in which it was asked for. */
  readonly runs: readonly RunRead[];
  /** The runs that ended on a usage limit, in the order in which they began. */
  readonly limited: readonly RunRead[];
  /** Whether T3 Code holds messages in the queue until somebody lets them follow. */
  readonly isQueueHeld: boolean;
  /** The conversations that its coding agents have or had, and whether the thread's own runs use them or a subagent. */
  readonly conversations: readonly { readonly id: string; readonly isOwn: boolean }[];
  readonly isGone: boolean;
  /** Whether T3 Code deleted the thread (as distinct from archiving it). */
  readonly isDeleted?: boolean;
}

/** What Broam sends to go on with a thread. T3 Code runs a command ID once, so sending it again is harmless. */
export interface GoOn {
  readonly thread: string;
  readonly command: string;
  readonly message: string;
  readonly text: string;
  /** The run that it continues without a message. */
  readonly continues: string | null;
  /** Another model to go on with, when moving a held thread to another provider. */
  readonly model?: Model;
}

/** Broam's decision about a run. `paused` is a background wake told to end at once; `asked` is a one-request estimate turn. */
export interface Decided {
  readonly workspace: string;
  readonly thread: string;
  readonly run: string;
  readonly decision: "admitted" | "refused" | "paused" | "asked";
  readonly at: Seconds;
  /** Why it was admitted although something blocked it, or although nobody could tell. For a refusal of Antigravity, what it was told. `null` otherwise. */
  readonly why: string | null;
  /** Since when its conversation was off hold as it was let through, as far as Broam knew. `null` when nobody could tell. */
  readonly clearSince: Milliseconds | null;
  /** True once `POST /v1/turn-ends` has already acted on this `asked` run, so a second end hook call never holds or refuses twice. */
  readonly endActed?: boolean;
}

/** When Broam observed one run of a thread begin and end (Broam's own clock, in seconds). */
export interface RunSpan {
  readonly run: string;
  readonly beganAt: Seconds;
  readonly endedAt: Seconds | null;
}

/** Classification of a run in `run_span`, derived strictly from its message ID via `classifyRunSpan`. */
export type RunSpanKind = "ordinary" | "start" | "asked";

/** Who began a run, once classified from T3 Code thread detail or a begin hook (`null` while only shell-sighted). */
export type RunOrigin = "automation" | "person";

/** One automated continuation, move, or queue resume that Broam dispatched and has not yet seen begin, keyed strictly by its message ID. */
export interface PendingSend {
  readonly workspace: string;
  readonly thread: string;
  readonly messageId: string;
  readonly at: Seconds;
  /** Budget or owner, resolved against the current division. */
  readonly budget: BudgetId;
  /** Weekly pools this dispatched turn draws on. */
  readonly pools: readonly PoolId[];
}

/**
 * One persisted run span in `TurnStore.run_span`, shared by start reservations (by `beganAt`/`endedAt` on Broam's own
 * clock), narrowed-gate holder derivation (by `origin`/`model`/`endedAt`), and interval reserve accounting for estimate
 * questions (by `beganMs`/`endedMs`, gated strictly by `beganAt < to`, `endedAt < to`, and `needAdmittedAt < to` so an
 * interval's result never changes when counted later).
 */
export interface StoredRunSpan extends RunSpan {
  readonly workspace: string;
  readonly thread: string;
  readonly provider: KnownProvider | null;
  readonly model?: string | null;
  readonly origin?: RunOrigin | null;
  readonly kind: RunSpanKind;
  /** Question order number for `kind === "asked"`, derived from the run's message ID. */
  readonly needNumber?: number | null;
  /** When Broam's begin hook admitted a question run (`kind === "asked"`), or `null` if refused or never asked (pays zero reserve). */
  readonly needAdmittedAt?: Seconds | null;
  /** When Broam decided a run was refused or paused after an earlier look created its span, or `null`. */
  readonly refusedAt?: Seconds | null;
  readonly beganMs: Milliseconds;
  readonly endedMs: Milliseconds | null;
}

/**
 * What a run that goes on a loan is expected to use, set aside for it when it is admitted. It shrinks by what the run is
 * charged, and ends once the interval in which the run ended is counted, or after ten minutes when none has begun.
 */
export interface Claim {
  /** Unique key when this claim comes from a start reservation (so two starts on the same thread or delegated starts before thread creation never collide). */
  readonly id?: string;
  readonly workspace: string;
  readonly thread: string;
  /** `null` until T3 Code shows the run. */
  readonly run: string | null;
  /** The latest run of the thread when it was made. The next one is the claim's. */
  readonly after: string | null;
  readonly at: Seconds;
  /** When Broam observed a reservation's own run begin (Broam's own clock), or `null` while unbegun. */
  readonly beganAt?: Seconds | null;
  readonly endedAt: Seconds | null;
  /** The budget (or owner, resolved against the current division) that borrows or reserved. */
  readonly budget: BudgetId;
  /** With an owner, the type of its work, which says the budget when the owner has none. */
  readonly "work-type"?: string;
  /** Percent of each pool on which it reserves room or goes on a loan. */
  readonly parts: Readonly<Record<PoolId, number>>;
  /** The ready release that each of some pools is reserved against, in the place of the budget's share. */
  readonly releases?: Readonly<Record<PoolId, string>>;
  /** True for a start's reservation, which also counts against other starts on its budget's share. */
  readonly isReservation?: boolean;
  /** Other runs of the same thread recorded in `TurnStore`, used to split interval charges by time for a reservation. */
  readonly otherRuns?: readonly RunSpan[];
}

/** Why a thread waits, since when and until when. */
export interface Waits {
  readonly since: Seconds;
  /** The pool on which it was held, kept also when nothing blocks it right now. */
  readonly pool: PoolId;
  readonly reasons: readonly Blocker[];
  readonly reopens: Reopening | null;
  /** The model that it is set to, which says what it is expected to use. */
  readonly model: string | null;
}

/**
 * What Broam remembers of a thread from when one of its runs was refused until nothing of it waits any more. The design
 * has what moves it from one state to the next, in `remembering-a-held-thread`.
 */
export interface Wait extends Waits {
  readonly workspace: string;
  readonly thread: string;
  /** The run after which it waits, and when T3 Code began that, by its own clock. */
  readonly run: string;
  readonly began: Milliseconds;
  readonly state: "waiting" | "sent" | "left" | "passed";
  /** True once Broam confirmed this held run was begun by a person, so automatic moves skip it while this wait lasts. */
  readonly isPersonRun?: boolean;
  /** True when automation began this held run, so narrowed gates still apply while reviewing holds and releasing it. */
  readonly isAutomation?: boolean;
  /** Highest move number already ended locally for this wait, so stale moves never dispatch before the worker writes `ended_at`. */
  readonly endedMove?: number;
}

/**
 * The single authoritative state of a thread's `need.ask` question in `TurnStore`, written synchronously by the
 * process that decides. A press in `Store.thread_need` whose `number` is larger than this row's is still pending.
 */
export interface Question {
  readonly workspace: string;
  readonly thread: string;
  /** Order number of the `thread_need` press this row tracks. */
  readonly number: number;
  /** Held run named by a held-thread press, or `null` for a draft press. */
  readonly heldRun: string | null;
  /** Exact message ID of the question. */
  readonly message: string;
  /** T3 Code run ID of the question turn once admitted, or `null` if ended before running. */
  readonly run: string | null;
  /** When the question run began in milliseconds, or `null` before admission. */
  readonly began: Milliseconds | null;
  /** Coding agent, conversation digest, model, and Broam admission clock of the admitted question run, kept so the bound survives restarts without clock skew or reading T3 Code. */
  readonly agent: CodingAgent | null;
  readonly session: string | null;
  readonly model: string | null;
  readonly boundFrom: Milliseconds | null;
  /** `asked`: admitted and running; `owed`: ask run ended (by any end), carry-on owed; `gone`: retired or satisfied. */
  readonly state: "asked" | "owed" | "gone";
}

/** A conversation of Claude Code or Codex that Broam wants the gateway to refuse. */
export interface Hold {
  readonly id: string;
  readonly workspace: string;
  readonly thread: string;
  readonly agent: CodingAgent;
  /** The name by which Xolotl knows the conversation. */
  readonly session: string;
  /** Every client key of its workspace. Its coding agent uses one of them, and a hold for another refuses nothing. */
  readonly clients: readonly string[];
  /** By which model it is decided whether it is blocked. */
  readonly model: string | null;
  /** The pool on which it was held. */
  readonly pool: PoolId;
  readonly reason: string;
  readonly reopensAt: Seconds;
  /** Since when Broam believes that the conversation is quiet, on Xolotl's holds clock (translated once when established). */
  readonly quietSince: Milliseconds | null;
  /** When the hook that asked for it stops waiting, on Xolotl's holds clock (translated once when asked). */
  readonly waitsUntil: Milliseconds | null;
  /** When the hook that asked for it began, on Xolotl's holds clock (`null` when no hook asked, on Xolotl older than 0.9.5, or once the hold stands). */
  readonly hookAskedAt?: Milliseconds | null;
  /** When it was asked for first, on Broam's wall clock. Nothing was refused because of it before that. */
  readonly askedAt: Milliseconds;
  /** Whether Xolotl has taken it up. */
  readonly isUp: boolean;
  /** True when automation began the held turn, so narrowed gates still hold it during reviews. */
  readonly isAutomation?: boolean;
  /** True when the turn is refused for good, because its start lost its ready work. No room ends such a hold, and its thread waits for nothing. */
  readonly isForGood?: boolean;
}
