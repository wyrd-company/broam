import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";

import { summed, type Charge, type EndedPeriod, type Learned, type MeasuredPeriod } from "../pools/measure.ts";
import type { Beginning } from "../pools/periods.ts";
import { HOUR, type Interval, type Limit, type Reading, type Seconds, type UsageIn } from "../pools/types.ts";

const SCHEMA = `
-- An interval of measured usage that is over. One that is here is never taken again.
CREATE TABLE IF NOT EXISTS interval (start INTEGER PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS usage (
  start INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT,
  -- Whether it went through another account than the one that Broam measured then, so that no reading is about it.
  left_out INTEGER NOT NULL,
  client TEXT, session TEXT, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_of_provider ON usage (provider, start);
CREATE INDEX IF NOT EXISTS usage_left_out ON usage (provider, start, account) WHERE left_out = 1;
-- Each model's requests in each hour, so that nobody has to count them.
CREATE TABLE IF NOT EXISTS measured_model (hour INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_tokens REAL NOT NULL, PRIMARY KEY (hour, provider, model)) STRICT, WITHOUT ROWID;
-- Every conversation that was measured, so that nobody has to look through the usage for one.
CREATE TABLE IF NOT EXISTS measured_session (client TEXT NOT NULL, session TEXT NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY (client, session)) STRICT, WITHOUT ROWID;
-- The account of each provider that Broam measures.
CREATE TABLE IF NOT EXISTS account (provider TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS usage_limit (
  provider TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  -- Where the last settled period left off, as JSON: its boundary, and what was learned until then.
  beginning TEXT, learned TEXT,
  PRIMARY KEY (provider, window)
) STRICT;
-- A reading that is not "kept" was taken since the last interval. The one that comes with the next interval takes its place.
CREATE TABLE IF NOT EXISTS reading (
  provider TEXT NOT NULL, window TEXT NOT NULL, at INTEGER NOT NULL,
  used REAL NOT NULL, resets_at INTEGER, kept INTEGER NOT NULL,
  PRIMARY KEY (provider, window, at)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS reading_not_kept ON reading (provider, window, at) WHERE kept = 0;
CREATE TABLE IF NOT EXISTS held_reset (provider TEXT NOT NULL, expires_at INTEGER, count INTEGER NOT NULL) STRICT;
-- A period that is over and settled. It is written once, with what each conversation was charged in it.
CREATE TABLE IF NOT EXISTS period (
  provider TEXT NOT NULL, window TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  resets_at INTEGER NOT NULL, measured_from INTEGER NOT NULL, measured_to INTEGER NOT NULL,
  used REAL NOT NULL, before REAL NOT NULL, outside REAL, work_per_percent REAL,
  PRIMARY KEY (provider, window, end)
) STRICT;
CREATE TABLE IF NOT EXISTS period_charge (
  provider TEXT NOT NULL, window TEXT NOT NULL, end INTEGER NOT NULL,
  latest INTEGER NOT NULL, client TEXT, session TEXT, model TEXT, work REAL NOT NULL, percent REAL NOT NULL,
  FOREIGN KEY (provider, window, end) REFERENCES period ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS charge_of_period ON period_charge (provider, window, end);
CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, held INTEGER NOT NULL, joined_at INTEGER NOT NULL) STRICT;
-- Each time that a workspace joined, with the digest of its token and everything that came with it. The first that is left is in effect. The first use of a token deletes those before it, and puts what came with it into effect.
CREATE TABLE IF NOT EXISTS joining (
  number INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL, session TEXT NOT NULL, clients TEXT NOT NULL
) STRICT;
-- Whose each client key was, and when. "until" is NULL for a key that its workspace still has.
CREATE TABLE IF NOT EXISTS client_key (client TEXT NOT NULL, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, since INTEGER NOT NULL, until INTEGER) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS client_key_owner ON client_key (client) WHERE until IS NULL;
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

/** What a workspace sends when it joins, with what Broam made for it. */
export interface Joining {
  readonly workspace: string;
  readonly name: string;
  readonly address: string;
  readonly clients: readonly string[];
  /** The digest of its token. */
  readonly token: string;
  /** Its T3 Code session, as its client wrote it. */
  readonly session: string;
}

/** Whose a client key was, and from when until when. */
export interface KeyOwner {
  readonly client: string;
  readonly workspace: string;
  readonly since: Seconds;
  readonly until: Seconds | null;
}

type Pool = Pick<Limit, "provider" | "window">;

type Row = Record<string, SQLOutputValue>;

/** The only module that knows of SQLite. One process owns the file: a second one fails to open it. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(folder: string | null) {
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = folder === null ? ":memory:" : join(folder, "broam.db");
    this.#db = new DatabaseSync(file);
    // The file holds the sessions of T3 Code servers.
    if (folder !== null) chmodSync(file, 0o600);
    this.#db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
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

  // What was measured. Nothing of it is kept in memory here, so that what a caller reads is what was committed.

  /** Keeps a closed interval with the readings at its end, both of the accounts that are measured. One that is there already changes nothing. */
  recordInterval({ start, usage }: Interval, readings: readonly LimitReading[], measured: ReadonlyMap<string, string> = new Map()): boolean {
    return this.transaction(() => {
      if (this.#run("INSERT INTO interval VALUES (?) ON CONFLICT DO NOTHING", start) === 0) return false;
      for (const one of usage) {
        const account = measured.get(one.provider);
        const isLeftOut = one.account !== null && account !== undefined && one.account !== account;
        this.#run("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", start, one.provider, one.account, isLeftOut ? 1 : 0, one.client, one.session, one.model, one.requests, one.tokens, one.price, one.unpricedTokens);
        if (one.model !== null) this.#run("INSERT INTO measured_model VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, unpriced_tokens = unpriced_tokens + excluded.unpriced_tokens", start - (start % HOUR), one.provider, one.model, one.requests, one.unpricedTokens);
        if (one.client !== null && one.session !== null) this.#run("INSERT INTO measured_session VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET latest = max(latest, excluded.latest)", one.client, one.session, start);
      }
      this.recordReadings(readings, true);
      return true;
    });
  }

  /** Keeps readings. One taken since the last interval is kept until an interval brings a later one, so that a time in which Broam was stopped leaves no other record than one in which it ran. */
  recordReadings(readings: readonly LimitReading[], isKept: boolean): void {
    this.transaction(() => {
      for (const { provider, window, length, at, used, resetsAt } of readings) {
        this.#run("INSERT INTO usage_limit (provider, window, length) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET length = excluded.length WHERE excluded.length IS NOT NULL AND length IS NOT excluded.length", provider, window, length);
        if (isKept) this.#run("DELETE FROM reading INDEXED BY reading_not_kept WHERE provider = ? AND window = ? AND kept = 0 AND at <= ?", provider, window, at);
        else if (this.#get("SELECT 1 FROM reading WHERE provider = ? AND window = ? AND at >= ? AND kept = 1", provider, window, at) !== undefined) continue;
        this.#run("INSERT INTO reading VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", provider, window, at, used, resetsAt, isKept ? 1 : 0);
      }
    });
  }

  /** What a provider's models did from a time until another, through the account that Broam measures, in the order of the intervals. */
  usageOf(provider: Limit["provider"], since: Seconds, until: Seconds = Infinity): UsageIn[] {
    // The same few names stand in very many rows, so each is kept once.
    const names = new Map<string, string>();
    const once = <Name extends SQLOutputValue | undefined>(name: Name): Name => (typeof name === "string" ? (names.getOrInsert(name, name) as Name) : name);
    const found: UsageIn[] = [];
    const rows = this.#prepared("SELECT * FROM usage WHERE provider = ? AND start >= ? AND start < ? AND left_out = 0 ORDER BY start, rowid").iterate(provider, since, Math.min(until, Number.MAX_SAFE_INTEGER));
    for (const row of rows) {
      found.push({
        interval: row["start"] as number,
        account: once(row["account"]) as string | null,
        client: once(row["client"]) as string | null,
        session: once(row["session"]) as string | null,
        provider,
        model: once(row["model"]) as string | null,
        requests: row["requests"] as number,
        tokens: row["tokens"] as number,
        price: row["price"] as number,
        unpricedTokens: row["unpriced_tokens"] as number,
      });
    }
    return found;
  }

  /** How many accounts of a provider worked since a time whose use Broam left out. */
  accountsLeftOut(provider: Limit["provider"], since: Seconds): number {
    return this.#get("SELECT count(DISTINCT account) AS count FROM usage INDEXED BY usage_left_out WHERE provider = ? AND start >= ? AND left_out = 1 AND tokens > 0", provider, since)!["count"] as number;
  }

  /** The account of a provider that Broam measures. */
  accountOf(provider: Limit["provider"]): string | null {
    return (this.#get("SELECT id FROM account WHERE provider = ?", provider)?.["id"] as string | undefined) ?? null;
  }

  setAccount(provider: Limit["provider"], account: string): void {
    this.#run("INSERT INTO account VALUES (?, ?) ON CONFLICT DO UPDATE SET id = excluded.id", provider, account);
  }

  /** Each provider's models since the hour of a time, with their requests and whether all of those had a price. */
  modelsSince(since: Seconds): { readonly provider: string; readonly model: string; readonly requests: number; readonly hasPrice: boolean }[] {
    return this.#all("SELECT provider, model, sum(requests) AS requests, max(unpriced_tokens) = 0 AS priced FROM measured_model WHERE hour >= ? GROUP BY provider, model ORDER BY sum(requests) DESC, provider, model", since - (since % HOUR)).map(({ provider, model, requests, priced }) => ({
      provider: provider as string,
      model: model as string,
      requests: requests as number,
      hasPrice: priced === 1,
    }));
  }

  /** Every limit that was found, in the order of their names. */
  limits(): Limit[] {
    return this.#all("SELECT provider, window, length FROM usage_limit ORDER BY provider, length, window") as unknown as Limit[];
  }

  /** The readings of a pool since a time, in the order in which they were taken: only those that stay, or also those since the last interval. */
  readingsOf({ provider, window }: Pool, since: Seconds = 0, which: "all" | "kept" = "all"): Reading[] {
    return this.#all("SELECT at, used, resets_at AS resetsAt FROM reading WHERE provider = ? AND window = ? AND at >= ? AND kept >= ? ORDER BY at", provider, window, since, which === "kept" ? 1 : 0) as unknown as Reading[];
  }

  /** Puts these in the place of all that a provider had. */
  setHeldResets(provider: Limit["provider"], resets: readonly Omit<HeldReset, "provider">[]): void {
    this.transaction(() => {
      this.#run("DELETE FROM held_reset WHERE provider = ?", provider);
      for (const { expiresAt, count } of resets) this.#run("INSERT INTO held_reset VALUES (?, ?, ?)", provider, expiresAt, count);
    });
  }

  heldResets(): HeldReset[] {
    return this.#all("SELECT provider, expires_at AS expiresAt, count FROM held_reset ORDER BY provider, expires_at IS NULL, expires_at") as unknown as HeldReset[];
  }

  /** Where the last settled period of a pool left off. */
  settledUntil({ provider, window }: Pool): { readonly beginning: Beginning | null; readonly learned: Learned | null } {
    const row = this.#get("SELECT beginning, learned FROM usage_limit WHERE provider = ? AND window = ?", provider, window);
    const read = <Value>(text: SQLOutputValue | undefined): Value | null => (typeof text === "string" ? (JSON.parse(text) as Value) : null);
    return { beginning: read<Beginning>(row?.["beginning"]), learned: read<Learned>(row?.["learned"]) };
  }

  /** Writes a period that is over, once, with where the next goes on from. Nothing before that is worked out again. */
  settle({ provider, window }: Pool, { period, next, learned }: EndedPeriod): void {
    const { start, end, resetsAt, from, to, divided, before, outside, workPerPercent, charges } = period;
    this.transaction(() => {
      this.#run("INSERT INTO period VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, window, start, end, resetsAt, from, to, divided, before, outside, workPerPercent);
      for (const { interval, client, session, model, work, percent } of summed(charges)) this.#run("INSERT INTO period_charge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, window, end, interval, client, session, model, work, percent);
      this.#run("UPDATE usage_limit SET beginning = ?, learned = ? WHERE provider = ? AND window = ?", JSON.stringify(next), learned === null ? null : JSON.stringify(learned), provider, window);
    });
  }

  /** The settled periods of a pool, the latest first. */
  periodsOf({ provider, window }: Pool, limit = -1): MeasuredPeriod[] {
    return this.#all("SELECT start, end, resets_at AS resetsAt, measured_from AS \"from\", measured_to AS \"to\", used AS divided, before, outside, work_per_percent AS workPerPercent FROM period WHERE provider = ? AND window = ? ORDER BY end DESC LIMIT ?", provider, window, limit).map((row) => ({
      ...(row as unknown as MeasuredPeriod),
      charges: this.#all("SELECT latest AS interval, client, session, model, work, percent FROM period_charge WHERE provider = ? AND window = ? AND end = ? ORDER BY rowid", provider, window, row["end"]!) as unknown as Charge[],
    }));
  }

  /** The start of the oldest interval that is kept. */
  oldestInterval(): Seconds | null {
    return this.#get("SELECT min(start) AS start FROM interval")!["start"] as number | null;
  }

  /** Deletes intervals and readings from before a time that no open period needs. A limit that was not read since then is gone. */
  deleteBefore(until: Seconds): void {
    this.transaction(() => {
      const needed = new Map<string, Seconds>();
      for (const limit of this.limits()) {
        const { provider, window } = limit;
        const latest = this.#get("SELECT max(at) AS latest, min(at) AS first FROM reading WHERE provider = ? AND window = ?", provider, window)!;
        if ((latest["latest"] as number | null ?? 0) < until) {
          this.#run("DELETE FROM reading WHERE provider = ? AND window = ?", provider, window);
          this.#run("DELETE FROM usage_limit WHERE provider = ? AND window = ?", provider, window);
          continue;
        }
        // A pool with no settled period yet needs everything since its first reading.
        const since = Math.min(until, this.settledUntil(limit).beginning?.at ?? (latest["first"] as number));
        this.#run("DELETE FROM reading WHERE provider = ? AND window = ? AND at < ?", provider, window, since);
        needed.set(provider, Math.min(needed.get(provider) ?? until, since));
      }
      for (const { provider } of this.#all("SELECT DISTINCT provider FROM usage")) this.#run("DELETE FROM usage WHERE provider = ? AND start < ?", provider!, needed.get(provider as string) ?? until);
      this.#run("DELETE FROM interval WHERE start < ?", until);
      this.#run("DELETE FROM measured_session WHERE latest < ?", until);
      this.#run("DELETE FROM measured_model WHERE hour < ?", until);
    });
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
    const clients = Map.groupBy(this.#all("SELECT client, workspace FROM client_key WHERE until IS NULL ORDER BY client"), ({ workspace }) => workspace as string);
    return this.#all("SELECT id, name, address, held, joined_at AS joinedAt FROM workspace JOIN joining ON number = (SELECT min(number) FROM joining WHERE workspace = workspace.id) ORDER BY name, id").map((row) => ({
      ...(row as unknown as Workspace),
      held: row["held"] === 1,
      clients: (clients.get(row["id"] as string) ?? []).map(({ client }) => client as string),
    }));
  }

  /** The workspace that has one of these client keys, or that has asked for it and not used its new token yet, when it is another than this one. */
  ownerOf(clients: readonly string[], workspace: string): { readonly client: string; readonly name: string } | null {
    for (const client of clients) {
      const owner = this.#get(
        `SELECT name FROM joining WHERE workspace <> ?1 AND (EXISTS (SELECT 1 FROM json_each(clients) WHERE value = ?2) OR workspace = (SELECT workspace FROM client_key WHERE client = ?2 AND until IS NULL)) ORDER BY number LIMIT 1`,
        workspace, client,
      );
      if (owner !== undefined) return { client, name: owner["name"] as string };
    }
    return null;
  }

  /** Has a workspace join. What a first one brings is in effect at once. One that has joined before keeps everything as it is until its new token is first used. */
  join({ workspace, name, address, clients, token, session }: Joining, now: Seconds): void {
    this.transaction(() => {
      const isFirst = this.#run("INSERT INTO workspace VALUES (?, 1, ?) ON CONFLICT DO NOTHING", workspace, now) === 1;
      this.#run("INSERT INTO joining (workspace, token, name, address, session, clients) VALUES (?, ?, ?, ?, ?, ?)", workspace, token, name, address, session, JSON.stringify(clients));
      if (isFirst) this.#giveKeys(workspace, clients, now);
    });
  }

  /** From now on a workspace has these keys and no others. What it used with one that it gives up stays its own. */
  #giveKeys(workspace: string, clients: readonly string[], now: Seconds): void {
    this.#run("UPDATE client_key SET until = ? WHERE workspace = ? AND until IS NULL AND client NOT IN (SELECT value FROM json_each(?))", now, workspace, JSON.stringify(clients));
    for (const client of clients) this.#run("INSERT INTO client_key VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING", client, workspace, now);
  }

  /** The workspace that a token belongs to, and whether this is the first use of it that put what came with it in the place of what was. */
  workspaceOf(token: string, now: Seconds): { readonly id: string; readonly isNew: boolean } | null {
    return this.transaction(() => {
      const found = this.#get("SELECT workspace, number, clients FROM joining WHERE token = ?", token);
      if (found === undefined) return null;
      const id = found["workspace"] as string;
      const isNew = this.#run("DELETE FROM joining WHERE workspace = ? AND number < ?", id, found["number"]!) > 0;
      if (isNew) this.#giveKeys(id, JSON.parse(found["clients"] as string) as string[], now);
      return { id, isNew };
    });
  }

  /** Whose each client key is and was, in the order of time. */
  keyOwners(): KeyOwner[] {
    return this.#all("SELECT client, workspace, since, until FROM client_key ORDER BY since, rowid") as unknown as KeyOwner[];
  }

  /** The T3 Code session of a workspace that is in effect: which it is, and as its client wrote it. */
  sessionOf(workspace: string): { readonly number: number; readonly session: string } | null {
    return (this.#get("SELECT number, session FROM joining WHERE workspace = ? ORDER BY number LIMIT 1", workspace) as unknown as { number: number; session: string } | undefined) ?? null;
  }

  /** One session by its number, or `null` when another is in its place. */
  session(number: number): string | null {
    return (this.#get("SELECT session FROM joining WHERE number = ?", number)?.["session"] as string | undefined) ?? null;
  }

  /** Puts a renewed session in the place of the one it was made from, and says whether that was still there. */
  renewSession(number: number, previous: string, renewed: string): boolean {
    return this.#run("UPDATE joining SET session = ? WHERE number = ? AND session = ?", renewed, number, previous) === 1;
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

  /** Whether a workspace's keys had a conversation since a time that none of its threads is known to have. */
  hasUnknownSession(workspace: string, since: Seconds): boolean {
    return (
      this.#get(
        `SELECT 1 FROM measured_session JOIN client_key ON client_key.client = measured_session.client AND workspace = ?1 AND until IS NULL
         WHERE latest >= ?2 AND NOT EXISTS (SELECT 1 FROM thread_session WHERE thread_session.workspace = ?1 AND thread_session.session = measured_session.session) LIMIT 1`,
        workspace, since,
      ) !== undefined
    );
  }

  threadSessions(): { readonly workspace: string; readonly session: string; readonly thread: string }[] {
    return this.#all("SELECT * FROM thread_session") as unknown as { workspace: string; session: string; thread: string }[];
  }
}
