import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";

/** A store that another version of Broam made. */
export class OtherVersionError extends Error {}

export type Row = Record<string, SQLOutputValue>;

/**
 * How a file is opened. `alone`: no other process can open it that way as long as this one runs. `write`: other
 * connections can read it. `read`: it is there already, and nothing can be written.
 */
export type Access = "alone" | "write" | "read";

/** One SQLite file. The version of its tables follows from their definition, so that no change of them can be forgotten. */
export class Database {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  /** `file` is `null` for one that is kept in memory. */
  constructor(file: string | null, schema: string, access: Access) {
    const version = createHash("sha256").update(schema).digest().readUInt32BE() >>> 1;
    this.#db = new DatabaseSync(file ?? ":memory:", { readOnly: access === "read" });
    // It holds the sessions of T3 Code servers, or says who works on what.
    if (file !== null && access !== "read") chmodSync(file, 0o600);
    // Another connection can be writing. Without a wait, the second one to come would fail.
    this.exec(`PRAGMA busy_timeout = ${access === "alone" ? 0 : 10_000}; PRAGMA locking_mode = ${access === "alone" ? "EXCLUSIVE" : "NORMAL"}; PRAGMA foreign_keys = ON;`);
    const isNew = this.get("SELECT count(*) AS tables FROM sqlite_schema")!["tables"] === 0;
    if (!isNew && this.get("PRAGMA user_version")!["user_version"] !== version) {
      this.#db.close();
      throw new OtherVersionError(`${file} was made by another version of Broam.`);
    }
    if (access === "read") return;
    this.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.transaction(() => {
      this.exec(schema);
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
