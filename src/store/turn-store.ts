import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";

import type { Release, Root } from "../allowances/releases.ts";
import type { BudgetId, Gate, GateState, KnownProvider, PoolId, ReadyWork, StartId } from "../interface/v0-2/http-api.generated.ts";
import { intervalAt, WEEK, type Seconds } from "../pools/types.ts";
import type { StartStatus, StoredStart } from "../starts/types.ts";
import { classifyRunSpan, runOriginOf, type QuestionHeldRunOf } from "../turns/origin.ts";
import type { Claim, Decided, Hold, Milliseconds, Model, PendingSend, Question, RunOrigin, RunSpan, RunSpanKind, StoredRunSpan, ThreadRead, Wait } from "../turns/types.ts";
import { Database, type Row, type Tables } from "./database.ts";
import { takeTurns } from "./from-0-2.ts";
import type { Notice } from "../sources/nats.ts";
import { TABLES as STORE_TABLES, type StoredNeed } from "./store.ts";

/** A release with what is known of the work that it was made for. */
export interface StoredRelease extends Release {
  readonly work: ReadyWork;
  readonly launchNumber: number;
  /** Whether a workspace is told to begin the work. */
  readonly launches: boolean;
  /** Whether a run with its launch ID has begun. */
  readonly hasBegun: boolean;
  readonly isDone: boolean;
}

/** For how long an event that was sent is remembered, so that it is not sent again. Nothing that is said once comes up again after that. */
const NOTICES_KEPT = 5 * WEEK;

/** A T3 Code thread detail read paired with the single Broam timestamp taken right after the answer arrived. */
export interface ObservedRead {
  readonly found: ThreadRead | null;
  readonly at: Seconds;
}

/**
 * Awaits a T3 Code thread read and dates what Broam sees at the single moment the answer has arrived on Broam's wall
 * clock (`Seconds`), never when the read was sent. Every begin, end, admission, and span written from the look uses
 * the returned `at` (distinct from `Turns.clock()`'s pre-wait `(mono, wall)` pair used for monotonic hold timing).
 */
export async function readObserved(
  read: () => Promise<ThreadRead | null | undefined>,
  now: () => Seconds,
): Promise<ObservedRead | undefined> {
  const found = await read();
  return found === undefined ? undefined : { found, at: now() };
}

/**
 * Updates `run_span` and any unended starts from a direct T3 Code thread detail read (`ThreadRead`).
 * Every run is judged solely by its own ID and state: a run begins only when T3 Code reports it has begun (or its hook
 * asked for it), is classified strictly from its message ID via `classifyRunSpan` (without marking hook admission), and
 * ends only when T3 Code gives that run a final state or deletes the thread. Archived threads are read like any other.
 * Queued runs, unknown states, and final runs that never began never create a span or touch another run.
 */
export function recordRunsFromRead(
  store: Pick<TurnStore, "recordRunBegan" | "recordRunEnded" | "endThreadRuns" | "unendedStartsForThread" | "markStartRunEnded" | "markDelegatedChildGone"> & Partial<Pick<TurnStore, "decided" | "question" | "startsOfThread" | "pendingSendsOfThread" | "deletePendingSend">>,
  workspace: string,
  found: ThreadRead,
  at: Seconds,
  hookPresentRunId: string | null = null,
  options?: {
    readonly skipBeginRunId?: string | null;
    readonly providerOf?: (instance: string) => KnownProvider | null;
    readonly presses?: readonly Pick<StoredNeed, "number" | "heldRun" | "messageId">[];
    readonly questionHeldRun?: QuestionHeldRunOf;
  },
): boolean {
  const threadId = found.thread.id;
  if (found.isDeleted === true) {
    const ended = store.endThreadRuns(workspace, threadId, at);
    store.markDelegatedChildGone(workspace, threadId);
    return ended;
  }
  const endedIds = new Set<string>();
  const spanContext = {
    question: store.question?.(workspace, threadId) ?? null,
    presses: options?.presses ?? [],
    starts: store.startsOfThread?.(workspace, threadId) ?? [],
  };
  const pendingSends = store.pendingSendsOfThread?.(workspace, threadId) ?? [];
  const pendingMessages = new Set(pendingSends.map(({ messageId }) => messageId));
  let endedAny = false;
  for (const r of found.runs) {
    if (r.isOver) {
      if (store.recordRunEnded(workspace, threadId, r.id, at, r.endedAt)) endedAny = true;
      endedIds.add(r.id);
    } else if (r.id !== options?.skipBeginRunId && (r.hasBegun || (hookPresentRunId !== null && r.id === hookPresentRunId))) {
      const decided = store.decided?.(workspace, r.id) ?? null;
      if (decided?.decision === "refused" || decided?.decision === "paused" || (decided === null && r.limit !== null)) continue;
      const { kind, needNumber } = classifyRunSpan(r, spanContext);
      const origin: RunOrigin =
        pendingMessages.has(r.message)
          ? "automation"
          : runOriginOf(found.runs, r.id, spanContext.starts, options?.questionHeldRun, kind);
      store.recordRunBegan(workspace, threadId, r.id, at, {
        provider: options?.providerOf?.(r.instance) ?? null,
        model: r.model,
        origin,
        kind,
        needNumber,
        needAdmittedAt: null,
        beganMs: r.began,
      });
    }
  }
  for (const pending of pendingSends) {
    const own = found.runs.find((r) => r.message === pending.messageId);
    if (own === undefined) continue;
    if (own.isOver) {
      if (store.deletePendingSend?.(workspace, threadId, pending.messageId)) endedAny = true;
    } else if (own.id !== options?.skipBeginRunId && (own.hasBegun || (hookPresentRunId !== null && own.id === hookPresentRunId))) {
      const decided = store.decided?.(workspace, own.id) ?? null;
      const dropped = store.deletePendingSend?.(workspace, threadId, pending.messageId) === true;
      if (dropped && (decided?.decision === "refused" || decided?.decision === "paused" || (decided === null && own.limit !== null))) endedAny = true;
    }
  }
  for (const start of store.unendedStartsForThread(workspace, threadId)) {
    if (start.runId !== null && endedIds.has(start.runId)) {
      store.markStartRunEnded(start.id, at);
      const run = found.run(start.runId);
      store.recordRunEnded(workspace, threadId, start.runId, at, run?.endedAt ?? at * 1000);
      endedAny = true;
    }
  }
  return endedAny;
}

/** What an admitted start handed over for a thread: the models it allowed, and the message IDs that start it. */
export interface ThreadStart {
  readonly workspace: string;
  readonly thread: string;
  readonly models: readonly Model[];
  readonly messageIds: readonly string[];
  readonly at: Seconds;
}

/** One admitted start recorded for a thread, with the message and run IDs that identify its own run. */
export interface ThreadStartRecord {
  readonly models: readonly Model[];
  readonly messageId: string | null;
  readonly runId: string | null;
  readonly at: Seconds;
}

/** Last observed gate state (or `"removed"` for a removed budget) and publication acknowledgement for one `(budget, pool)` gate. */
export type StoredGateState =
  | {
      readonly budget: BudgetId;
      readonly pool: PoolId;
      readonly state: GateState;
      readonly number: number;
      readonly at: Seconds;
      readonly gate: Gate;
      readonly publishedNumber: number;
    }
  | {
      readonly budget: BudgetId;
      readonly pool: PoolId;
      readonly state: "removed";
      readonly number: number;
      readonly at: Seconds;
      readonly gate: null;
      readonly publishedNumber: number;
    };

const SCHEMA = `
-- What was decided about each run: "admitted", "refused", "paused" or "asked", and since when its conversation was off hold then, in milliseconds. "end_acted" is 1 once POST /v1/turn-ends acted on an "asked" run.
CREATE TABLE IF NOT EXISTS turn (
  workspace TEXT NOT NULL, run TEXT NOT NULL, thread TEXT NOT NULL, decision TEXT NOT NULL, at INTEGER NOT NULL, why TEXT, clearSince INTEGER, end_acted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace, run)
) STRICT, WITHOUT ROWID;
-- What is remembered of a thread of which something waits: "waiting", "sent", "left" or "passed", after a run that began at a time in milliseconds. "reasons" and "reopens" are JSON, as an answer gives them. "is_person" is 1 once Broam confirmed the held run was begun by a person rather than automation. "ended_move" is the highest move number already ended locally for this wait.
CREATE TABLE IF NOT EXISTS wait (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL, began INTEGER NOT NULL, state TEXT NOT NULL,
  since INTEGER NOT NULL, pool TEXT NOT NULL, reasons TEXT NOT NULL, reopens TEXT, model TEXT,
  is_person INTEGER NOT NULL DEFAULT 0, is_automation INTEGER NOT NULL DEFAULT 0, ended_move INTEGER,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
-- The conversations that Broam has or had on hold in the gateway. "state" is "asked", "up", "ending" while the gateway can still have it, or "gone" at a time in milliseconds. "hold" is JSON: {id, workspace, thread, agent, session, clients: [text], model, reason, reopensAt, quietSince, waitsUntil, askedAt, isUp}.
CREATE TABLE IF NOT EXISTS hold (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, state TEXT NOT NULL, gone_at INTEGER, hold TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS hold_of_thread ON hold (workspace, thread);
CREATE INDEX IF NOT EXISTS hold_there ON hold (state) WHERE state <> 'gone';
-- What is set aside for each run that goes on a loan or on a ready release, which "releases" names as JSON: {pool: release}. "run" is NULL until T3 Code shows it, and "after" is the thread's latest run before it. "parts" is JSON: {pool: percent}.
CREATE TABLE IF NOT EXISTS claim (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT, after TEXT, at INTEGER NOT NULL, ended_at INTEGER, budget TEXT NOT NULL, parts TEXT NOT NULL, releases TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS claim_of_run ON claim (workspace, thread, coalesce(run, ''));
-- Automated continuations, moves, and queue resumes that Broam dispatched and has not yet seen begin, keyed strictly by message ID.
CREATE TABLE IF NOT EXISTS pending_send (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL, budget TEXT NOT NULL, pools TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, message_id)
) STRICT, WITHOUT ROWID;
-- When a hook of a provider instance asked last, in milliseconds, how many turns went ahead without asking since, and when the first and the last of them began. The row without an instance has when the setup command ran.
CREATE TABLE IF NOT EXISTS asking (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, at INTEGER NOT NULL, unasked INTEGER NOT NULL, since INTEGER, latest INTEGER,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
-- Automated starts: waiting, admitted, withdrawn or taken. One record holds its models, IDs, reservation and run evidence.
CREATE TABLE IF NOT EXISTS start (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  is_named INTEGER NOT NULL DEFAULT 1,
  project TEXT,
  work_type TEXT NOT NULL,
  models TEXT NOT NULL,
  requested_thread TEXT,
  for_thread TEXT,
  delegated INTEGER NOT NULL,
  launch_id TEXT,
  workflow TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_asked_at INTEGER NOT NULL,
  admitted_at INTEGER,
  chosen_instance TEXT,
  chosen_model TEXT,
  thread_id TEXT,
  command_id TEXT,
  message_id TEXT,
  reserved TEXT NOT NULL,
  releases TEXT NOT NULL,
  run_id TEXT,
  run_began_at INTEGER,
  run_ended_at INTEGER,
  labelled_at INTEGER,
  withdrawn_at INTEGER,
  child_gone INTEGER NOT NULL DEFAULT 0,
  -- What is set aside for it of combined capacity, in US dollars. How often its thread was woken for it, how often in vain although it was told, when last, and from when on it is tried again.
  expected_usd REAL,
  wake_attempt INTEGER NOT NULL DEFAULT 0,
  delivered_unused_attempts INTEGER NOT NULL DEFAULT 0,
  woken_at INTEGER,
  next_try_at INTEGER,
  UNIQUE (workspace, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS start_of_thread ON start (workspace, thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS start_of_message ON start (workspace, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS start_of_launch ON start (launch_id) WHERE launch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS start_waiting ON start (created_at) WHERE status = 'waiting';
-- Those of a thread that is woken when there is room.
CREATE INDEX IF NOT EXISTS start_queued ON start (created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS start_waiting_active ON start (last_asked_at, created_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS start_reserved ON start (admitted_at) WHERE status = 'admitted' AND reserved <> '{}';
CREATE INDEX IF NOT EXISTS start_delegated_unmatched ON start (workspace, for_thread, request_id) WHERE delegated = 1 AND status = 'admitted' AND thread_id IS NULL;
CREATE INDEX IF NOT EXISTS start_delegated_seen ON start (workspace, thread_id) WHERE delegated = 1 AND thread_id IS NOT NULL;
-- Observed spans of runs per thread, shared by start reservations (by Broam clock seconds) and interval reserve accounting (by write-once ms timestamps gated by when Broam recorded them). kind ("ordinary", "start", "asked") and need_number follow strictly from the run's message ID; need_admitted_at is written once only when the begin hook admits a question run.
CREATE TABLE IF NOT EXISTS run_span (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL,
  provider TEXT, model TEXT, origin TEXT, kind TEXT NOT NULL DEFAULT 'ordinary',
  need_number INTEGER, need_admitted_at INTEGER, refused_at INTEGER,
  began_at INTEGER NOT NULL, ended_at INTEGER,
  began_ms INTEGER NOT NULL, ended_ms INTEGER,
  PRIMARY KEY (workspace, thread, run)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS run_span_of_thread ON run_span (workspace, thread, began_at);
-- Last known provider driver per T3 Code provider instance of each workspace, so restarts know custom instance providers before the server's catalog arrives.
CREATE TABLE IF NOT EXISTS workspace_driver (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, provider TEXT NOT NULL,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
-- One authoritative row per thread with a need question, written synchronously by the process that decides: "asked" (run admitted), "owed" (run over, carry-on owed), or "gone" (retired or satisfied).
CREATE TABLE IF NOT EXISTS question (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, number INTEGER NOT NULL,
  held_run TEXT, message TEXT NOT NULL, run TEXT, began INTEGER,
  agent TEXT, session TEXT, model TEXT, bound_from INTEGER, state TEXT NOT NULL,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
-- Present state of each budget's gate on each weekly pool and what was last acknowledged by NATS.
-- From 0.3.0 on a budget has one gate for all pools, whose "pool" is empty, and a pool's guard has an empty "budget". "gate" is NULL until the first pass has found a gate that an update took over.
-- One row per (budget, pool), updated in the transaction that finds a change so pending events never pile up.
CREATE TABLE IF NOT EXISTS gate_state (
  budget TEXT NOT NULL,
  pool TEXT NOT NULL,
  state TEXT NOT NULL,
  number INTEGER NOT NULL,
  at INTEGER NOT NULL,
  gate TEXT,
  published_number INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (budget, pool)
) STRICT, WITHOUT ROWID;
-- What ready work was given of what a weekly pool would leave over, in the order in which it was. "work" is what was marked, as JSON. "idle_since" is since when none of its threads runs. "launches" is 1 when a workspace is told to begin the work with the launch ID, and "has_begun" once a run with that ID has begun. "is_done" is 1 on the last one of a workflow that has left the order.
CREATE TABLE IF NOT EXISTS release (
  number INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, work TEXT NOT NULL,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL, ended_at INTEGER,
  has_run INTEGER NOT NULL DEFAULT 0, idle_since INTEGER, launch TEXT NOT NULL, launch_number INTEGER NOT NULL, launches INTEGER NOT NULL,
  has_begun INTEGER NOT NULL DEFAULT 0, is_done INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS release_of_item ON release (item, number);
-- Other events, each said once: when Broam first had it to say, the event as JSON, and whether NATS has acknowledged it.
CREATE TABLE IF NOT EXISTS notice (id TEXT PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
`;
/** A change of a table above also needs a migration here, as `Tables` says. */
export const TABLES: Tables = { name: "turns.db", mark: 0x42726d54, schema: SCHEMA, migrations: [
  // 0.2.0: when the last turn began that did not ask. Before, only the first was kept.
  "ALTER TABLE asking ADD COLUMN latest INTEGER; UPDATE asking SET latest = since;",
  // 0.3.0: budgets by their IDs, which `broam.db` has. So that one comes first, also when nobody has opened it yet.
  (db, { folder, now }) => {
    const store = new Database(folder, STORE_TABLES, "write", () => now);
    try {
      takeTurns(db, store, now);
    } finally {
      store.close();
    }
  },
] };

/**
 * What was decided about turns, and what is on hold because of it. It is in a file of its own, so that a hook waits for
 * nobody who writes something else. One process has that file, and so everything in the folder.
 */
export class TurnStore {
  readonly #db: Database;

  constructor(folder: string | null, now?: () => Seconds) {
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(folder, TABLES, "alone", now);
  }

  close(): void {
    this.#db.close();
  }

  transaction<Result>(work: () => Result): Result {
    return this.#db.transaction(work);
  }

  /** Is another number once something was written to one of these tables, so that what was read from them holds as long as it stays the same. */
  writesTo(...tables: readonly ("turn" | "claim" | "pending_send" | "start" | "run_span" | "release")[]): number {
    return this.#db.writesTo(tables);
  }

  decided(workspace: string, run: string): Decided | null {
    const row = this.#db.get("SELECT * FROM turn WHERE workspace = ? AND run = ?", workspace, run);
    return row === undefined ? null : decidedOf(row);
  }

  /** Marks that `POST /v1/turn-ends` has already acted on an `asked` run, returning whether this was the first time. */
  markEndActed(workspace: string, run: string): boolean {
    return this.#db.run("UPDATE turn SET end_acted = 1 WHERE workspace = ? AND run = ? AND decision = 'asked' AND end_acted = 0", workspace, run) > 0;
  }

  /** Keeps what was decided about a run, in the place of what was, and with it what its thread waits for after it, unless it waits after a later one. */
  decide({ workspace, run, thread, decision, at, why, clearSince, endActed }: Decided, wait: Wait | null = null): void {
    this.#db.transaction(() => {
      this.#db.run(
        "INSERT INTO turn VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET decision = excluded.decision, at = excluded.at, why = excluded.why, clearSince = excluded.clearSince, end_acted = max(turn.end_acted, excluded.end_acted)",
        workspace, run, thread, decision, at, why, clearSince, endActed ? 1 : 0,
      );
      if (decision === "refused" || decision === "paused") {
        this.#db.run(
          "UPDATE run_span SET refused_at = ? WHERE workspace = ? AND thread = ? AND run = ? AND refused_at IS NULL",
          at, workspace, thread, run,
        );
      }
      if (wait !== null) {
        const before = this.wait(workspace, thread);
        if ((before?.began ?? 0) <= wait.began) this.keepWait(preserveWait(before, wait));
      } else this.#db.run("DELETE FROM wait WHERE workspace = ? AND thread = ? AND run = ?", workspace, thread, run);
    });
  }

  // What is remembered of a thread of which something waits.

  wait(workspace: string, thread: string): Wait | null {
    const row = this.#db.get("SELECT * FROM wait WHERE workspace = ? AND thread = ?", workspace, thread);
    return row === undefined ? null : waitOf(row);
  }

  /** All of them, in the order in which they began to wait. */
  waits(): Wait[] {
    return this.#db.all("SELECT * FROM wait ORDER BY since, began, run").map(waitOf);
  }

  keepWait({ workspace, thread, run, began, state, since, pool, reasons, reopens, model, isPersonRun, isAutomation, endedMove }: Wait): void {
    this.#db.run(
      "INSERT OR REPLACE INTO wait VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      workspace, thread, run, began, state, since, pool, JSON.stringify(reasons), reopens === null ? null : JSON.stringify(reopens), model, isPersonRun ? 1 : 0, isAutomation ? 1 : 0, endedMove ?? null,
    );
  }

  /** Puts something in the place of what was remembered, or nothing with `null`. Something newer can have come while Broam waited for an answer, and that stays. */
  moveWait({ workspace, thread, run, state }: Wait, to: Wait | null): void {
    this.#db.transaction(() => {
      const before = this.wait(workspace, thread);
      if (before === null || before.run !== run || before.state !== state) return;
      this.#db.run("DELETE FROM wait WHERE workspace = ? AND thread = ? AND run = ? AND state = ?", workspace, thread, run, state);
      if (to !== null) this.keepWait(preserveWait(before, to));
    });
  }

  // Holds.

  /** The holds that the gateway has or can still have. */
  holds(): { readonly hold: Hold; readonly state: "asked" | "up" | "ending" }[] {
    return this.#db.all("SELECT hold, state FROM hold WHERE state <> 'gone'").map(({ hold, state }) => ({ hold: JSON.parse(hold as string) as Hold, state: state as "asked" | "up" | "ending" }));
  }

  /** The holds of a thread that Broam did not know to be gone at a time, also those that it asked for since. */
  holdsOf(workspace: string, thread: string, until: Milliseconds): Hold[] {
    return this.#db.all("SELECT hold FROM hold WHERE workspace = ? AND thread = ? AND coalesce(gone_at, ?3) >= ?3", workspace, thread, until).map(({ hold }) => JSON.parse(hold as string) as Hold);
  }

  keepHold(hold: Hold): void {
    this.#db.run("INSERT INTO hold VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT DO UPDATE SET state = excluded.state, hold = excluded.hold", hold.id, hold.workspace, hold.thread, hold.isUp ? "up" : "asked", JSON.stringify(hold));
  }

  /** Says that Broam has ended a hold, or with a time that the gateway has not got it any more. */
  endHold(id: string, goneAt: Milliseconds | null): void {
    this.#db.run("UPDATE hold SET state = ?, gone_at = ? WHERE id = ?", goneAt === null ? "ending" : "gone", goneAt, id);
  }

  // What runs that go on a loan have set aside.

  claims(): Claim[] {
    return this.#db.all("SELECT workspace, thread, run, after, at, ended_at AS endedAt, budget, parts, releases FROM claim ORDER BY at, rowid").map((row) => ({ ...(row as unknown as Claim), parts: JSON.parse(row["parts"] as string) as Claim["parts"], releases: JSON.parse(row["releases"] as string) as NonNullable<Claim["releases"]> }));
  }

  /** Puts a claim in the place of another one, or of none. Without `to`, that one is gone. */
  moveClaim(from: Pick<Claim, "workspace" | "thread" | "run">, to?: Claim): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM claim WHERE workspace = ? AND thread = ? AND run IS ?", from.workspace, from.thread, from.run);
      if (to !== undefined) this.#db.run("INSERT OR REPLACE INTO claim VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", to.workspace, to.thread, to.run, to.after, to.at, to.endedAt, to.budget, JSON.stringify(to.parts), JSON.stringify(to.releases ?? {}));
    });
  }

  /** Deletes every claim of a workspace that was removed, whether its run has begun or not. */
  removeClaims(workspace: string): void {
    this.#db.run("DELETE FROM claim WHERE workspace = ?", workspace);
  }

  // Automated continuations, moves, and queue resumes dispatched by Broam and not yet seen to begin, keyed by message ID.

  pendingSends(): PendingSend[] {
    return this.#db
      .all("SELECT workspace, thread, message_id AS messageId, at, budget, pools FROM pending_send ORDER BY at, message_id")
      .map((row) => ({ ...(row as unknown as PendingSend), pools: JSON.parse(row["pools"] as string) as readonly PoolId[] }));
  }

  pendingSendsOfThread(workspace: string, thread: string): PendingSend[] {
    return this.#db
      .all("SELECT workspace, thread, message_id AS messageId, at, budget, pools FROM pending_send WHERE workspace = ? AND thread = ? ORDER BY at, message_id", workspace, thread)
      .map((row) => ({ ...(row as unknown as PendingSend), pools: JSON.parse(row["pools"] as string) as readonly PoolId[] }));
  }

  pendingSendsOfWorkspace(workspace: string): PendingSend[] {
    return this.#db
      .all("SELECT workspace, thread, message_id AS messageId, at, budget, pools FROM pending_send WHERE workspace = ? ORDER BY at, message_id", workspace)
      .map((row) => ({ ...(row as unknown as PendingSend), pools: JSON.parse(row["pools"] as string) as readonly PoolId[] }));
  }

  putPendingSend({ workspace, thread, messageId, at, budget, pools }: PendingSend): void {
    if (pools.length === 0) return;
    this.#db.run(
      `INSERT INTO pending_send (workspace, thread, message_id, at, budget, pools)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, thread, message_id) DO UPDATE SET budget = excluded.budget, pools = excluded.pools`,
      workspace, thread, messageId, at, budget, JSON.stringify(pools),
    );
  }

  deletePendingSend(workspace: string, thread: string, messageId: string): boolean {
    return this.#db.run("DELETE FROM pending_send WHERE workspace = ? AND thread = ? AND message_id = ?", workspace, thread, messageId) > 0;
  }

  removePendingSends(workspace: string): boolean {
    return this.#db.run("DELETE FROM pending_send WHERE workspace = ?", workspace) > 0;
  }

  forgetPendingSends(before: Seconds): void {
    this.#db.run("DELETE FROM pending_send WHERE at <= ?", before);
  }

  // Whether the hooks of each provider instance ask.

  hookAsked(workspace: string, instance: string, at: Milliseconds): void {
    this.#db.run("INSERT INTO asking VALUES (?, ?, ?, 0, NULL, NULL) ON CONFLICT DO UPDATE SET at = excluded.at, unasked = 0, since = NULL, latest = NULL", workspace, instance, at);
  }

  /** Forgets what is known of a workspace's provider instances, and keeps when that was. */
  setupRan(workspace: string, at: Milliseconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM asking WHERE workspace = ?", workspace);
      this.#db.run("INSERT INTO asking VALUES (?, '', ?, 0, NULL, NULL)", workspace, at);
    });
  }

  /** Counts a turn that did not ask, by when it began. */
  wentAhead(workspace: string, instance: string, began: Seconds): void {
    this.#db.run("INSERT INTO asking VALUES (?, ?, 0, 1, ?, ?) ON CONFLICT DO UPDATE SET unasked = unasked + 1, since = min(coalesce(since, excluded.since), excluded.since), latest = max(coalesce(latest, excluded.latest), excluded.latest)", workspace, instance, began, began);
  }

  /** When a hook of a provider instance asked last, or the setup command ran since. */
  lastAsked(workspace: string, instance: string): Milliseconds {
    return this.#db.get("SELECT coalesce(max(at), 0) AS at FROM asking WHERE workspace = ? AND instance IN (?, '')", workspace, instance)!["at"] as Milliseconds;
  }

  /** What is known of each provider instance: when its hook asked last, or 0, how many turns went ahead since, and when the first and the last of them began. */
  asking(workspace: string): { readonly instance: string; readonly at: Milliseconds; readonly unasked: number; readonly since: Seconds | null; readonly latest: Seconds | null }[] {
    return this.#db.all("SELECT instance, at, unasked, since, latest FROM asking WHERE workspace = ?", workspace) as unknown as { instance: string; at: Milliseconds; unasked: number; since: Seconds | null; latest: Seconds | null }[];
  }

  // Starts (unified single record for start requests, admissions, reservations, run evidence, and thread models).

  putStart(start: StoredStart): void {
    this.#db.run(
      `INSERT INTO start (
        id, workspace, request_id, owner, work_type, models, requested_thread, for_thread, delegated, launch_id, workflow,
        status, created_at, last_asked_at, admitted_at, chosen_instance, chosen_model, thread_id, command_id, message_id,
        reserved, releases, run_id, run_began_at, run_ended_at, labelled_at, withdrawn_at, is_named, project
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        owner = excluded.owner,
        status = excluded.status,
        created_at = excluded.created_at,
        last_asked_at = excluded.last_asked_at,
        admitted_at = excluded.admitted_at,
        chosen_instance = excluded.chosen_instance,
        chosen_model = excluded.chosen_model,
        thread_id = excluded.thread_id,
        command_id = excluded.command_id,
        message_id = excluded.message_id,
        reserved = excluded.reserved,
        releases = excluded.releases,
        run_id = excluded.run_id,
        run_began_at = excluded.run_began_at,
        run_ended_at = excluded.run_ended_at,
        labelled_at = excluded.labelled_at,
        withdrawn_at = excluded.withdrawn_at`,
      start.id,
      start.workspace,
      start.requestId,
      start.owner,
      start.workType,
      JSON.stringify(start.models),
      start.requestedThread,
      start.forThread,
      start.delegated ? 1 : 0,
      start.launchId,
      start.workflow,
      start.status,
      start.createdAt,
      start.lastAskedAt,
      start.admittedAt,
      start.chosen?.instance ?? null,
      start.chosen?.model ?? null,
      start.threadId,
      start.commandId,
      start.messageId,
      JSON.stringify(start.reserved),
      JSON.stringify(start.releases),
      start.runId,
      start.runBeganAt,
      start.runEndedAt,
      start.labelledAt,
      start.withdrawnAt,
      start.isNamed ? 1 : 0,
      start.project,
    );
  }

  /** Re-inserts a start that was withdrawn or lost its place with a fresh `created_at` and new rowid so it queues anew at the back of the waiting line, even within the same second. */
  reviveStart(start: StoredStart): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM start WHERE id = ?", start.id);
      this.putStart(start);
    });
  }

  start(id: StartId): StoredStart | null {
    const row = this.#db.get("SELECT * FROM start WHERE id = ?", id);
    return row === undefined ? null : startRowOf(row);
  }

  startOfWorkspace(workspace: string, id: StartId): StoredStart | null {
    const row = this.#db.get("SELECT * FROM start WHERE workspace = ? AND id = ?", workspace, id);
    return row === undefined ? null : startRowOf(row);
  }

  startByRequest(workspace: string, requestId: string): StoredStart | null {
    const row = this.#db.get("SELECT * FROM start WHERE workspace = ? AND request_id = ?", workspace, requestId);
    return row === undefined ? null : startRowOf(row);
  }

  startByMessage(workspace: string, messageId: string): StoredStart | null {
    const row = this.#db.get("SELECT * FROM start WHERE workspace = ? AND message_id = ? ORDER BY coalesce(admitted_at, created_at) DESC, rowid DESC LIMIT 1", workspace, messageId);
    return row === undefined ? null : startRowOf(row);
  }

  /** Has a start lose its ready work for good. Its request ID is free again, because whoever asks with that next gets another start. */
  takeStart(id: StartId, at: Seconds): void {
    this.#db.run("UPDATE start SET status = 'taken', request_id = id, reserved = '{}', releases = '{}', withdrawn_at = ? WHERE id = ?", at, id);
  }

  /** The starts of a thread that lost their ready work. */
  takenStarts(workspace: string, thread: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND thread_id = ? AND status = 'taken'", workspace, thread).map(startRowOf);
  }

  startsByLaunch(launchId: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE launch_id = ? ORDER BY created_at ASC, rowid ASC", launchId).map(startRowOf);
  }

  waitingStarts(): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE status = 'waiting' ORDER BY created_at ASC, rowid ASC").map(startRowOf);
  }

  /** Only active waiting starts whose caller asked more recently than `askedAfter`, in FIFO order. */
  activeWaitingStarts(askedAfter: Seconds): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE status = 'waiting' AND last_asked_at > ? ORDER BY created_at ASC, rowid ASC", askedAfter).map(startRowOf);
  }

  /** Admitted starts currently holding a narrowed budget's one place (unbegun within the begin window, or with an unended run). */
  activeNarrowedStarts(unbegunAfter: Seconds): StoredStart[] {
    return this.#db
      .all(
        `SELECT * FROM start
         WHERE status = 'admitted' AND owner <> ''
           AND (
             (run_id IS NULL AND admitted_at > ?)
             OR (run_id IS NOT NULL AND run_ended_at IS NULL)
           )
         ORDER BY coalesce(admitted_at, created_at) ASC, rowid ASC`,
        unbegunAfter,
      )
      .map(startRowOf);
  }

  /**
   * Admitted starts that still hold a reservation. When `through` and `unbegunAfter` are provided, SQL filters to only
   * starts that can still be live (unbegun within the begin window, running, or ended in an interval not yet counted).
   */
  reservedStarts(through?: Seconds, unbegunAfter?: Seconds): StoredStart[] {
    if (through !== undefined && unbegunAfter !== undefined) {
      return this.#db
        .all(
          `SELECT * FROM start
           WHERE status = 'admitted' AND reserved <> '{}'
             AND (
               (run_id IS NULL AND admitted_at > ?)
               OR (run_id IS NOT NULL AND (run_ended_at IS NULL OR run_ended_at >= ?))
             )
           ORDER BY coalesce(admitted_at, created_at) ASC, rowid ASC`,
          unbegunAfter,
          intervalAt(through),
        )
        .map(startRowOf);
    }
    return this.#db.all("SELECT * FROM start WHERE status = 'admitted' AND reserved <> '{}' ORDER BY coalesce(admitted_at, created_at) ASC, rowid ASC").map(startRowOf);
  }

  /**
   * Durably clears `reserved` on starts whose reservation is over (expired before begin, ended and counted past
   * `through`, or admitted before the reserved pool's present period began — including unended orphaned runs after a
   * weekly reset) while keeping the start row intact for replays and automatic moves.
   */
  settleReservations(through: Seconds, unbegunBefore: Seconds, poolBeganAt: ReadonlyMap<PoolId, Seconds | null>, weekAgo: Seconds): number {
    return this.#db.transaction(() => {
      let settled = 0;
      settled += this.#db.run(
        "UPDATE start SET reserved = '{}' WHERE status = 'admitted' AND reserved <> '{}' AND run_id IS NULL AND admitted_at <= ?",
        unbegunBefore,
      );
      settled += this.#db.run(
        "UPDATE start SET reserved = '{}' WHERE status = 'admitted' AND reserved <> '{}' AND run_id IS NOT NULL AND run_ended_at IS NOT NULL AND run_ended_at < ?",
        intervalAt(through),
      );
      if (poolBeganAt.size > 0) {
        const rows = this.#db.all("SELECT id, admitted_at, reserved FROM start WHERE status = 'admitted' AND reserved <> '{}'");
        for (const row of rows) {
          const admittedAt = row["admitted_at"] as Seconds | null;
          if (admittedAt === null) continue;
          const reserved = JSON.parse(row["reserved"] as string) as Record<PoolId, number>;
          const kept: Record<PoolId, number> = {};
          let dropped = false;
          for (const [poolId, amount] of Object.entries(reserved)) {
            if (poolBeganAt.has(poolId)) {
              const beganAt = poolBeganAt.get(poolId)!;
              if (beganAt === null || admittedAt < beganAt) {
                dropped = true;
                continue;
              }
            } else if (admittedAt < weekAgo) {
              dropped = true;
              continue;
            }
            kept[poolId] = amount;
          }
          if (dropped) {
            this.#db.run("UPDATE start SET reserved = ? WHERE id = ?", JSON.stringify(kept), row["id"] as string);
            settled += 1;
          }
        }
      }
      this.#db.run(
        `DELETE FROM start
         WHERE delegated = 1 AND child_gone = 1 AND reserved = '{}'
           AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = start.workspace AND wait.thread = start.thread_id)
           AND NOT EXISTS (SELECT 1 FROM question WHERE question.workspace = start.workspace AND question.thread = start.thread_id AND question.state <> 'gone')`,
      );
      return settled;
    });
  }

  unbegunStartsForThread(workspace: string, thread: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND thread_id = ? AND status = 'admitted' AND run_id IS NULL ORDER BY admitted_at ASC, rowid ASC", workspace, thread).map(startRowOf);
  }

  unendedStartsForThread(workspace: string, thread: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND thread_id = ? AND run_id IS NOT NULL AND run_ended_at IS NULL", workspace, thread).map(startRowOf);
  }

  unendedStartsOfWorkspace(workspace: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND run_id IS NOT NULL AND run_ended_at IS NULL", workspace).map(startRowOf);
  }

  seenDelegatedStartsOfWorkspace(workspace: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND delegated = 1 AND thread_id IS NOT NULL", workspace).map(startRowOf);
  }

  seenDelegatedStartsForThread(workspace: string, thread: string): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE workspace = ? AND thread_id = ? AND delegated = 1", workspace, thread).map(startRowOf);
  }

  /** Marks a delegated child thread as deleted in T3 Code, removing its start row once no live reservation or wait holds it. */
  markDelegatedChildGone(workspace: string, thread: string): void {
    this.#db.transaction(() => {
      this.#db.run("UPDATE start SET child_gone = 1 WHERE workspace = ? AND thread_id = ? AND delegated = 1", workspace, thread);
      this.#db.run(
        `DELETE FROM start
         WHERE workspace = ? AND thread_id = ? AND delegated = 1 AND child_gone = 1 AND reserved = '{}'
           AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = start.workspace AND wait.thread = start.thread_id)
           AND NOT EXISTS (SELECT 1 FROM question WHERE question.workspace = start.workspace AND question.thread = start.thread_id AND question.state <> 'gone')`,
        workspace,
        thread,
      );
    });
  }

  unlabelledBegunStarts(): StoredStart[] {
    return this.#db.all("SELECT * FROM start WHERE run_id IS NOT NULL AND thread_id IS NOT NULL AND labelled_at IS NULL AND owner <> ''").map(startRowOf);
  }

  workflowStarts(since?: Seconds): StoredStart[] {
    if (since !== undefined) {
      return this.#db.all("SELECT * FROM start WHERE workflow IS NOT NULL AND created_at >= ? ORDER BY created_at ASC, rowid ASC", since).map(startRowOf);
    }
    return this.#db.all("SELECT * FROM start WHERE workflow IS NOT NULL ORDER BY created_at ASC, rowid ASC").map(startRowOf);
  }

  // Observed run spans per thread (write-once begin, write-once hook admission for `asked`, and write-once end), shared by start reservations and interval reserve accounting.

  recordRunBegan(
    workspace: string,
    thread: string,
    run: string,
    at: Seconds,
    details?: {
      readonly provider?: KnownProvider | null;
      readonly model?: string | null;
      readonly origin?: RunOrigin | null;
      readonly kind?: RunSpanKind;
      readonly needNumber?: number | null;
      readonly needAdmittedAt?: Seconds | null;
      readonly beganMs?: Milliseconds;
    },
  ): void {
    const provider = details?.provider ?? null;
    const model = details?.model ?? null;
    const origin = details?.origin ?? null;
    const kind = details?.kind ?? "ordinary";
    const needNumber = details?.needNumber ?? null;
    const needAdmittedAt = kind === "asked" ? (details?.needAdmittedAt ?? null) : null;
    const beganMs = details?.beganMs ?? at * 1000;
    this.#db.run(
      `INSERT INTO run_span (workspace, thread, run, provider, model, origin, kind, need_number, need_admitted_at, refused_at, began_at, ended_at, began_ms, ended_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL)
       ON CONFLICT (workspace, thread, run) DO UPDATE SET
         provider = coalesce(run_span.provider, excluded.provider),
         model = coalesce(run_span.model, excluded.model),
         origin = coalesce(run_span.origin, excluded.origin),
         need_admitted_at = CASE WHEN run_span.kind = 'asked' AND run_span.need_admitted_at IS NULL THEN excluded.need_admitted_at ELSE run_span.need_admitted_at END`,
      workspace, thread, run, provider, model, origin, kind, needNumber, needAdmittedAt, at, beganMs,
    );
  }

  recordRunEnded(workspace: string, thread: string, run: string, at: Seconds, endedMs?: Milliseconds | null): boolean {
    return this.#db.run(
      "UPDATE run_span SET ended_at = ?, ended_ms = ? WHERE workspace = ? AND thread = ? AND run = ? AND ended_at IS NULL",
      at, endedMs ?? at * 1000, workspace, thread, run,
    ) > 0;
  }

  runSpan(workspace: string, thread: string, run: string): StoredRunSpan | null {
    const row = this.#db.get(
      "SELECT workspace, thread, run, provider, model, origin, kind, need_number AS needNumber, need_admitted_at AS needAdmittedAt, refused_at AS refusedAt, began_at AS beganAt, ended_at AS endedAt, began_ms AS beganMs, ended_ms AS endedMs FROM run_span WHERE workspace = ? AND thread = ? AND run = ?",
      workspace, thread, run,
    );
    return row === undefined ? null : (row as unknown as StoredRunSpan);
  }

  unendedRunSpans(): StoredRunSpan[] {
    return this.#db
      .all("SELECT workspace, thread, run, provider, model, origin, kind, need_number AS needNumber, need_admitted_at AS needAdmittedAt, refused_at AS refusedAt, began_at AS beganAt, ended_at AS endedAt, began_ms AS beganMs, ended_ms AS endedMs FROM run_span WHERE ended_at IS NULL AND refused_at IS NULL ORDER BY began_at ASC, run ASC") as unknown as StoredRunSpan[];
  }

  unendedRunSpansOfThread(workspace: string, thread: string): string[] {
    return this.#db
      .all("SELECT run FROM run_span WHERE workspace = ? AND thread = ? AND ended_at IS NULL", workspace, thread)
      .map((row) => row["run"] as string);
  }

  unendedRunSpansOfWorkspace(workspace: string): { readonly thread: string; readonly run: string }[] {
    return this.#db.all("SELECT thread, run FROM run_span WHERE workspace = ? AND ended_at IS NULL", workspace) as unknown as { thread: string; run: string }[];
  }

  /** Ends every unended run, start, and pending Broam send of a thread once T3 Code has confirmed that thread was deleted. Returns `true` when any start, run span, or pending send ended. */
  endThreadRuns(workspace: string, thread: string, at: Seconds): boolean {
    const starts = this.#db.run("UPDATE start SET run_ended_at = coalesce(run_ended_at, ?) WHERE workspace = ? AND thread_id = ? AND run_id IS NOT NULL AND run_ended_at IS NULL", at, workspace, thread);
    const spans = this.#db.run("UPDATE run_span SET ended_at = ?, ended_ms = max(began_ms, ? * 1000) WHERE workspace = ? AND thread = ? AND ended_at IS NULL", at, at, workspace, thread);
    const pending = this.#db.run("DELETE FROM pending_send WHERE workspace = ? AND thread = ?", workspace, thread);
    return starts > 0 || spans > 0 || pending > 0;
  }

  runSpansOfThread(workspace: string, thread: string, from?: Seconds): RunSpan[] {
    if (from !== undefined) {
      return this.#db
        .all("SELECT run, began_at AS beganAt, ended_at AS endedAt FROM run_span WHERE workspace = ? AND thread = ? AND refused_at IS NULL AND (ended_at IS NULL OR ended_at >= ?) ORDER BY began_at ASC", workspace, thread, from) as unknown as RunSpan[];
    }
    return this.#db
      .all("SELECT run, began_at AS beganAt, ended_at AS endedAt FROM run_span WHERE workspace = ? AND thread = ? AND refused_at IS NULL ORDER BY began_at ASC", workspace, thread) as unknown as RunSpan[];
  }

  /** Every recorded run span, handed into counting on each pass for interval reserve accounting. */
  runSpans(): StoredRunSpan[] {
    return this.#db
      .all("SELECT workspace, thread, run, provider, model, origin, kind, need_number AS needNumber, need_admitted_at AS needAdmittedAt, refused_at AS refusedAt, began_at AS beganAt, ended_at AS endedAt, began_ms AS beganMs, ended_ms AS endedMs FROM run_span ORDER BY began_ms ASC, run ASC") as unknown as StoredRunSpan[];
  }

  touchStartAsked(id: StartId, at: Seconds): void {
    this.#db.run("UPDATE start SET last_asked_at = max(last_asked_at, ?) WHERE id = ?", at, id);
  }

  markStartBegun(id: StartId, threadId: string, runId: string, beganAt: Seconds, messageId: string | null, clearReserved: boolean): void {
    this.#db.run(
      `UPDATE start
       SET thread_id = coalesce(thread_id, ?),
           run_id = coalesce(run_id, ?),
           run_began_at = coalesce(run_began_at, ?),
           message_id = coalesce(message_id, ?),
           reserved = CASE WHEN ? = 1 THEN '{}' ELSE reserved END
       WHERE id = ?`,
      threadId, runId, beganAt, messageId, clearReserved ? 1 : 0, id,
    );
  }

  markStartRunEnded(id: StartId, endedAt: Seconds): void {
    this.#db.run("UPDATE start SET run_ended_at = coalesce(run_ended_at, ?) WHERE id = ? AND run_id IS NOT NULL", endedAt, id);
  }

  markStartLabelled(id: StartId, at: Seconds): void {
    this.#db.run("UPDATE start SET labelled_at = coalesce(labelled_at, ?) WHERE id = ?", at, id);
  }

  setStartMessageId(id: StartId, messageId: string): void {
    this.#db.run("UPDATE start SET message_id = coalesce(message_id, ?) WHERE id = ?", messageId, id);
  }

  endWorkspaceStarts(workspace: string, at: Seconds): void {
    this.#db.transaction(() => {
      this.#db.run("UPDATE start SET status = 'withdrawn', withdrawn_at = coalesce(withdrawn_at, ?) WHERE workspace = ? AND (status = 'waiting' OR (status = 'admitted' AND launch_id IS NOT NULL AND run_id IS NULL))", at, workspace);
      this.#db.run("UPDATE start SET reserved = '{}', run_ended_at = CASE WHEN run_id IS NOT NULL THEN coalesce(run_ended_at, ?) ELSE run_ended_at END WHERE workspace = ?", at, workspace);
      this.#db.run("UPDATE run_span SET ended_at = ?, ended_ms = max(began_ms, ? * 1000) WHERE workspace = ? AND ended_at IS NULL", at, at, workspace);
    });
  }

  saveWorkspaceDrivers(workspace: string, drivers: Readonly<Record<string, KnownProvider>>): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM workspace_driver WHERE workspace = ?", workspace);
      for (const [instance, provider] of Object.entries(drivers)) {
        this.#db.run("INSERT INTO workspace_driver VALUES (?, ?, ?)", workspace, instance, provider);
      }
    });
  }

  workspaceDrivers(workspace: string): Readonly<Record<string, KnownProvider>> {
    return Object.fromEntries(
      this.#db.all("SELECT instance, provider FROM workspace_driver WHERE workspace = ?", workspace).map(({ instance, provider }) => [instance as string, provider as KnownProvider]),
    );
  }

  /** Records the models and message IDs that an already-admitted start handed over for a thread in the unified `start` table. */
  saveStart({ workspace, thread, models, messageIds, at }: ThreadStart): void {
    this.#db.transaction(() => {
      const ids = messageIds.length === 0 ? [null] : messageIds;
      for (const messageId of ids) {
        const stem = randomBytes(8).toString("hex");
        this.putStart({
          id: `start-${stem}`,
          workspace,
          requestId: `recorded:${thread}:${stem}`,
          owner: "",
          isNamed: true,
          project: null,
          workType: "",
          models,
          requestedThread: thread,
          forThread: null,
          delegated: false,
          launchId: null,
          workflow: null,
          status: "admitted",
          createdAt: at,
          lastAskedAt: at,
          admittedAt: at,
          chosen: models[0] ?? null,
          threadId: thread,
          commandId: null,
          messageId,
          reserved: {},
          releases: {},
          runId: null,
          runBeganAt: null,
          runEndedAt: null,
          labelledAt: at,
          withdrawnAt: null,
        });
      }
    });
  }

  /** Every admitted start recorded for a thread, in chronological order, so each held run keeps only its own start's models. */
  startsOfThread(workspace: string, thread: string): ThreadStartRecord[] {
    return this.#db
      .all(
        "SELECT models, message_id, run_id, coalesce(admitted_at, created_at) AS at FROM start WHERE workspace = ? AND thread_id = ? AND status = 'admitted' ORDER BY coalesce(admitted_at, created_at) ASC, rowid ASC",
        workspace,
        thread,
      )
      .map((row) => ({
        models: JSON.parse(row["models"] as string) as Model[],
        messageId: row["message_id"] as string | null,
        runId: row["run_id"] as string | null,
        at: row["at"] as Seconds,
      }));
  }

  /** Models of the latest admitted start for a thread, together with all start message IDs recorded for it. */
  startOf(workspace: string, thread: string): ThreadStart | null {
    const rows = this.startsOfThread(workspace, thread);
    if (rows.length === 0) return null;
    const latest = rows.at(-1)!;
    const messageIds = [...new Set(rows.flatMap(({ messageId }) => (messageId !== null && messageId !== "" ? [messageId] : [])))];
    return {
      workspace,
      thread,
      models: latest.models,
      messageIds,
      at: latest.at,
    };
  }

  // Questions (`need.ask`).

  /** The authoritative question row for a thread, or `null` when none has been written yet. */
  question(workspace: string, thread: string): Question | null {
    const row = this.#db.get("SELECT * FROM question WHERE workspace = ? AND thread = ?", workspace, thread);
    return row === undefined ? null : questionOf(row);
  }

  /** Every thread's question row in the turn store. */
  questions(): Question[] {
    return this.#db.all("SELECT * FROM question").map(questionOf);
  }

  /** Writes a thread's question row synchronously, ignoring any stale older order number. */
  saveQuestion({ workspace, thread, number, heldRun, message, run, began, agent, session, model, boundFrom, state }: Question): void {
    this.#db.run(
      `INSERT INTO question VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, thread) DO UPDATE SET
         number = excluded.number, held_run = excluded.held_run, message = excluded.message,
         run = excluded.run, began = excluded.began, agent = excluded.agent,
         session = excluded.session, model = excluded.model, bound_from = excluded.bound_from, state = excluded.state
       WHERE excluded.number >= question.number`,
      workspace, thread, number, heldRun, message, run, began, agent, session, model, boundFrom, state,
    );
  }

  // Gate event state (one row per budget × weekly pool).

  gateStates(): StoredGateState[] {
    return this.#db
      .all("SELECT budget, pool, state, number, at, gate, published_number FROM gate_state WHERE state <> 'removed' ORDER BY budget ASC, pool ASC")
      .map(gateStateRowOf);
  }

  pendingGateStates(): StoredGateState[] {
    return this.#db
      .all("SELECT budget, pool, state, number, at, gate, published_number FROM gate_state WHERE published_number < number ORDER BY number ASC, budget ASC, pool ASC")
      .map(gateStateRowOf);
  }

  // What ready work was given.

  /** Every release that is kept, in the order in which they were made. */
  releases(): StoredRelease[] {
    return this.#db.all("SELECT * FROM release ORDER BY number").map((row): StoredRelease => {
      const [work, item] = [JSON.parse(row["work"] as string) as ReadyWork, row["item"] as string];
      return {
        id: `release-${row["number"]}`, item, work, amount: row["amount"] as number, at: row["at"] as Seconds, endedAt: row["ended_at"] as Seconds | null,
        limit: { provider: row["provider"] as KnownProvider, account: row["account"] as string, window: row["window"] as string },
        to: work.kind === "owner" ? { owner: work.owner } : { roots: this.#rootsOf(item) },
        hasRun: row["has_run"] === 1, idleSince: row["idle_since"] as Seconds | null, launch: row["launch"] as string, launchNumber: row["launch_number"] as number, launches: row["launches"] === 1, hasBegun: row["has_begun"] === 1, isDone: row["is_done"] === 1,
      };
    });
  }
  #rootsOf(item: string): Root[] {
    return this.#db.all("SELECT workspace, thread_id AS thread, run_began_at AS since FROM start WHERE run_began_at IS NOT NULL AND thread_id IS NOT NULL AND launch_id IN (SELECT launch FROM release WHERE item = ?) ORDER BY since", item) as unknown as Root[];
  }

  addRelease({ item, work, limit, amount, at, idleSince, launch, launchNumber, launches }: Pick<StoredRelease, "item" | "work" | "limit" | "amount" | "at" | "idleSince" | "launch" | "launchNumber" | "launches">): void {
    this.#db.run("INSERT INTO release (item, work, provider, account, window, amount, at, idle_since, launch, launch_number, launches) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", item, JSON.stringify(work), limit.provider, limit.account, limit.window, amount, at, idleSince, launch, launchNumber, launches ? 1 : 0);
  }

  /** Writes down what became of a release. */
  followRelease({ id, endedAt, hasRun, idleSince, hasBegun, isDone }: StoredRelease): void {
    this.#db.run("UPDATE release SET ended_at = ?, has_run = ?, idle_since = ?, has_begun = ?, is_done = ? WHERE number = ?", endedAt, hasRun ? 1 : 0, idleSince, hasBegun ? 1 : 0, isDone ? 1 : 0, Number(id.slice("release-".length)));
  }

  /** Keeps what there is to say now, each once: as it is now until it is sent, with since when. Forgets what is not so any more before anybody was told. Says whether something waits to be sent. */
  syncNotices(notices: readonly Notice[], at: Seconds): boolean {
    return this.#db.transaction(() => {
      const ids = JSON.stringify(notices.map(({ id }) => id));
      this.#db.run("DELETE FROM notice WHERE (published = 0 OR at < ?) AND id NOT IN (SELECT value FROM json_each(?))", at - NOTICES_KEPT, ids);
      for (const notice of notices) this.#db.run("INSERT INTO notice (id, at, event) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET event = json_set(excluded.event, '$.at', json_extract(event, '$.at')) WHERE published = 0", notice.id, at, JSON.stringify(notice));
      return this.pendingNotices().length > 0;
    });
  }

  pendingNotices(): Notice[] {
    return this.#db.all("SELECT event FROM notice WHERE published = 0 ORDER BY at, id").map(({ event }) => JSON.parse(event as string) as Notice);
  }

  /** The IDs of what was said, for as long as that is kept. */
  publishedNotices(): ReadonlySet<string> {
    return new Set(this.#db.all("SELECT id FROM notice WHERE published = 1").map(({ id }) => id as string));
  }

  markNoticePublished(id: string): void {
    this.#db.run("UPDATE notice SET published = 1 WHERE id = ?", id);
  }

  /**
   * Atomically compares the current gates with what was last recorded: seeds newly seen open gates without publishing,
   * increments a gate's sequence number in place whenever its state changes (without touching unchanged rows so pending
   * retries keep the exact same ID and payload), marks every recorded gate of a budget absent from `currentBudgets` as
   * `"removed"` (whether its pool is present or absent) so `broam.gate.removed` is published with the same retry
   * guarantees, leaves gates of surviving budgets on temporarily absent pools unchanged, and announces restored gates
   * anew when a removal is undone. Returns `true` when at least one gate has an unacknowledged change to publish.
   */
  syncGates(gates: readonly Gate[], currentBudgets: ReadonlySet<BudgetId>, at: Seconds): boolean {
    return this.#db.transaction(() => {
      const existing = new Map<string, { readonly budget: BudgetId; readonly pool: PoolId; readonly state: string; readonly number: number; readonly publishedNumber: number }>();
      for (const row of this.#db.all("SELECT budget, pool, state, number, published_number FROM gate_state")) {
        const budget = row["budget"] as BudgetId;
        const pool = row["pool"] as PoolId;
        existing.set(`${budget}\n${pool}`, {
          budget,
          pool,
          state: row["state"] as string,
          number: row["number"] as number,
          publishedNumber: row["published_number"] as number,
        });
      }
      const seen = new Set<string>();
      let hasPending = false;
      for (const gate of gates) {
        const key = `${gate.budget}\n${gate.pool}`;
        seen.add(key);
        const prev = existing.get(key);
        if (prev === undefined) {
          const number = gate.state === "open" ? 0 : 1;
          this.#db.run(
            "INSERT INTO gate_state (budget, pool, state, number, at, gate, published_number) VALUES (?, ?, ?, ?, ?, ?, 0)",
            gate.budget,
            gate.pool,
            gate.state,
            number,
            at,
            JSON.stringify(gate),
          );
          if (number > 0) hasPending = true;
        } else if (prev.state !== gate.state) {
          const next = prev.number + 1;
          this.#db.run(
            "UPDATE gate_state SET state = ?, number = ?, at = ?, gate = ? WHERE budget = ? AND pool = ?",
            gate.state,
            next,
            at,
            JSON.stringify(gate),
            gate.budget,
            gate.pool,
          );
          hasPending = true;
        } else if (prev.publishedNumber < prev.number) {
          hasPending = true;
        }
      }
      for (const [key, prev] of existing) {
        if (seen.has(key)) continue;
        if (prev.state === "removed") {
          if (prev.publishedNumber < prev.number) hasPending = true;
          continue;
        }
        if (!currentBudgets.has(prev.budget)) {
          const next = prev.number + 1;
          this.#db.run(
            "UPDATE gate_state SET state = 'removed', number = ?, at = ?, gate = NULL WHERE budget = ? AND pool = ?",
            next,
            at,
            prev.budget,
            prev.pool,
          );
          hasPending = true;
        } else if (prev.publishedNumber < prev.number) {
          hasPending = true;
        }
      }
      return hasPending;
    });
  }

  /** Records that NATS acknowledged the gate's event up through `number`. */
  markGatePublished(budget: BudgetId, pool: PoolId, number: number): void {
    this.#db.run(
      "UPDATE gate_state SET published_number = max(published_number, ?) WHERE budget = ? AND pool = ?",
      number,
      budget,
      pool,
    );
  }

  /** Forgets what was decided before a time, the holds that were gone by then of threads of which nothing waits, and everything of workspaces that are gone for good. */
  forget(before: Seconds, kept?: ReadonlySet<string>): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM turn WHERE at < ?", before);
      this.#db.run(
        `DELETE FROM run_span
         WHERE coalesce(ended_at, began_at) < ?
           AND NOT EXISTS (
             SELECT 1 FROM start
             WHERE start.workspace = run_span.workspace AND start.run_id = run_span.run AND start.run_ended_at IS NULL
           )`,
        before,
      );
      this.#db.run(
        `DELETE FROM hold
         WHERE state = 'gone' AND gone_at < ?
           AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = hold.workspace AND wait.thread = hold.thread)
           AND NOT EXISTS (SELECT 1 FROM question WHERE question.workspace = hold.workspace AND question.thread = hold.thread AND question.state <> 'gone')`,
        before * 1000,
      );
      this.#db.run(
        `DELETE FROM start
         WHERE (
           (delegated = 1 AND child_gone = 1 AND reserved = '{}')
           OR (
             coalesce(withdrawn_at, admitted_at, created_at) < ?
             AND NOT (status = 'waiting' AND last_asked_at >= ?)
             AND NOT (status = 'admitted' AND reserved <> '{}' AND run_id IS NOT NULL AND run_ended_at IS NULL)
             AND NOT (delegated = 1 AND thread_id IS NOT NULL AND child_gone = 0)
             AND NOT (status = 'admitted' AND launch_id IN (SELECT launch FROM release))
           )
         )
           AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = start.workspace AND wait.thread = start.thread_id)
           AND NOT EXISTS (SELECT 1 FROM question WHERE question.workspace = start.workspace AND question.thread = start.thread_id AND question.state <> 'gone')`,
        before, before,
      );
      // The last one of an item says which launch is its next.
      this.#db.run("DELETE FROM release WHERE at < ? AND ended_at IS NOT NULL AND EXISTS (SELECT 1 FROM release AS next WHERE next.item = release.item AND next.number > release.number)", before);
      if (kept !== undefined) {
        const list = JSON.stringify([...kept]);
        for (const table of ["turn", "wait", "asking", "start", "run_span", "workspace_driver", "question", "pending_send"]) this.#db.run(`DELETE FROM ${table} WHERE workspace NOT IN (SELECT value FROM json_each(?))`, list);
        this.#db.run("DELETE FROM hold WHERE state = 'gone' AND workspace NOT IN (SELECT value FROM json_each(?))", list);
      }
    });
  }

  /** Forgets everything remembered of a workspace that joined again after it had been removed. */
  forgetWorkspace(workspace: string): void {
    this.#db.transaction(() => {
      for (const table of ["turn", "wait", "asking", "start", "run_span", "workspace_driver", "question", "pending_send"]) this.#db.run(`DELETE FROM ${table} WHERE workspace = ?`, workspace);
      this.#db.run("DELETE FROM hold WHERE state = 'gone' AND workspace = ?", workspace);
    });
  }
}

const maxDefined = (a: number | undefined, b: number | undefined): number | undefined => (a !== undefined && b !== undefined ? Math.max(a, b) : (a ?? b));

const preserveWait = (before: Wait | null, next: Wait): Wait => {
  if (before === null || before.run !== next.run) return next;
  const isPersonRun = before.isPersonRun || next.isPersonRun;
  const isAutomation = before.isAutomation || next.isAutomation;
  const endedMove = maxDefined(before.endedMove, next.endedMove);
  return {
    ...next,
    ...(isPersonRun ? { isPersonRun: true } : {}),
    ...(isAutomation ? { isAutomation: true } : {}),
    ...(endedMove === undefined ? {} : { endedMove }),
  };
};

const decidedOf = ({ end_acted: endActed, ...row }: Row): Decided => ({
  ...(row as unknown as Decided),
  ...(endActed === 1 ? { endActed: true } : {}),
});

const questionOf = ({ held_run: heldRun, bound_from: boundFrom, ...row }: Row): Question => ({
  ...(row as unknown as Omit<Question, "heldRun" | "boundFrom">),
  heldRun: heldRun as string | null,
  boundFrom: boundFrom as Milliseconds | null,
});

const startRowOf = (row: Row): StoredStart => ({
  id: row["id"] as StartId,
  workspace: row["workspace"] as string,
  requestId: row["request_id"] as string,
  owner: row["owner"] as string,
  isNamed: row["is_named"] === 1,
  project: row["project"] as string | null,
  workType: row["work_type"] as string,
  models: JSON.parse(row["models"] as string) as Model[],
  requestedThread: row["requested_thread"] as string | null,
  forThread: row["for_thread"] as string | null,
  delegated: row["delegated"] === 1,
  launchId: row["launch_id"] as string | null,
  workflow: row["workflow"] as string | null,
  status: row["status"] as StartStatus,
  createdAt: row["created_at"] as Seconds,
  lastAskedAt: row["last_asked_at"] as Seconds,
  admittedAt: row["admitted_at"] as Seconds | null,
  chosen: row["chosen_instance"] === null ? null : { instance: row["chosen_instance"] as string, model: row["chosen_model"] as string },
  threadId: row["thread_id"] as string | null,
  commandId: row["command_id"] as string | null,
  messageId: row["message_id"] as string | null,
  reserved: JSON.parse(row["reserved"] as string) as Readonly<Record<PoolId, number>>,
  releases: JSON.parse(row["releases"] as string) as Readonly<Record<PoolId, string>>,
  runId: row["run_id"] as string | null,
  runBeganAt: row["run_began_at"] as Seconds | null,
  runEndedAt: row["run_ended_at"] as Seconds | null,
  labelledAt: row["labelled_at"] as Seconds | null,
  withdrawnAt: row["withdrawn_at"] as Seconds | null,
});

const gateStateRowOf = (row: Row): StoredGateState => {
  const base = {
    budget: row["budget"] as BudgetId,
    pool: row["pool"] as PoolId,
    number: row["number"] as number,
    at: row["at"] as Seconds,
    publishedNumber: row["published_number"] as number,
  };
  const state = row["state"] as GateState | "removed";
  if (state === "removed") return { ...base, state: "removed", gate: null };
  return { ...base, state, gate: JSON.parse(row["gate"] as string) as Gate };
};

const waitOf = ({ reasons, reopens, is_person: isPerson, is_automation: isAutomation, ended_move: endedMove, ...row }: Row): Wait => ({
  ...(row as unknown as Wait),
  reasons: JSON.parse(reasons as string) as Wait["reasons"],
  reopens: reopens === null ? null : (JSON.parse(reopens as string) as Wait["reopens"]),
  ...(isPerson === 1 ? { isPersonRun: true } : {}),
  ...(isAutomation === 1 ? { isAutomation: true } : {}),
  ...(endedMove == null ? {} : { endedMove: endedMove as number }),
});
