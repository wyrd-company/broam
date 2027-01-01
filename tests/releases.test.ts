import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { check, OtherVersionError } from "../src/store/database.ts";
import { Store, TABLES } from "../src/store/store.ts";
import { TABLES as TURN_TABLES, TurnStore } from "../src/store/turn-store.ts";

const RELEASES = new URL("releases/", import.meta.url);
const FILES = [{ ...TURN_TABLES, Kind: TurnStore }, { ...TABLES, Kind: Store }] as const;
const PREVIEW = 813_616_196;

function inFolder(use: (folder: string) => void): void {
  const folder = mkdtempSync(join(tmpdir(), "broam-releases-"));
  try {
    use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Does something to a file with SQLite alone, and without a trace beside it. */
function change(file: string, sql: string): void {
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
}

/** Puts the two files that a release left into a folder. */
function leave(release: string, folder: string): void {
  for (const name of ["broam", "turns"]) change(join(folder, `${name}.db`), readFileSync(new URL(`${release}/${name}.sql`, RELEASES), "utf8"));
}

/** Everything in a folder: each file with its bytes and its mode. */
const contentOf = (folder: string): Record<string, readonly [number, string]> => Object.fromEntries(readdirSync(folder).map((name) => [name, [statSync(join(folder, name)).mode & 0o777, readFileSync(join(folder, name)).toString("base64")]]));

/** What a file's tables and indexes are, however they came to be: a column that was added by a migration has other text than one that was always there. */
function shapeOf(file: string): Record<string, unknown> {
  const db = new DatabaseSync(file, { readOnly: true });
  const all = (sql: string, ...given: string[]): Record<string, unknown>[] => db.prepare(sql).all(...given).map((row) => ({ ...row }));
  const textOf = (sql: string): string => sql.replaceAll(/--.*$/gmu, "").replaceAll(/\s+/gu, " ").replaceAll(/ ?([(),]) ?/gu, "$1");
  const shape = Object.fromEntries(
    all("SELECT name, type, wr, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name, ...kind }) => {
      const table = name as string;
      const text = textOf(all("SELECT sql FROM sqlite_schema WHERE name = ?", table)[0]!["sql"] as string);
      return [table, {
        ...kind,
        columns: all("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid", table),
        references: all('SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq', table),
        // An index that a constraint made has no text of its own, and is told by its columns.
        indexes: all('SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name', table).map((index) => {
          const sql = all("SELECT sql FROM sqlite_schema WHERE name = ?", index["name"] as string)[0]?.["sql"] as string | null | undefined;
          return { ...index, sql: sql == null ? null : textOf(sql), columns: all("SELECT seqno, cid, desc, coll, key FROM pragma_index_xinfo(?)", index["name"] as string) };
        }),
        // No pragma tells these.
        rest: text.match(/AUTOINCREMENT|DEFERRABLE INITIALLY DEFERRED|CHECK\(|COLLATE \w+/giu),
      }];
    }),
  );
  db.close();
  return shape;
}

/** Whether each file is refused by a look and by opening it, as one kind, and everything is as it was then. */
function refuses(folder: string, name: string, kind: OtherVersionError["kind"]): void {
  const before = contentOf(folder);
  const { Kind, ...tables } = FILES.find((one) => one.name === name)!;
  for (const open of [() => check(folder, tables), () => new Kind(folder)]) {
    assert.throws(open, (error: unknown) => error instanceof OtherVersionError && error.kind === kind && error.message.startsWith(join(folder, name)), `${name} as ${kind}`);
    assert.deepEqual(contentOf(folder), before);
  }
  if (process.platform === "linux") assert.ok(!readdirSync("/proc/self/fd").some((fd) => existsSync(`/proc/self/fd/${fd}`) && readlinkSync(`/proc/self/fd/${fd}`).startsWith(folder)), "nothing is held open");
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
        assert.equal(store.usageOf({ provider: "claude", account: "claude-1" }, 0).length, { "0.1.0": 24, "0.1.3": 246 }[release]);
        assert.equal(turns.startByRequest(workspace!.id, "task-1")!.status, "admitted");
        for (const one of [store, turns]) one.close();
      }
      const fresh = join(folder, "fresh");
      for (const { name, Kind } of FILES) {
        new Kind(fresh).close();
        assert.deepEqual(shapeOf(join(folder, name)), shapeOf(join(fresh, name)), `The tables of ${name} changed, and a file that Broam ${release} left does not get the change. Add a migration beside them.`);
      }
    }));
}

test("a file of a preview, a newer version or anything else is refused, and left as it was", () => {
  for (const { name, migrations } of FILES) {
    const now = 1 + migrations.length;
    const other = FILES.find((one) => one.name !== name)!;
    const cases: readonly (readonly [OtherVersionError["kind"], (file: string, folder: string) => void])[] = [
      ["preview", (file) => change(file, `PRAGMA application_id = 0; PRAGMA user_version = ${PREVIEW}`)],
      ["newer", (file) => change(file, `PRAGMA user_version = ${now + 1}`)],
      ["unknown", (file) => change(file, "PRAGMA user_version = 0")],
      ["unknown", (file) => change(file, "PRAGMA user_version = -1")],
      // Somebody else's file, which counts its versions as well.
      ["unknown", (file) => change(file, `PRAGMA application_id = 0; PRAGMA user_version = ${now}`)],
      // Broam's other file.
      ["unknown", (file, folder) => renameSync(join(folder, other.name), file)],
      // One without a table that has a version, or neither that nor a mark.
      ...[PREVIEW, 2, 0].map((version) => [version === PREVIEW ? "preview" : "unknown", (file: string) => (rmSync(file), change(file, `PRAGMA user_version = 1; PRAGMA user_version = ${version}`))] as const),
      // One that is damaged: no SQLite file, a part of one, and one whose list of tables is lost.
      ["unknown", (file) => writeFileSync(file, "budgets\n")],
      ["unknown", (file) => truncateSync(file, 60)],
      ["unknown", (file) => truncateSync(file, 8192)],
      ["unknown", (file) => writeFileSync(file, readFileSync(file).fill(0xff, 100, 4096))],
    ];
    for (const [kind, spoil] of cases) for (const mode of [0o644, 0o400]) {
      inFolder((folder) => {
        leave("0.1.0", folder);
        spoil(join(folder, name), folder);
        chmodSync(join(folder, name), mode);
        refuses(folder, name, kind);
      });
    }
  }
});

test("a file with an unfinished log beside it is refused as it is, and Broam's own goes on with what is in that", () =>
  inFolder((folder) => {
    const lives = join(folder, "lives");
    const [turns, store] = [new TurnStore(lives), new Store(lives)];
    store.setState("started-at", 7);
    /** Both files as a Broam leaves them that is killed now. */
    const killed = (name: string, header: { readonly version?: number; readonly mark?: number } = {}): string => {
      const left = join(folder, name);
      mkdirSync(left);
      for (const file of readdirSync(lives)) copyFileSync(join(lives, file), join(left, file));
      for (const { name: file } of FILES) {
        const bytes = readFileSync(join(left, file));
        if (header.version !== undefined) bytes.writeInt32BE(header.version, 60);
        if (header.mark !== undefined) bytes.writeInt32BE(header.mark, 68);
        writeFileSync(join(left, file), bytes);
      }
      return left;
    };
    const own = killed("own");
    const refused = [["preview", killed("preview", { version: PREVIEW, mark: 0 })], ["newer", killed("newer", { version: 1_000 })], ["unknown", killed("unknown", { mark: 7 })]] as const;
    for (const one of [store, turns]) one.close();

    assert.ok(statSync(join(own, "broam.db-wal")).size > 0);
    for (const [kind, left] of refused) for (const { name } of FILES) refuses(left, name, kind);
    const again = [new TurnStore(own), new Store(own)] as const;
    assert.equal(again[1].state("started-at"), 7);
    for (const one of again) one.close();
  }));
