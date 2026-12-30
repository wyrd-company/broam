import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Database, type Tables } from "./database.ts";

test("a file of an earlier version gets each migration after its version once, in their order, or none of them", () => {
  const folder = mkdtempSync(join(tmpdir(), "broam-database-"));
  const file = join(folder, "one.db");
  const opened = (tables: Tables): Record<string, unknown> => {
    const db = new Database(file, tables, "write");
    const found = { ...db.get("PRAGMA user_version"), ...db.get("SELECT * FROM budget") };
    db.close();
    return found;
  };
  const [first, second, third]: Tables[] = [
    { schema: "CREATE TABLE budget (name TEXT) STRICT", migrations: [] },
    { schema: "CREATE TABLE budget (name TEXT, share INTEGER) STRICT", migrations: ["ALTER TABLE budget ADD COLUMN share INTEGER"] },
    { schema: "CREATE TABLE budget (name TEXT, share INTEGER) STRICT", migrations: ["ALTER TABLE budget ADD COLUMN share INTEGER", "UPDATE budget SET share = coalesce(share, 0) + 10"] },
  ];
  try {
    const db = new Database(file, first!, "write");
    db.run("INSERT INTO budget VALUES ('Storefront')");
    db.close();
    assert.throws(() => opened({ ...second!, migrations: [...second!.migrations, "UPDATE missing SET share = 1"] }), /no such table/u);
    assert.deepEqual(opened(first!), { user_version: 1, name: "Storefront" });
    // From the first to the third at once, and then no more.
    assert.deepEqual(opened(third!), { user_version: 3, name: "Storefront", share: 10 });
    assert.deepEqual(opened(third!), { user_version: 3, name: "Storefront", share: 10 });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
