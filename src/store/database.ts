import { chmodSync, closeSync, existsSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** A file that this version cannot use: one of a preview, one of a newer version, or one that is no file of Broam or is damaged. */
export class OtherVersionError extends Error {
  readonly kind: "preview" | "newer" | "unknown";

  constructor(kind: OtherVersionError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

/** One of Broam's files, and its tables. */
export interface Tables {
  readonly name: string;
  /** SQLite's `application_id` of the file, which no other file has. It never changes. */
  readonly mark: number;
  /** What a new file gets: always the tables of the present version. */
  readonly schema: string;
  /**
   * SQL that turns a file of one version into one of the next, the oldest first. The tables of Broam 0.1.0 are version 1,
   * and each entry adds one. So a change of `schema` needs an entry here, and an entry that was released never changes.
   */
  readonly migrations: readonly (string | Migration)[];
}
/** What SQL alone cannot say of a step to the next version. It is called in the transaction of all the steps. `folder` has the file, and `now` is in Unix seconds. */
export type Migration = (db: Database, at: { readonly folder: string; readonly now: number }) => void;

/** The previews before 0.1.0 took their version from a hash of the tables, and had no mark. Every one that was published is far above this, and no count comes near it. */
const HIGHEST_COUNT = 1_000_000;
/** Where the header of an SQLite file has its version and its mark. */
const HEADER = { length: 100, begins: "SQLite format 3\0", version: 60, mark: 68 } as const;

/**
 * Refuses a file that this version cannot use, and changes nothing. One that is not there, or is empty, is made later.
 * It reads the header by itself, because SQLite can write when it opens a file with a `-wal` beside it. The header
 * tells the truth also after a crash, because `Database` never leaves a new version or mark to the `-wal`.
 */
export function check(folder: string, { name, mark, migrations }: Tables): void {
  const file = join(folder, name);
  const header = headerOf(file);
  if (header === null) return;
  const unknown = (): OtherVersionError => new OtherVersionError("unknown", `${file} is no file of Broam, or it is damaged.`);
  if (header.length < HEADER.length || header.toString("latin1", 0, HEADER.begins.length) !== HEADER.begins) throw unknown();
  const [version, found] = [header.readInt32BE(HEADER.version), header.readInt32BE(HEADER.mark)];
  if (found === 0 && version > HIGHEST_COUNT) throw new OtherVersionError("preview", `${file} was made by a preview of Broam.`);
  if (found !== mark || version < 1) throw unknown();
  if (version > 1 + migrations.length) throw new OtherVersionError("newer", `${file} was made by a newer version of Broam.`);
  // With one of these beside it, the file can be in the middle of a change, which SQLite completes or takes back when it opens it.
  if (["-wal", "-journal"].some((end) => existsSync(file + end))) return;
  const address = pathToFileURL(file);
  address.searchParams.set("immutable", "1");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(address, { readOnly: true });
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
  } catch {
    throw unknown();
  } finally {
    db?.close();
  }
}

/** The first bytes of a file, or `null` when it is empty or not there. */
function headerOf(file: string): Buffer | null {
  let opened: number;
  try {
    opened = openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const header = Buffer.alloc(HEADER.length);
    const length = readSync(opened, header, 0, HEADER.length, 0);
    return length === 0 ? null : header.subarray(0, length);
  } finally {
    closeSync(opened);
  }
}

export type Row = Record<string, SQLOutputValue>;

/** The table that a statement writes to. */
const WRITES_TO = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/iu;

/**
 * How a file is opened. `alone`: no other process can open it that way as long as this one runs. `write`: other
 * connections can read it. `read`: it is there already, and nothing can be written.
 */
export type Access = "alone" | "write" | "read";

/** One SQLite file, which carries its mark and the version of its tables. This alone makes, converts and opens one. */
export class Database {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  /** How often each table was written to here, and how often something was that is not known by its table, or was taken back. */
  readonly #writes = new Map<string, number>();
  #otherWrites = 0;

  /** `folder` is `null` for one that is kept in memory. `now` is the time of a migration. */
  constructor(folder: string | null, tables: Tables, access: Access, now: () => number = () => Math.floor(Date.now() / 1000)) {
    const { name, mark, schema, migrations } = tables;
    if (folder !== null) check(folder, tables);
    const file = folder === null ? ":memory:" : join(folder, name);
    this.#db = new DatabaseSync(file, { readOnly: access === "read" });
    try {
      // Another connection can be writing. Without a wait, the second one to come would fail.
      this.exec(`PRAGMA busy_timeout = ${access === "alone" ? 0 : 10_000}; PRAGMA locking_mode = ${access === "alone" ? "EXCLUSIVE" : "NORMAL"}; PRAGMA foreign_keys = ON;`);
      // Whoever writes a file opens it first, so one that is only read has the present tables.
      if (access === "read") return;
      // It holds the sessions of T3 Code servers, or says who works on what.
      if (folder !== null) chmodSync(file, 0o600);
      const version = 1 + migrations.length;
      const found = this.get("PRAGMA user_version")!["user_version"] as number;
      if (found !== version) {
        // Not in a "-wal", so that the file itself has the new version as soon as it holds, for `check` to read.
        this.exec("PRAGMA journal_mode = DELETE");
        this.transaction(() => {
          for (const step of found === 0 ? [schema] : migrations.slice(found - 1)) {
            if (typeof step === "string") this.exec(step);
            // One in memory is always new.
            else step(this, { folder: folder!, now: now() });
          }
          this.exec(`PRAGMA application_id = ${mark}; PRAGMA user_version = ${version}`);
        });
      }
      this.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  get isTransaction(): boolean {
    return this.#db.isTransaction;
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }
  prepared(sql: string): StatementSync {
    return this.#statements.getOrInsertComputed(sql, () => this.#db.prepare(sql));
  }
  run(sql: string, ...values: SQLInputValue[]): number {
    const changes = Number(this.prepared(sql).run(...values).changes);
    if (changes > 0) {
      const table = WRITES_TO.exec(sql)?.[1];
      if (table === undefined) this.#otherWrites++;
      else this.#writes.set(table, (this.#writes.get(table) ?? 0) + 1);
    }
    return changes;
  }
  /** Is another number once anything was written to one of these tables through this connection. */
  writesTo(tables: readonly string[]): number {
    return tables.reduce((sum, table) => sum + (this.#writes.get(table) ?? 0), this.#otherWrites);
  }
  /** Is another number once any other connection has written something. */
  get othersWrote(): number {
    return this.get("PRAGMA data_version")!["data_version"] as number;
  }
  all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.prepared(sql).all(...values).map((row) => ({ ...row }));
  }
  get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.prepared(sql).get(...values);
  }

  /** Does all of it or nothing. */
  transaction<Result>(work: () => Result): Result {
    if (this.#db.isTransaction) return work();
    this.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.exec("COMMIT");
      return result;
    } catch (error) {
      this.exec("ROLLBACK");
      this.#otherWrites++;
      throw error;
    }
  }

  /** Does something, gives what came of it, and leaves everything as it was. */
  tried<Result>(work: () => Result): Result {
    if (this.#db.isTransaction) throw new Error("What is only tried cannot be a part of something else.");
    this.exec("BEGIN IMMEDIATE");
    try {
      return work();
    } finally {
      this.exec("ROLLBACK");
      this.#otherWrites++;
    }
  }
}
