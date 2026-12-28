import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Seconds } from "../pools/types.ts";
import type { Decided, Hold, Milliseconds, Refusal, Wait } from "../turns/types.ts";
import { Database, type Row } from "./database.ts";

const SCHEMA = `
-- What was decided about each run: "admitted", "refused" or "paused".
CREATE TABLE IF NOT EXISTS turn (
  workspace TEXT NOT NULL, run TEXT NOT NULL, thread TEXT NOT NULL, decision TEXT NOT NULL, at INTEGER NOT NULL, why TEXT,
  PRIMARY KEY (workspace, run)
) STRICT, WITHOUT ROWID;
-- What is remembered of a thread of which something waits: "waiting", "sent", "left" or "passed", after a run that began at a time in milliseconds. "reasons" and "reopens" are JSON, as an answer gives them.
CREATE TABLE IF NOT EXISTS wait (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL, began INTEGER NOT NULL, state TEXT NOT NULL,
  since INTEGER NOT NULL, reasons TEXT NOT NULL, reopens TEXT,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
-- The conversations that Broam has or had on hold in the gateway. "state" is "asked", "up", "ending" while the gateway can still have it, or "gone" at a time in milliseconds. "hold" is JSON: {id, workspace, thread, run, agent, session, clients: [text], model, reason, reopensAt, told: [number], quietSince, waitsUntil, askedAt, isUp}.
CREATE TABLE IF NOT EXISTS hold (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, state TEXT NOT NULL, gone_at INTEGER, hold TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS hold_of_thread ON hold (workspace, thread);
CREATE INDEX IF NOT EXISTS hold_there ON hold (state) WHERE state <> 'gone';
-- The requests that the gateway refused because of a hold, by its own number, each with when in milliseconds and the run that it was joined to. That is empty when there is none.
CREATE TABLE IF NOT EXISTS refusal (id INTEGER PRIMARY KEY, hold TEXT NOT NULL, at INTEGER NOT NULL, run TEXT) STRICT;
CREATE INDEX IF NOT EXISTS refusal_unused ON refusal (hold) WHERE run IS NULL;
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
    return row === undefined ? null : ({ ...row } as unknown as Decided);
  }

  /** Keeps what was decided about a run, in the place of what was, and with it what its thread waits for after it, unless it waits after a later one, and the refusal that says so. */
  decide({ workspace, run, thread, decision, at, why }: Decided, wait: Wait | null = null, by: Refusal | null = null): void {
    this.#db.transaction(() => {
      if (by !== null) this.joinRefusal(by, run);
      this.#db.run("INSERT INTO turn VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET decision = excluded.decision, at = excluded.at, why = excluded.why", workspace, run, thread, decision, at, why);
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

  keepWait({ workspace, thread, run, began, state, since, reasons, reopens }: Wait): void {
    this.#db.run("INSERT OR REPLACE INTO wait VALUES (?, ?, ?, ?, ?, ?, ?, ?)", workspace, thread, run, began, state, since, JSON.stringify(reasons), reopens === null ? null : JSON.stringify(reopens));
  }

  /** Puts something in the place of what was remembered, or nothing with `null`. Something newer can have come while Broam waited for an answer, and that stays. */
  moveWait({ workspace, thread, run, state }: Wait, to: Wait | null): void {
    this.#db.transaction(() => {
      const isThere = this.#db.run("DELETE FROM wait WHERE workspace = ? AND thread = ? AND run = ? AND state = ?", workspace, thread, run, state) > 0;
      if (isThere && to !== null) this.keepWait(to);
    });
  }

  // Holds, and what the gateway refused because of them.

  /** The holds that the gateway has or can still have. */
  holds(): { readonly hold: Hold; readonly state: "asked" | "up" | "ending" }[] {
    return this.#db.all("SELECT hold, state FROM hold WHERE state <> 'gone'").map(({ hold, state }) => ({ hold: JSON.parse(hold as string) as Hold, state: state as "asked" | "up" | "ending" }));
  }

  /** The holds that a thread had until a time or later. */
  holdsOf(workspace: string, thread: string, until: Milliseconds): Hold[] {
    return this.#db.all("SELECT hold FROM hold WHERE workspace = ? AND thread = ? AND coalesce(gone_at, ?3) >= ?3", workspace, thread, until).map(({ hold }) => JSON.parse(hold as string) as Hold);
  }

  /** The hold with an ID, also one that is gone. */
  hold(id: string): Hold | null {
    const row = this.#db.get("SELECT hold FROM hold WHERE id = ?", id);
    return row === undefined ? null : (JSON.parse(row["hold"] as string) as Hold);
  }

  keepHold(hold: Hold): void {
    this.#db.run("INSERT INTO hold VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT DO UPDATE SET state = excluded.state, hold = excluded.hold", hold.id, hold.workspace, hold.thread, hold.isUp ? "up" : "asked", JSON.stringify(hold));
  }

  /** Says that Broam has ended a hold, or with a time that the gateway has not got it any more. */
  endHold(id: string, goneAt: Milliseconds | null): void {
    this.#db.run("UPDATE hold SET state = ?, gone_at = ? WHERE id = ?", goneAt === null ? "ending" : "gone", goneAt, id);
  }

  /** Keeps what the gateway refused since the last refusal that is known. */
  addRefusals(refusals: readonly Refusal[]): void {
    this.#db.transaction(() => {
      for (const { id, hold, at } of refusals) this.#db.run("INSERT INTO refusal VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING", id, hold, at);
    });
  }

  /** The gateway's number of the last refusal that is known. */
  lastRefusal(): number {
    return this.#db.get("SELECT coalesce(max(id), 0) AS id FROM refusal")!["id"] as number;
  }

  /** What the gateway refused a thread, as far as it was not joined to a run yet, oldest first. */
  openRefusals(workspace: string, thread: string): Refusal[] {
    return this.#db.all("SELECT refusal.id, refusal.hold, refusal.at FROM refusal JOIN hold ON hold.id = refusal.hold WHERE refusal.run IS NULL AND workspace = ? AND thread = ? ORDER BY refusal.id", workspace, thread) as unknown as Refusal[];
  }

  /** Joins a refusal to the run that it was for, or to none, so that it says nothing of another. */
  joinRefusal({ id }: Refusal, run: string | null): void {
    this.#db.run("UPDATE refusal SET run = ? WHERE id = ?", run ?? "", id);
  }

  // Whether the turns of each provider instance ask.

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

  /** Forgets what was decided before a time, and the holds that were gone by then of threads of which nothing waits. */
  forget(before: Seconds): void {
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM turn WHERE at < ?", before);
      this.#db.run("DELETE FROM hold WHERE state = 'gone' AND gone_at < ? AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.workspace = hold.workspace AND wait.thread = hold.thread)", before * 1000);
      this.#db.run("DELETE FROM refusal WHERE at < ? AND id < (SELECT max(id) FROM refusal)", before * 1000);
    });
  }
}

const waitOf = ({ reasons, reopens, ...row }: Row): Wait => ({ ...(row as unknown as Wait), reasons: JSON.parse(reasons as string) as Wait["reasons"], reopens: reopens === null ? null : (JSON.parse(reopens as string) as Wait["reopens"]) });
