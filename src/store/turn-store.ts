import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Seconds } from "../pools/types.ts";
import type { Claim, Decided, Hold, Milliseconds, Wait } from "../turns/types.ts";
import { Database, type Row } from "./database.ts";

const SCHEMA = `
-- What was decided about each run: "admitted", "refused" or "paused", and since when its conversation was off hold then, in milliseconds.
CREATE TABLE IF NOT EXISTS turn (
  workspace TEXT NOT NULL, run TEXT NOT NULL, thread TEXT NOT NULL, decision TEXT NOT NULL, at INTEGER NOT NULL, why TEXT, clearSince INTEGER,
  PRIMARY KEY (workspace, run)
) STRICT, WITHOUT ROWID;
-- What is remembered of a thread of which something waits: "waiting", "sent", "left" or "passed", after a run that began at a time in milliseconds. "reasons" and "reopens" are JSON, as an answer gives them.
CREATE TABLE IF NOT EXISTS wait (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL, began INTEGER NOT NULL, state TEXT NOT NULL,
  since INTEGER NOT NULL, reasons TEXT NOT NULL, reopens TEXT, model TEXT,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
-- The conversations that Broam has or had on hold in the gateway. "state" is "asked", "up", "ending" while the gateway can still have it, or "gone" at a time in milliseconds. "hold" is JSON: {id, workspace, thread, agent, session, clients: [text], model, reason, reopensAt, quietSince, waitsUntil, askedAt, isUp}.
CREATE TABLE IF NOT EXISTS hold (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, state TEXT NOT NULL, gone_at INTEGER, hold TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS hold_of_thread ON hold (workspace, thread);
CREATE INDEX IF NOT EXISTS hold_there ON hold (state) WHERE state <> 'gone';
-- What is set aside for each run that goes on a loan. "run" is NULL until T3 Code shows it, and "after" is the thread's latest run before it. "parts" is JSON: {pool: percent}.
CREATE TABLE IF NOT EXISTS claim (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT, after TEXT, at INTEGER NOT NULL, ended_at INTEGER, budget TEXT NOT NULL, parts TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS claim_of_run ON claim (workspace, thread, coalesce(run, ''));
-- When a hook of a provider instance asked last, in milliseconds, how many turns went ahead without asking since, and when the first of them began. The row without an instance has when the setup command ran.
CREATE TABLE IF NOT EXISTS asking (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, at INTEGER NOT NULL, unasked INTEGER NOT NULL, since INTEGER,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
-- Which overrides a thread's agent has already been told about, and by which message or note.
CREATE TABLE IF NOT EXISTS override_told (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, override_id TEXT NOT NULL, via TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, override_id)
) STRICT, WITHOUT ROWID;
-- Which override IDs a dispatched Broam message names, until its run actually begins (or the dispatch is refused).
CREATE TABLE IF NOT EXISTS override_message (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, message TEXT NOT NULL, override_id TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, message, override_id)
) STRICT, WITHOUT ROWID;
`;

/**
 * What was decided about turns, and what is on hold because of it. It is in a file of its own, so that a hook waits for
 * nobody who writes something else. One process has that file, and so everything in the folder.
 */
export class TurnStore {
  readonly #db: Database;

  constructor(folder: string | null) {
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(folder === null ? null : join(folder, "turns.db"), SCHEMA, "alone");
  }

  close(): void {
    this.#db.close();
  }

  decided(workspace: string, run: string): Decided | null {
    const row = this.#db.get("SELECT * FROM turn WHERE workspace = ? AND run = ?", workspace, run);
    return row === undefined ? null : ({ ...row } as unknown as Decided);
  }

  /** Keeps what was decided about a run, in the place of what was, and with it what its thread waits for after it, unless it waits after a later one. */
  decide({ workspace, run, thread, decision, at, why, clearSince }: Decided, wait: Wait | null = null): void {
    this.#db.transaction(() => {
      this.#db.run("INSERT INTO turn VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET decision = excluded.decision, at = excluded.at, why = excluded.why, clearSince = excluded.clearSince", workspace, run, thread, decision, at, why, clearSince);
      if (wait !== null) {
        if ((this.wait(workspace, thread)?.began ?? 0) <= wait.began) this.keepWait(wait);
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

  keepWait({ workspace, thread, run, began, state, since, reasons, reopens, model }: Wait): void {
    this.#db.run("INSERT OR REPLACE INTO wait VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", workspace, thread, run, began, state, since, JSON.stringify(reasons), reopens === null ? null : JSON.stringify(reopens), model);
  }

  /** Puts something in the place of what was remembered, or nothing with `null`. Something newer can have come while Broam waited for an answer, and that stays. */
  moveWait({ workspace, thread, run, state }: Wait, to: Wait | null): void {
    this.#db.transaction(() => {
      const isThere = this.#db.run("DELETE FROM wait WHERE workspace = ? AND thread = ? AND run = ? AND state = ?", workspace, thread, run, state) > 0;
      if (isThere && to !== null) this.keepWait(to);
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
    return this.#db.all("SELECT workspace, thread, run, after, at, ended_at AS endedAt, budget, parts FROM claim ORDER BY at, rowid").map((row) => ({ ...(row as unknown as Claim), parts: JSON.parse(row["parts"] as string) as Claim["parts"] }));
  }

  /** Puts a claim in the place of another one, or of none. Without `to`, that one is gone. */
  moveClaim(from: Pick<Claim, "workspace" | "thread" | "run">, to?: Claim): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM claim WHERE workspace = ? AND thread = ? AND run IS ?", from.workspace, from.thread, from.run);
      if (to !== undefined) this.#db.run("INSERT OR REPLACE INTO claim VALUES (?, ?, ?, ?, ?, ?, ?, ?)", to.workspace, to.thread, to.run, to.after, to.at, to.endedAt, to.budget, JSON.stringify(to.parts));
    });
  }

  // Whether the hooks of each provider instance ask.

  hookAsked(workspace: string, instance: string, at: Milliseconds): void {
    this.#db.run("INSERT INTO asking VALUES (?, ?, ?, 0, NULL) ON CONFLICT DO UPDATE SET at = excluded.at, unasked = 0, since = NULL", workspace, instance, at);
  }

  /** Forgets what is known of a workspace's provider instances, and keeps when that was. */
  setupRan(workspace: string, at: Milliseconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM asking WHERE workspace = ?", workspace);
      this.#db.run("INSERT INTO asking VALUES (?, '', ?, 0, NULL)", workspace, at);
    });
  }

  /** Counts a turn that did not ask, by when it began. */
  wentAhead(workspace: string, instance: string, began: Seconds): void {
    this.#db.run("INSERT INTO asking VALUES (?, ?, 0, 1, ?) ON CONFLICT DO UPDATE SET unasked = unasked + 1, since = min(coalesce(since, excluded.since), excluded.since)", workspace, instance, began);
  }

  /** When a hook of a provider instance asked last, or the setup command ran since. */
  lastAsked(workspace: string, instance: string): Milliseconds {
    return this.#db.get("SELECT coalesce(max(at), 0) AS at FROM asking WHERE workspace = ? AND instance IN (?, '')", workspace, instance)!["at"] as Milliseconds;
  }

  asking(workspace: string): { readonly instance: string; readonly unasked: number; readonly since: Seconds | null }[] {
    return this.#db.all("SELECT instance, unasked, since FROM asking WHERE workspace = ?", workspace) as unknown as { instance: string; unasked: number; since: Seconds | null }[];
  }

  /** Which message or note told a thread's agent about an override, or `null` when it has not been told yet. */
  overrideToldBy(workspace: string, thread: string, overrideId: string): string | null {
    const row = this.#db.get("SELECT via FROM override_told WHERE workspace = ? AND thread = ? AND override_id = ?", workspace, thread, overrideId);
    return row === undefined ? null : (row["via"] as string);
  }

  /** Whether a thread's agent has already been told about an override. */
  isOverrideTold(workspace: string, thread: string, overrideId: string): boolean {
    return this.overrideToldBy(workspace, thread, overrideId) !== null;
  }

  /** Remembers that a thread's agent was told about these overrides, and by which message or note. */
  markOverrideTold(workspace: string, thread: string, overrideIds: readonly string[], via: string): void {
    this.#db.transaction(() => {
      for (const id of overrideIds) {
        this.#db.run("INSERT INTO override_told VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", workspace, thread, id, via);
        this.#db.run("DELETE FROM override_message WHERE workspace = ? AND thread = ? AND override_id = ?", workspace, thread, id);
      }
    });
  }

  /** Remembers which override IDs a dispatched Broam message names, until its run actually begins. */
  keepOverrideMessage(workspace: string, thread: string, message: string, overrideIds: readonly string[]): void {
    this.#db.transaction(() => {
      for (const id of overrideIds) this.#db.run("INSERT INTO override_message VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", workspace, thread, message, id);
    });
  }

  /** The override IDs named in a dispatched Broam message that has not begun yet. */
  overrideMessage(workspace: string, thread: string, message: string): string[] {
    return this.#db.all("SELECT override_id FROM override_message WHERE workspace = ? AND thread = ? AND message = ?", workspace, thread, message).map(({ override_id }) => override_id as string);
  }

  /** Whether any dispatched Broam override message for this thread is still waiting for its run to begin. */
  hasOverrideMessages(workspace: string, thread: string): boolean {
    return this.#db.get("SELECT 1 FROM override_message WHERE workspace = ? AND thread = ? LIMIT 1", workspace, thread) !== undefined;
  }

  /** Forgets the pending override IDs of a dispatched Broam message once its run has begun or its dispatch was refused. */
  dropOverrideMessage(workspace: string, thread: string, message: string): void {
    this.#db.run("DELETE FROM override_message WHERE workspace = ? AND thread = ? AND message = ?", workspace, thread, message);
  }

  /** Forgets what was decided before a time, and the holds that were gone by then of threads of which nothing waits. */
  forget(before: Seconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM turn WHERE at < ?", before);
      this.#db.run("DELETE FROM hold WHERE state = 'gone' AND gone_at < ? AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = hold.workspace AND wait.thread = hold.thread)", before * 1000);
    });
  }
}

const waitOf = ({ reasons, reopens, ...row }: Row): Wait => ({ ...(row as unknown as Wait), reasons: JSON.parse(reasons as string) as Wait["reasons"], reopens: reopens === null ? null : (JSON.parse(reopens as string) as Wait["reopens"]) });
