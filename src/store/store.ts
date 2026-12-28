import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";

import type { Interval, Limit, Reading, Seconds, Usage } from "../pools/types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS interval (start INTEGER PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS usage (
  start INTEGER NOT NULL REFERENCES interval ON DELETE CASCADE,
  client TEXT, session TEXT, provider TEXT NOT NULL, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_start ON usage (start);
CREATE TABLE IF NOT EXISTS usage_limit (provider TEXT NOT NULL, window TEXT NOT NULL, length INTEGER, PRIMARY KEY (provider, window)) STRICT;
-- A reading that is not "kept" was taken since the last interval. The one that comes with the next interval takes its place.
CREATE TABLE IF NOT EXISTS reading (
  provider TEXT NOT NULL, window TEXT NOT NULL, at INTEGER NOT NULL,
  used REAL NOT NULL, resets_at INTEGER, kept INTEGER NOT NULL,
  PRIMARY KEY (provider, window, at)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS reading_not_kept ON reading (provider, window, at) WHERE kept = 0;
CREATE TABLE IF NOT EXISTS held_reset (provider TEXT NOT NULL, expires_at INTEGER, count INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS period (
  provider TEXT NOT NULL, window TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  used REAL NOT NULL, before REAL NOT NULL, outside REAL,
  PRIMARY KEY (provider, window, start)
) STRICT;
-- What each thread was charged in a period whose intervals are gone. Without a thread, it is a client key's use outside any.
CREATE TABLE IF NOT EXISTS period_charge (
  provider TEXT NOT NULL, window TEXT NOT NULL, start INTEGER NOT NULL,
  client TEXT, workspace TEXT, thread TEXT, percent REAL NOT NULL, work REAL NOT NULL,
  FOREIGN KEY (provider, window, start) REFERENCES period ON DELETE CASCADE
) STRICT;
CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, name TEXT NOT NULL, held INTEGER NOT NULL, joined_at INTEGER NOT NULL) STRICT;
-- Each time that a workspace joined, with the digest of its token and its T3 Code session. The first that is left is the one in use: the first use of a token deletes those before it.
CREATE TABLE IF NOT EXISTS joining (
  number INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, session TEXT NOT NULL, address TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS client_key (client TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE) STRICT;
CREATE TABLE IF NOT EXISTS project (workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (workspace, id)) STRICT;
CREATE TABLE IF NOT EXISTS thread_group (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS thread (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL,
  project TEXT NOT NULL, title TEXT NOT NULL, parent TEXT, thread_group TEXT,
  latest_run TEXT, latest_run_at INTEGER, sessions_read_for TEXT,
  PRIMARY KEY (workspace, id)
) STRICT;
CREATE TABLE IF NOT EXISTS thread_session (workspace TEXT NOT NULL, session TEXT NOT NULL, thread TEXT NOT NULL, PRIMARY KEY (workspace, session), FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE) STRICT;
CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value INTEGER) STRICT;
`;

export interface HeldReset {
  readonly provider: Limit["provider"];
  readonly expiresAt: Seconds | null;
  readonly count: number;
}

/** A limit with what the provider said about it. */
export interface LimitReading extends Limit, Reading {}

/** A thread as T3 Code lists it. */
export interface Thread {
  readonly workspace: string;
  readonly id: string;
  readonly project: string;
  readonly title: string;
  readonly parent: string | null;
  readonly group: { readonly id: string; readonly name: string } | null;
  /** Which run is the latest, and whether it is in progress. Another value means that there can be a conversation that was not there before. */
  readonly latestRun: string | null;
  readonly latestRunAt: Seconds | null;
}

export interface Project {
  readonly workspace: string;
  readonly id: string;
  readonly name: string;
}

export interface Workspace {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  /** Whether budgets hold it, or a person set it to be measured only. */
  readonly held: boolean;
  readonly joinedAt: Seconds;
  readonly clients: readonly string[];
}

/** A period whose intervals are deleted, with what each thread was charged. */
export interface PastPeriod extends Pick<Limit, "provider" | "window"> {
  readonly start: Seconds;
  readonly end: Seconds;
  readonly used: number;
  readonly before: number;
  readonly outside: number | null;
  readonly charges: readonly { readonly client: string | null; readonly workspace: string | null; readonly thread: string | null; readonly percent: number; readonly work: number }[];
}

type Row = Record<string, SQLOutputValue>;

/** The only module that knows of SQLite. One process owns the file: a second one fails to open it. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  /** All intervals, in their order. They are read once and kept, because every calculation needs all of them. */
  readonly #intervals: Interval[] = [];
  /** The limits that are in the file with their length, so that a reading seldom has to write one. */
  #found: Set<string> | undefined;
  /** Goes up whenever intervals or readings change, so that what follows from them is worked out once. */
  revision = 0;

  constructor(folder: string | null) {
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = folder === null ? ":memory:" : join(folder, "broam.db");
    this.#db = new DatabaseSync(file);
    // The file holds the sessions of T3 Code servers.
    if (folder !== null) chmodSync(file, 0o600);
    this.#db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
    const usage = new Map<Seconds, Usage[]>();
    for (const { start } of this.#all("SELECT start FROM interval ORDER BY start")) {
      const own: Usage[] = [];
      usage.set(start as number, own);
      this.#intervals.push({ start: start as number, usage: own });
    }
    // The same few names stand in very many rows, so each is kept once.
    const names = new Map<string, string>();
    const once = <Name extends SQLOutputValue>(name: Name): Name => (typeof name === "string" ? (names.getOrInsert(name, name) as Name) : name);
    for (const row of this.#prepared("SELECT * FROM usage ORDER BY rowid").iterate()) usage.get(row["start"] as number)!.push(usageOf(row, once));
  }

  close(): void {
    this.#db.close();
  }

  #prepared(sql: string): StatementSync {
    return this.#statements.getOrInsertComputed(sql, () => this.#db.prepare(sql));
  }
  #run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#prepared(sql).run(...values).changes);
  }
  #all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#prepared(sql).all(...values).map((row) => ({ ...row }));
  }
  #get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#prepared(sql).get(...values);
  }

  /** Does all of it or nothing. */
  transaction<Result>(work: () => Result): Result {
    if (this.#db.isTransaction) return work();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  // What was measured.

  intervals(): readonly Interval[] {
    return this.#intervals;
  }

  /** Keeps a closed interval with the readings at its end. One that is there already changes nothing. */
  recordInterval(interval: Interval, readings: readonly LimitReading[]): boolean {
    const isNew = this.transaction(() => {
      if (this.#run("INSERT INTO interval VALUES (?) ON CONFLICT DO NOTHING", interval.start) === 0) return false;
      for (const one of interval.usage) this.#run("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", interval.start, one.client, one.session, one.provider, one.model, one.requests, one.tokens, one.price, one.unpricedTokens);
      this.recordReadings(readings, true);
      return true;
    });
    if (!isNew) return false;
    const before = this.#intervals.findLastIndex(({ start }) => start < interval.start);
    this.#intervals.splice(before + 1, 0, interval);
    this.revision++;
    return true;
  }

  /** Keeps readings. One taken since the last interval is kept until an interval brings a later one, so that a time in which Broam was stopped leaves no other record than one in which it ran. */
  recordReadings(readings: readonly LimitReading[], isKept: boolean): void {
    this.#found ??= new Set(this.limits().map(({ provider, window, length }) => `${provider}/${window}/${length}`));
    const found = this.#found;
    this.transaction(() => {
      for (const { provider, window, length, at, used, resetsAt } of readings) {
        if (!found.has(`${provider}/${window}/${length}`)) this.#run("INSERT INTO usage_limit VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET length = coalesce(excluded.length, length)", provider, window, length);
        found.add(`${provider}/${window}/${length}`);
        if (isKept) this.#run("DELETE FROM reading INDEXED BY reading_not_kept WHERE provider = ? AND window = ? AND kept = 0 AND at <= ?", provider, window, at);
        else if (this.#get("SELECT 1 FROM reading WHERE provider = ? AND window = ? AND at >= ? AND kept = 1", provider, window, at) !== undefined) continue;
        this.revision += this.#run("INSERT INTO reading VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", provider, window, at, used, resetsAt, isKept ? 1 : 0);
      }
    });
  }

  /** Every limit that was found, in the order of their names. */
  limits(): Limit[] {
    return this.#all("SELECT * FROM usage_limit ORDER BY provider, length, window").map(({ provider, window, length }) => ({ provider: provider as Limit["provider"], window: window as string, length: length as number | null }));
  }

  readingsOf({ provider, window }: Pick<Limit, "provider" | "window">): Reading[] {
    return this.#all("SELECT at, used, resets_at FROM reading WHERE provider = ? AND window = ? ORDER BY at", provider, window).map(({ at, used, resets_at }) => ({ at: at as number, used: used as number, resetsAt: resets_at as number | null }));
  }

  /** Puts these in the place of all that a provider had. */
  setHeldResets(provider: Limit["provider"], resets: readonly Omit<HeldReset, "provider">[]): void {
    this.transaction(() => {
      this.#run("DELETE FROM held_reset WHERE provider = ?", provider);
      for (const { expiresAt, count } of resets) this.#run("INSERT INTO held_reset VALUES (?, ?, ?)", provider, expiresAt, count);
    });
  }

  heldResets(): HeldReset[] {
    return this.#all("SELECT * FROM held_reset ORDER BY provider, expires_at IS NULL, expires_at").map(({ provider, expires_at, count }) => ({ provider: provider as Limit["provider"], expiresAt: expires_at as number | null, count: count as number }));
  }

  /** Keeps only the charges of a period, and deletes its readings. The last reading before `until` stays, because it names the reset at which the next period begins. */
  archive({ provider, window, start, end, used, before, outside, charges }: PastPeriod): void {
    this.transaction(() => {
      if (this.#run("INSERT INTO period VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", provider, window, start, end, used, before, outside) === 0) return;
      for (const { client, workspace, thread, percent, work } of charges) this.#run("INSERT INTO period_charge VALUES (?, ?, ?, ?, ?, ?, ?, ?)", provider, window, start, client, workspace, thread, percent, work);
      this.#run("DELETE FROM reading WHERE provider = ?1 AND window = ?2 AND at < (SELECT max(at) FROM reading WHERE provider = ?1 AND window = ?2 AND at < ?3)", provider, window, end);
    });
  }

  pastPeriods(): PastPeriod[] {
    return this.#all("SELECT * FROM period ORDER BY provider, window, start").map((row) => ({
      ...(row as unknown as PastPeriod),
      charges: this.#all("SELECT client, workspace, thread, percent, work FROM period_charge WHERE provider = ? AND window = ? AND start = ? ORDER BY rowid", row["provider"]!, row["window"]!, row["start"]!) as unknown as PastPeriod["charges"],
    }));
  }

  /** Deletes the intervals that began before a time. */
  deleteIntervals(until: Seconds): void {
    this.#run("DELETE FROM interval WHERE start < ?", until);
    const kept = this.#intervals.findIndex(({ start }) => start >= until);
    this.#intervals.splice(0, kept === -1 ? this.#intervals.length : kept);
    this.revision++;
  }

  // How far Xolotl's intervals were read, and since when it has been silent.

  state(name: "intervals-from" | "intervals-to" | "xolotl-silent-since"): Seconds | null {
    return (this.#get("SELECT value FROM state WHERE name = ?", name)?.["value"] as number | undefined) ?? null;
  }

  setState(name: Parameters<Store["state"]>[0], value: Seconds | null): void {
    this.#run("INSERT INTO state VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value", name, value);
  }

  // The workspaces, and their projects and threads.

  workspaces(): Workspace[] {
    const clients = Map.groupBy(this.#all("SELECT * FROM client_key ORDER BY client"), ({ workspace }) => workspace as string);
    return this.#all("SELECT workspace.*, address FROM workspace JOIN joining ON number = (SELECT min(number) FROM joining WHERE workspace = workspace.id) ORDER BY name, id").map(({ id, name, address, held, joined_at }) => ({
      id: id as string,
      name: name as string,
      address: address as string,
      held: held === 1,
      joinedAt: joined_at as number,
      clients: (clients.get(id as string) ?? []).map(({ client }) => client as string),
    }));
  }

  /** Has a workspace join with its client keys, a token and a T3 Code session. One that has joined before keeps what a person set for it, and its token, session and address until the new token is first used. */
  join({ id, name, address, joinedAt, clients }: Omit<Workspace, "held">, tokenDigest: string, session: string): void {
    this.transaction(() => {
      this.#run("INSERT INTO workspace VALUES (?, ?, 1, ?) ON CONFLICT DO UPDATE SET name = excluded.name", id, name, joinedAt);
      this.#run("INSERT INTO joining (workspace, token, session, address) VALUES (?, ?, ?, ?)", id, tokenDigest, session, address);
      this.#run("DELETE FROM client_key WHERE workspace = ?", id);
      for (const client of clients) this.#run("INSERT INTO client_key VALUES (?, ?)", client, id);
    });
  }

  /** The workspace that a token belongs to, and whether this is the first use of it that ended another token and its session. */
  workspaceOf(tokenDigest: string): { readonly id: string; readonly isNew: boolean } | null {
    const found = this.#get("SELECT workspace, number FROM joining WHERE token = ?", tokenDigest);
    if (found === undefined) return null;
    const id = found["workspace"] as string;
    return { id, isNew: this.#run("DELETE FROM joining WHERE workspace = ? AND number < ?", id, found["number"]!) > 0 };
  }

  /** The T3 Code session of a workspace that is in use, as its client wrote it. */
  sessionOf(workspace: string): string | null {
    return (this.#get("SELECT session FROM joining WHERE workspace = ? ORDER BY number LIMIT 1", workspace)?.["session"] as string | undefined) ?? null;
  }

  /** Puts a renewed session in the place of the one it was made from, and says whether that was still there. */
  renewSession(workspace: string, previous: string, renewed: string): boolean {
    return this.#run("UPDATE joining SET session = ? WHERE workspace = ? AND session = ?", renewed, workspace, previous) === 1;
  }

  saveProjects(projects: readonly Project[]): void {
    this.transaction(() => {
      for (const { workspace, id, name } of projects) this.#run("INSERT INTO project VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name", workspace, id, name);
    });
  }

  projects(): Project[] {
    return this.#all("SELECT * FROM project ORDER BY name, id") as unknown as Project[];
  }

  /** Threads are kept when T3 Code deletes them, because what they used stays charged to them. */
  saveThreads(threads: readonly Thread[]): void {
    this.transaction(() => {
      for (const { workspace, id, project, title, parent, group, latestRun, latestRunAt } of threads) {
        if (group !== null) this.#run("INSERT INTO thread_group VALUES (?, ?) ON CONFLICT DO UPDATE SET name = excluded.name", group.id, group.name);
        this.#run(
          `INSERT INTO thread VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT DO UPDATE SET project = excluded.project, title = excluded.title, parent = excluded.parent, thread_group = excluded.thread_group, latest_run = excluded.latest_run, latest_run_at = excluded.latest_run_at`,
          workspace, id, project, title, parent, group?.id ?? null, latestRun, latestRunAt,
        );
      }
    });
  }

  threads(): Omit<Thread, "group" | "latestRun" | "latestRunAt">[] {
    return this.#all("SELECT workspace, id, project, title, parent FROM thread") as unknown as Omit<Thread, "group" | "latestRun" | "latestRunAt">[];
  }

  /** The groups that threads are in. */
  threadGroups(): { readonly id: string; readonly name: string }[] {
    return this.#all("SELECT DISTINCT thread_group.id, name FROM thread_group JOIN thread ON thread_group = thread_group.id ORDER BY name, thread_group.id") as unknown as { id: string; name: string }[];
  }

  /** The threads that ran since a time and whose conversations were not read since, the latest first. */
  threadsToRead(workspace: string, since: Seconds): { readonly id: string; readonly run: string }[] {
    return this.#all("SELECT id, latest_run AS run FROM thread WHERE workspace = ? AND latest_run_at >= ? AND latest_run IS NOT sessions_read_for ORDER BY latest_run_at DESC", workspace, since) as unknown as { id: string; run: string }[];
  }

  /** Keeps the sessions of a thread's conversations, beside those it had before. A session that a thread shares with its child is the thread's. */
  saveSessions(workspace: string, thread: string, run: string, sessions: readonly string[]): void {
    this.transaction(() => {
      for (const session of sessions) {
        this.#run(
          `INSERT INTO thread_session VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET thread = excluded.thread
           WHERE excluded.thread = (SELECT parent FROM thread WHERE thread.workspace = thread_session.workspace AND thread.id = thread_session.thread)`,
          workspace, session, thread,
        );
      }
      this.#run("UPDATE thread SET sessions_read_for = ? WHERE workspace = ? AND id = ?", run, workspace, thread);
    });
  }

  threadSessions(): { readonly workspace: string; readonly session: string; readonly thread: string }[] {
    return this.#all("SELECT * FROM thread_session") as unknown as { workspace: string; session: string; thread: string }[];
  }
}

const usageOf = (row: Row, once: <Name extends SQLOutputValue>(name: Name) => Name): Usage => ({
  client: once(row["client"]!) as string | null,
  session: once(row["session"]!) as string | null,
  provider: once(row["provider"]!) as string,
  model: once(row["model"]!) as string | null,
  requests: row["requests"] as number,
  tokens: row["tokens"] as number,
  price: row["price"] as number,
  unpricedTokens: row["unpriced_tokens"] as number,
});
