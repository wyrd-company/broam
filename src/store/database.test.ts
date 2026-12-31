import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { check, Database, OtherVersionError, type Tables } from "./database.ts";

const ONE = { name: "one.db", mark: 1 };

test("a file of an earlier version gets each migration after its version once, in their order, or none of them", () => {
  const folder = mkdtempSync(join(tmpdir(), "broam-database-"));
  const opened = (tables: Tables): Record<string, unknown> => {
    const db = new Database(folder, tables, "write");
    const found = { ...db.get("PRAGMA user_version"), ...db.get("SELECT * FROM budget") };
    db.close();
    return found;
  };
  const [first, second, third]: Tables[] = [
    { ...ONE, schema: "CREATE TABLE budget (name TEXT) STRICT", migrations: [] },
    { ...ONE, schema: "CREATE TABLE budget (name TEXT, share INTEGER) STRICT", migrations: ["ALTER TABLE budget ADD COLUMN share INTEGER"] },
    { ...ONE, schema: "CREATE TABLE budget (name TEXT, share INTEGER) STRICT", migrations: ["ALTER TABLE budget ADD COLUMN share INTEGER", "UPDATE budget SET share = coalesce(share, 0) + 10"] },
  ];
  try {
    const db = new Database(folder, first!, "write");
    db.run("INSERT INTO budget VALUES ('Storefront')");
    db.close();
    assert.throws(() => opened({ ...second!, migrations: [...second!.migrations, "UPDATE missing SET share = 1"] }), /no such table/u);
    assert.deepEqual(opened(first!), { user_version: 1, name: "Storefront" });
    // From the first to the third at once, and then no more.
    const converted = new Database(folder, third!, "write");
    // Also while it is open, and so when it is killed now, the file says that it is newer to an earlier version.
    assert.throws(() => check(folder, second!), (error: unknown) => error instanceof OtherVersionError && error.kind === "newer");
    converted.close();
    assert.deepEqual(opened(third!), { user_version: 3, name: "Storefront", share: 10 });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("says when a table was written to, here or by another connection", () => {
  const folder = mkdtempSync(join(tmpdir(), "broam-database-"));
  const tables = { ...ONE, schema: "CREATE TABLE budget (name TEXT) STRICT; CREATE TABLE share (percent INTEGER) STRICT;", migrations: [] };
  const [db, other] = [new Database(folder, tables, "write"), new Database(folder, tables, "read")];
  /** Which of the numbers are others after something was done. */
  const changedBy = (work: () => void): boolean[] => {
    const numbers = (): number[] => [db.writesTo(["budget"]), db.writesTo(["share"]), db.writesTo(["budget", "share"]), other.othersWrote];
    const before = numbers();
    work();
    return numbers().map((number, index) => number !== before[index]);
  };
  try {
    assert.deepEqual(changedBy(() => db.run("INSERT INTO budget VALUES ('Storefront')")), [true, false, true, true]);
    assert.deepEqual(changedBy(() => db.run("INSERT OR REPLACE INTO share VALUES (10)")), [false, true, true, true]);
    assert.deepEqual(changedBy(() => db.run("UPDATE share SET percent = 20")), [false, true, true, true]);
    assert.deepEqual(changedBy(() => db.run("DELETE FROM budget WHERE name = 'Docs'")), [false, false, false, false], "nothing was deleted");
    assert.deepEqual(changedBy(() => db.run("DELETE FROM budget")), [true, false, true, true]);
    assert.deepEqual(changedBy(() => db.run("WITH one AS (SELECT 1 AS percent) INSERT INTO share SELECT percent FROM one")), [true, true, true, true], "whatever it cannot tell can be any table");
    // What was read in the middle does not hold after it is taken back.
    let middle = -1;
    const failing = (): void => db.transaction(() => {
      db.run("INSERT INTO budget VALUES ('Docs')");
      middle = db.writesTo(["budget"]);
      throw new Error("No.");
    });
    assert.throws(failing, /No\./u);
    assert.notEqual(db.writesTo(["budget"]), middle);
    assert.deepEqual(changedBy(() => void other.get("SELECT * FROM share")), [false, false, false, false]);
  } finally {
    db.close();
    other.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
