import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Seconds } from "../pools/types.ts";
import type { Decided, Hold, Milliseconds, Refusal, Told } from "../turns/types.ts";
import { Database, type Row } from "./database.ts";

const SCHEMA = `
-- What was decided about each run: "admitted", "refused" or "paused". "since" is when its thread began to be held. "reasons" and "reopens" are JSON, as an answer gives them. "continued" says how far Broam is with going on after it.
CREATE TABLE IF NOT EXISTS turn (
  workspace TEXT NOT NULL, run TEXT NOT NULL, thread TEXT NOT NULL,
  decision TEXT NOT NULL, at INTEGER NOT NULL, why TEXT, since INTEGER, reasons TEXT NOT NULL, reopens TEXT, continued TEXT,
  PRIMARY KEY (workspace, run)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS turn_of_thread ON turn (workspace, thread, at);
CREATE INDEX IF NOT EXISTS turn_held ON turn (since) WHERE since IS NOT NULL;
-- The conversations that Broam has on hold in the gateway or asked for, by their session there. "hold" is JSON: {id, workspace, thread, agent, session, clients: [text], model, reason, reopensAt, quietSince, waitsUntil, askedAt, isUp}.
CREATE TABLE IF NOT EXISTS hold (session TEXT PRIMARY KEY, workspace TEXT NOT NULL, hold TEXT NOT NULL) STRICT;
-- What a conversation was told when it was refused, from when until when in milliseconds. "until" is NULL for a hold that stands.
CREATE TABLE IF NOT EXISTS told (
  number INTEGER PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, session TEXT NOT NULL,
  reason TEXT NOT NULL, reopens_at INTEGER NOT NULL, since INTEGER NOT NULL, until INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS told_to_thread ON told (workspace, thread, since);
CREATE INDEX IF NOT EXISTS told_to_session ON told (session, since);
-- The requests that the gateway refused because of a hold, by its own number, each with when in milliseconds.
CREATE TABLE IF NOT EXISTS refusal (id INTEGER PRIMARY KEY, session TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS refusal_of_session ON refusal (session, at);
-- Whether the latest turn of a provider instance asked. "at" is when it began, in milliseconds. "unasked" is how many went ahead since the last one that asked, and "since" when the first of them began.
CREATE TABLE IF NOT EXISTS asking (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, at INTEGER NOT NULL, unasked INTEGER NOT NULL, since INTEGER,
  PRIMARY KEY (workspace, instance)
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
    return row === undefined ? null : decidedOf(row);
  }

  /** Keeps what was decided about a run, in the place of what was. */
  decide({ workspace, run, thread, decision, at, why, since, reasons, reopens, continued }: Decided): void {
    this.#db.run(
      "INSERT INTO turn VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET decision = excluded.decision, at = excluded.at, why = excluded.why, since = excluded.since, reasons = excluded.reasons, reopens = excluded.reopens, continued = excluded.continued",
      workspace, run, thread, decision, at, why, since, JSON.stringify(reasons), reopens === null ? null : JSON.stringify(reopens), continued,
    );
  }

  /** Since when a thread is held by what was decided about it last, or `null` when that let it go on. */
  heldSince(workspace: string, thread: string): Seconds | null {
    return (this.#db.get("SELECT since FROM turn WHERE workspace = ? AND thread = ? ORDER BY at DESC, since IS NOT NULL LIMIT 1", workspace, thread)?.["since"] as number | null | undefined) ?? null;
  }

  /** The runs after which a thread is held for as long as they are its latest, in the order in which that began. */
  heldRuns(): Decided[] {
    return this.#db.all("SELECT * FROM turn WHERE since IS NOT NULL ORDER BY since, at, run").map(decidedOf);
  }

  holds(): Hold[] {
    return this.#db.all("SELECT hold FROM hold").map(({ hold }) => JSON.parse(hold as string) as Hold);
  }

  /** Keeps a hold, and what it tells the conversation while it stands. The gateway can have taken it up some time before that is known. */
  keepHold(hold: Hold, now: Milliseconds): void {
    this.#db.transaction(() => {
      const { workspace, thread, session, reason, reopensAt, askedAt, isUp } = hold;
      this.#db.run("INSERT INTO hold VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET workspace = excluded.workspace, hold = excluded.hold", session, workspace, JSON.stringify(hold));
      if (!isUp) return;
      const last = this.#db.get("SELECT reason, reopens_at FROM told WHERE session = ? AND until IS NULL", session);
      if (last?.["reason"] === reason && last["reopens_at"] === reopensAt) return;
      this.#db.run("UPDATE told SET until = ? WHERE session = ? AND until IS NULL", now, session);
      this.addTold({ workspace, thread, session, reason, reopensAt, since: last === undefined ? askedAt : now, until: null });
    });
  }

  dropHold(session: string, now: Milliseconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM hold WHERE session = ?", session);
      this.#db.run("UPDATE told SET until = ? WHERE session = ? AND until IS NULL", now, session);
    });
  }

  addTold({ workspace, thread, session, reason, reopensAt, since, until }: Told): void {
    this.#db.run("INSERT INTO told (workspace, thread, session, reason, reopens_at, since, until) VALUES (?, ?, ?, ?, ?, ?, ?)", workspace, thread, session, reason, reopensAt, since, until);
  }

  /** What a thread's conversations were told at some time between two, also in part. */
  toldTo(workspace: string, thread: string, from: Milliseconds, to: Milliseconds): Told[] {
    return this.#db.all("SELECT workspace, thread, session, reason, reopens_at AS reopensAt, since, until FROM told WHERE workspace = ? AND thread = ? AND since <= ? AND (until IS NULL OR until >= ?)", workspace, thread, to, from) as unknown as Told[];
  }

  /** Keeps what the gateway refused since the last refusal that is known. */
  addRefusals(refusals: readonly Refusal[]): void {
    this.#db.transaction(() => {
      for (const { id, session, at } of refusals) this.#db.run("INSERT INTO refusal VALUES (?, ?, ?) ON CONFLICT DO NOTHING", id, session, at);
    });
  }

  /** The gateway's number of the last refusal that is known. */
  lastRefusal(): number {
    return this.#db.get("SELECT coalesce(max(id), 0) AS id FROM refusal")!["id"] as number;
  }

  /** Whether the gateway refused a request of one of these conversations between two times. */
  wasRefused(sessions: readonly string[], from: Milliseconds, to: Milliseconds): boolean {
    return this.#db.get("SELECT 1 FROM refusal WHERE session IN (SELECT value FROM json_each(?)) AND at BETWEEN ? AND ? LIMIT 1", JSON.stringify(sessions), from, to) !== undefined;
  }

  /** The thread that a conversation was held for last. */
  heldFor(session: string): { readonly workspace: string; readonly thread: string } | null {
    return (this.#db.get("SELECT workspace, thread FROM told WHERE session = ? ORDER BY since DESC LIMIT 1", session) as { workspace: string; thread: string } | undefined) ?? null;
  }

  /** Counts a turn of a provider instance that asked or did not. One that began before the latest that is counted changes nothing. */
  countTurn(workspace: string, instance: string, at: Milliseconds, isAsked: boolean): void {
    this.#db.run(
      `INSERT INTO asking VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO UPDATE SET at = excluded.at, unasked = iif(excluded.unasked = 0, 0, unasked + 1), since = iif(excluded.unasked = 0, NULL, coalesce(since, excluded.since)) WHERE excluded.at >= at`,
      workspace, instance, at, isAsked ? 0 : 1, isAsked ? null : Math.floor(at / 1000),
    );
  }

  turnsAsked(workspace: string): { readonly instance: string; readonly unasked: number; readonly since: Seconds | null }[] {
    return this.#db.all("SELECT instance, unasked, since FROM asking WHERE workspace = ?", workspace) as unknown as { instance: string; unasked: number; since: Seconds | null }[];
  }

  forgetTurnsAsked(workspace: string): void {
    this.#db.run("DELETE FROM asking WHERE workspace = ?", workspace);
  }

  /** Forgets what was decided and told before a time. */
  forget(before: Seconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM turn WHERE at < ?", before);
      this.#db.run("DELETE FROM told WHERE until < ?", before * 1000);
      this.#db.run("DELETE FROM refusal WHERE at < ? AND id < (SELECT max(id) FROM refusal)", before * 1000);
    });
  }
}

const decidedOf = ({ reasons, reopens, ...row }: Row): Decided => ({ ...(row as unknown as Decided), reasons: JSON.parse(reasons as string) as Decided["reasons"], reopens: reopens === null ? null : (JSON.parse(reopens as string) as Decided["reopens"]) });
