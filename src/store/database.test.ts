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
