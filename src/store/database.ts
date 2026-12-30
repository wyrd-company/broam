import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";

/** A file that this version cannot use: one of a preview, one of a newer version, or one that no Broam made. */
export class OtherVersionError extends Error {
  readonly kind: "preview" | "newer" | "unknown";

  constructor(kind: OtherVersionError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

/** The tables of one of Broam's files. */
export interface Tables {
  /** What a new file gets: always the tables of the present version. */
  readonly schema: string;
  /**
   * SQL that turns a file of one version into one of the next, the oldest first. The tables of Broam 0.1.0 are version 1,
   * and each entry adds one. So a change of `schema` needs an entry here, and an entry that was released never changes.
   */
  readonly migrations: readonly string[];
}

/** The previews before 0.1.0 took their version from a hash of the tables. Every one that was published is far above this, and no count comes near it. */
const HIGHEST_COUNT = 1_000_000;

export type Row = Record<string, SQLOutputValue>;

/**
 * How a file is opened. `alone`: no other process can open it that way as long as this one runs. `write`: other
 * connections can read it. `read`: it is there already, and nothing can be written.
 */
export type Access = "alone" | "write" | "read";

/** One SQLite file, which carries the version of its tables. */
export class Database {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  /** `file` is `null` for one that is kept in memory. */
  constructor(file: string | null, { schema, migrations }: Tables, access: Access) {
    const version = 1 + migrations.length;
    this.#db = new DatabaseSync(file ?? ":memory:", { readOnly: access === "read" });
    // It holds the sessions of T3 Code servers, or says who works on what.
    if (file !== null && access !== "read") chmodSync(file, 0o600);
    // Another connection can be writing. Without a wait, the second one to come would fail.
    this.exec(`PRAGMA busy_timeout = ${access === "alone" ? 0 : 10_000}; PRAGMA locking_mode = ${access === "alone" ? "EXCLUSIVE" : "NORMAL"}; PRAGMA foreign_keys = ON;`);
    const isNew = this.get("SELECT count(*) AS tables FROM sqlite_schema")!["tables"] === 0;
    const found = this.get("PRAGMA user_version")!["user_version"] as number;
    if (!isNew && (found < 1 || found > version)) {
      this.#db.close();
      if (found > HIGHEST_COUNT) throw new OtherVersionError("preview", `${file} was made by a preview of Broam.`);
      if (found > version) throw new OtherVersionError("newer", `${file} was made by a newer version of Broam.`);
      throw new OtherVersionError("unknown", `${file} was not made by Broam.`);
    }
    // Whoever writes a file opens it first, so one that is only read has the present tables.
    if (access === "read") return;
    this.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    if (!isNew && found === version) return;
    this.transaction(() => {
      for (const sql of isNew ? [schema] : migrations.slice(found - 1)) this.exec(sql);
      this.exec(`PRAGMA user_version = ${version}`);
    });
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
    return Number(this.prepared(sql).run(...values).changes);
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
    }
  }
}
