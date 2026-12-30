import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { OtherVersionError } from "../src/store/database.ts";
import { Store } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";

const RELEASES = new URL("releases/", import.meta.url);
const FILES = { "broam.db": Store, "turns.db": TurnStore } as const;

async function inFolder(use: (folder: string) => void | Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "broam-releases-"));
  try {
    await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Puts the two files that a release left into a folder. */
function leave(release: string, folder: string): void {
  for (const name of ["broam", "turns"]) {
    const db = new DatabaseSync(join(folder, `${name}.db`));
    db.exec(readFileSync(new URL(`${release}/${name}.sql`, RELEASES), "utf8"));
    db.close();
  }
}

/** The version of a file and its tables and indexes, whatever is said about them in comments. */
function shapeOf(file: string): { readonly version: unknown; readonly tables: Record<string, string> } {
  const db = new DatabaseSync(file, { readOnly: true });
  const version = db.prepare("PRAGMA user_version").get()!["user_version"];
  const tables = Object.fromEntries(db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all().map(({ name, sql }) => [name, (sql as string).replaceAll(/--.*$/gmu, "").replaceAll(/\s+/gu, " ")]));
  db.close();
  return { version, tables };
}

for (const release of readdirSync(RELEASES)) {
  test(`the files that Broam ${release} left open with what is in them, and have the tables of a new one`, () =>
    inFolder((folder) => {
      leave(release, folder);
      // Twice, because the first time can convert them.
      for (const _ of [1, 2]) {
        const [turns, store] = [new TurnStore(folder), new Store(folder)];
        const [workspace] = store.workspaces();
        assert.equal(workspace!.name, "build-box");
        assert.deepEqual(store.overrides().map(({ workspace: of, thread, amount, by }) => [of, thread, amount, by.name]), [[workspace!.id, "storefront-1", 5, "Ana Lee"]]);
        assert.equal(store.usageOf({ provider: "claude", account: "claude-1" }, 0).length, 24);
        assert.equal(turns.startByRequest(workspace!.id, "task-1")!.status, "admitted");
        for (const one of [store, turns]) one.close();
      }
      const fresh = join(folder, "fresh");
      for (const [name, Kind] of Object.entries(FILES)) {
        new Kind(fresh).close();
        assert.deepEqual(shapeOf(join(folder, name)), shapeOf(join(fresh, name)), `The tables of ${name} changed, and a file that Broam ${release} left does not get the change. Add a migration beside them.`);
      }
    }));
}

for (const [version, kind] of [[2, "newer"], [813_616_196, "preview"], [0, "unknown"], [-1, "unknown"]] as const) {
  test(`files of version ${version} are refused as ${kind}, and left as they were`, () =>
    inFolder((folder) => {
      leave("0.1.0", folder);
      for (const [name, Kind] of Object.entries(FILES)) {
        const file = join(folder, name);
        const db = new DatabaseSync(file);
        db.exec(`PRAGMA user_version = ${version}`);
        db.close();
        const [before, beside] = [readFileSync(file), readdirSync(folder)];
        assert.throws(() => new Kind(folder), (error: unknown) => error instanceof OtherVersionError && error.kind === kind && error.message.startsWith(file));
        assert.deepEqual(readFileSync(file), before);
        assert.deepEqual(readdirSync(folder), beside);
      }
    }));
}
