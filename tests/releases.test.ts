import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { Budgets } from "../src/budgets/budgets.ts";
import { check, OtherVersionError } from "../src/store/database.ts";
import { Store, TABLES } from "../src/store/store.ts";
import { TABLES as TURN_TABLES, TurnStore } from "../src/store/turn-store.ts";

const RELEASES = new URL("releases/", import.meta.url);
const FILES = [{ ...TURN_TABLES, Kind: TurnStore }, { ...TABLES, Kind: Store }] as const;
const PREVIEW = 813_616_196;
/** A minute after the files of 0.2.0 were left. */
const UPDATED = 1_807_585_260;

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

/** A short test left these: an override, some usage and a start. */
function hasWork(store: Store, turns: TurnStore, usage: number): void {
  const [workspace] = store.workspaces();
  assert.deepEqual(store.overrides().map(({ workspace: of, thread, amount, by }) => [of, thread, amount, by.name]), [[workspace!.id, "storefront-1", 5, "Ana Lee"]]);
  assert.equal(store.usageOf({ provider: "claude", account: "claude-1" }, 0).length, usage);
  assert.equal(turns.startByRequest(workspace!.id, "task-1")!.status, "admitted");
}
/** What each release left in its files. */
const LEFT: Readonly<Record<string, (store: Store, turns: TurnStore) => void>> = {
  "0.1.0": (store, turns) => hasWork(store, turns, 24),
  "0.1.3": (store, turns) => hasWork(store, turns, 246),
  // The limits by type of work that 0.1.3 had. `work-types.test.ts` has what Broam makes of them.
  "0.1.3-limits": (store) => {
    const { division } = new Budgets(store).now();
    assert.deepEqual([[...division.budgets.keys()], [...division.caps].map(([type, { share, only }]) => [type, share, [...only]])], [["storefront"], [["dependency-updates", 10, []], ["review", 100, [["claude/7d", 15]]], ["orchestration", 0, []], ["building", 60, []], ["accessibility", 30, []]]]);
  },
  // `an update from 0.2.0` has what becomes of everything in it.
  "0.2.0": (store, turns) => {
    assert.deepEqual([...new Budgets(store).now().division.budgets.keys()], ["storefront", "storefront/checkout", "storefront/search", "maintenance", "guides"]);
    assert.equal(turns.startByRequest(store.workspaces()[0]!.id, "goes-delegated")!.status, "admitted");
  },
};
for (const release of readdirSync(RELEASES)) {
  test(`the files that Broam ${release} left open with what is in them, and have the tables of a new one`, () =>
    inFolder((folder) => {
      leave(release, folder);
      // Twice, because the first time can convert them.
      for (const _ of [1, 2]) {
        const [turns, store] = [new TurnStore(folder, () => UPDATED), new Store(folder, "write", () => UPDATED)];
        assert.equal(store.workspaces()[0]!.name, "build-box");
        LEFT[release]!(store, turns);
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

suite("an update from 0.2.0", () => {
  type Rows = Record<string, unknown>[];
  /** Asks a file something, without changing it. */
  const ask = (folder: string, name: "broam" | "turns", sql: string): Rows => {
    const db = new DatabaseSync(join(folder, `${name}.db`), { readOnly: true });
    const rows = db.prepare(sql).all().map((row) => ({ ...row }));
    db.close();
    return rows;
  };
  /** Every row of every table, by the columns that the table had before. */
  const everything = (folder: string, name: "broam" | "turns", columns?: Record<string, string>): { readonly columns: Record<string, string>; readonly rows: Record<string, Rows> } => {
    const of = columns ?? Object.fromEntries(ask(folder, name, "SELECT tables.name, group_concat('\"' || columns.name || '\"') AS columns FROM sqlite_schema AS tables JOIN pragma_table_info(tables.name) AS columns WHERE tables.type = 'table' GROUP BY 1").map((row) => [row["name"] as string, row["columns"] as string]));
    return { columns: of, rows: Object.fromEntries(Object.entries(of).map(([table, names]) => [table, ask(folder, name, `SELECT ${names} FROM "${table}"`)])) };
  };
  const update = (folder: string, now = UPDATED): void => {
    for (const one of [new TurnStore(folder, () => now), new Store(folder, "write", () => now)]) one.close();
  };
  /** Leaves the files of 0.2.0, changes them, updates them, and gives a way to ask both. */
  const updated = (use: (broam: (sql: string) => Rows, turns: (sql: string) => Rows, folder: string) => void, before: { readonly broam?: string; readonly turns?: string } = {}): void =>
    inFolder((folder) => {
      leave("0.2.0", folder);
      for (const name of ["broam", "turns"] as const) if (before[name] !== undefined) change(join(folder, `${name}.db`), before[name]);
      update(folder);
      use((sql) => ask(folder, "broam", sql), (sql) => ask(folder, "turns", sql), folder);
    });
  /** The path that each budget had, in place of its ID. */
  const PATH = "(SELECT legacy_owner FROM budget_alias WHERE is_direct = 1 AND budget_alias.budget_id = own.budget_id)";
  const round = (value: unknown): number => Math.round((value as number) * 1e6) / 1e6;

  /** What 0.3 has no use for: what was set aside on single limits, whose turn it was to borrow there, and the gates that were narrowed there. */
  const GONE: Readonly<Record<string, readonly string[]>> = { start: ["reserved", "releases"], claim: ["parts", "releases"], pending_send: ["pools"] };
  const withoutGone = (rows: Record<string, Rows>): Record<string, Rows> =>
    Object.fromEntries(Object.entries(rows).filter(([table]) => !["narrowed", "borrower"].includes(table)).map(([table, all]) => [table, all.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !GONE[table]?.includes(name))))]));
  const columnsLeft = (columns: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(columns).filter(([table]) => !["narrowed", "borrower"].includes(table)).map(([table, names]) => [table, names.split(",").filter((name) => !GONE[table]?.includes(name.replaceAll('"', ""))).join(",")]));

  test("keeps every row that 0.2 had and that 0.3 has a use for, and a second start changes nothing", () =>
    inFolder((folder) => {
      leave("0.2.0", folder);
      const before = { broam: everything(folder, "broam"), turns: everything(folder, "turns") };
      update(folder);
      assert.deepEqual(everything(folder, "broam", columnsLeft(before.broam.columns)).rows, withoutGone(before.broam.rows));
      // What names a budget in `turns.db` has its ID now, and the gates are others.
      const [was, is] = [withoutGone(before.turns.rows), everything(folder, "turns", columnsLeft(before.turns.columns)).rows];
      for (const [table, rows] of Object.entries(was)) {
        if (table === "gate_state") continue;
        const apart = new Set(["owner", "status", "work", "budget", "ended_at"]);
        const rest = (all: Rows): Rows => all.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !["start", "release"].includes(table) || !apart.has(name))));
        assert.deepEqual(rest(is[table]!), rest(rows), table);
      }
      const once = { broam: everything(folder, "broam"), turns: everything(folder, "turns") };
      update(folder, UPDATED + 1000);
      assert.deepEqual({ broam: everything(folder, "broam"), turns: everything(folder, "turns") }, once);
      assert.deepEqual(ask(folder, "broam", "PRAGMA foreign_key_check"), []);
      assert.deepEqual(ask(folder, "broam", "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
    }));

  test("gives each of the same files the same IDs", () => {
    const all: Rows[] = [];
    for (const _ of [1, 2]) updated((broam) => all.push(broam("SELECT id FROM budget UNION SELECT id FROM work_type UNION SELECT id FROM audit_event")));
    assert.deepEqual(all[0], all[1]);
    for (const { id } of all[0]!) assert.match(id as string, /^(bdg_unassigned|(bdg|wt|ae)_[0-7][0-9A-HJKMNP-TV-Z]{25})$/u);
  });

  test("makes every product, epic and finished epic a budget, and the shares still add up", () =>
    updated((broam) => {
      const rows = broam(`SELECT ${PATH} AS path, kind, status, name, parent_id, share, lends, never_borrows, thread_group, estimate_usd, tasks_total, tasks_done, closed_at, auto_close_grant, close_authority_from FROM (SELECT *, id AS budget_id, rowid AS number FROM budget) AS own ORDER BY number`);
      const budget = (path: string, kind: string, name: string, share: number, rest: Record<string, unknown> = {}): Record<string, unknown> => ({ path, kind, status: "active", name, parent_id: null, share, lends: 1, never_borrows: 0, thread_group: null, estimate_usd: null, tasks_total: null, tasks_done: null, closed_at: null, auto_close_grant: null, close_authority_from: null, ...rest });
      assert.deepEqual(rows, [
        // It had 50, and its epics have 20 of that.
        budget("storefront", "ongoing", "Storefront", 30),
        // Claude's two lines come to 500, and the one of Codex to 440.
        budget("storefront/checkout", "epic", "Checkout", 15, { thread_group: "group-checkout", estimate_usd: 500, tasks_total: 20, tasks_done: 5 }),
        // It was finished and put back.
        budget("storefront/search", "epic", "Search", 5),
        budget("maintenance", "ongoing", "Maintenance", 10, { never_borrows: 1 }),
        budget("guides", "ongoing", "Guides", 8, { lends: 0 }),
        budget("unassigned", "system", "Unassigned", 22),
        // It was finished, put back and finished again.
        budget("storefront/launch", "epic", "Launch", 0, { status: "closed", closed_at: 1_805_698_800, estimate_usd: 375, tasks_total: 20, tasks_done: 12 }),
      ]);
      assert.equal(rows.reduce((sum, { share }) => sum + (share as number), 0) + 10, 100);
      const [{ id: workspace }] = broam("SELECT id FROM workspace") as [{ id: string }];
      const none = { "work-types": [], "thread-groups": [], repos: [], projects: [], workspaces: [], operator: null };
      const rules = Object.fromEntries(broam(`SELECT ${PATH} AS path, rules_json FROM (SELECT *, id AS budget_id FROM budget) AS own`).map(({ path, rules_json: text }) => [path as string, JSON.parse(text as string) as unknown]));
      assert.deepEqual(rules, { storefront: { ...none, projects: [{ workspace, project: "shop" }] }, "storefront/checkout": { ...none, projects: [{ workspace, project: "payments" }] }, "storefront/search": none, "storefront/launch": none, maintenance: { ...none, "work-types": ["dependency-updates", "review"] }, guides: none, unassigned: none });
      assert.deepEqual(broam(`SELECT ${PATH} AS path, effective_at, share FROM share_history AS own ORDER BY path`), rows.map(({ path, share }) => ({ path, effective_at: UPDATED, share })).toSorted((one, other) => ((one.path as string) < (other.path as string) ? -1 : 1)));
    }));

  test("has each path lead where its work counted, and those of nothing nowhere", () =>
    updated((broam) => {
      // `gizmo` was removed, and only a start that waits names `storefront/brand-new`.
      assert.deepEqual(broam(`SELECT own.legacy_owner AS owner, ${PATH} AS path FROM budget_alias AS own WHERE is_direct = 0 ORDER BY 1`), ["storefront/brand-new", "storefront/other", "storefront/tiny"].map((owner) => ({ owner, path: "storefront" })));
      assert.deepEqual(broam("SELECT count(*) AS count FROM budget_alias WHERE is_direct = 1"), [{ count: 7 }]);
    }));

  test("takes what a person said of a thread for an operator's choice, and what an agent said for what it declares", () =>
    updated((broam) => {
      assert.deepEqual(broam(`SELECT thread, ${PATH} AS path, change_set_id FROM thread_attribution AS own ORDER BY 1`), [{ thread: "pinned-1", path: "storefront/checkout", change_set_id: null }]);
      assert.deepEqual(broam(`SELECT thread, ${PATH} AS path FROM (SELECT *, declared_budget AS budget_id FROM thread_meta WHERE declared_budget IS NOT NULL) AS own ORDER BY 1`), [["docs-1", "guides"], ["free-1", "unassigned"], ["launch-1", "storefront/launch"], ["search-1", "storefront/search"], ["tiny-1", "storefront"], ["undone-1", "storefront/search"]].map(([thread, path]) => ({ thread, path })));
      // `gizmo-1` names a budget that is gone, and `cleared-1` lost its label.
      assert.deepEqual(broam("SELECT thread, project, thread_group FROM thread_meta WHERE thread IN ('gizmo-1', 'cleared-1', 'checkout-1') ORDER BY 1"), [{ thread: "checkout-1", project: "payments", thread_group: "group-checkout" }, { thread: "cleared-1", project: "docs", thread_group: null }, { thread: "gizmo-1", project: "docs", thread_group: null }]);
      assert.equal(broam("SELECT count(*) AS count FROM thread_meta")[0]!["count"], broam("SELECT count(*) AS count FROM thread")[0]!["count"]);
    }, { broam: "UPDATE label_event SET undone_at = at + 60, undone_number = number WHERE thread = 'undone-1' AND by LIKE '%issuer%'" }));

  test("lists the types of work that something limits or that ran lately, and asks about those that may be steps", () =>
    updated((broam) => {
      assert.deepEqual(broam("SELECT name, review_needed FROM work_type ORDER BY name"), [["accessibility", 0], ["dependency-updates", 0], ["review", 1], ["writing", 0]].map(([name, needed]) => ({ name, review_needed: needed })));
      assert.deepEqual(broam("SELECT name, value FROM setting WHERE name LIKE 'share:cap:%' ORDER BY 1"), [{ name: "share:cap:accessibility", value: "1" }, { name: "share:cap:accessibility@codex/7d", value: "2" }], "the old limit holds as it did");
    }, { broam: "UPDATE thread SET latest_run_at = 1807542000 WHERE id = 'docs-1'" }));

  test("counts all that a budget ever used once, also in a week of which a part is still kept", () =>
    updated((broam) => {
      const cutoff = broam("SELECT min(start) AS start FROM usage")[0]!["start"] as number;
      assert.ok(broam("SELECT 1 FROM period WHERE window = '7d' AND start < (SELECT min(start) FROM interval) AND end > (SELECT min(start) FROM interval)").length > 0, "one week is cut");
      const before = Object.fromEntries(broam(`SELECT ${PATH} AS path, pre_retention_usd AS usd FROM budget_lifetime_spend AS own`).map(({ path, usd }) => [path as string, round(usd)]));
      // Every thread worked by the same plan on each of these days, and for one owner.
      const days = (cutoff - (1_803_891_600 + 5 * 3600)) / 86_400;
      assert.equal(days, 8);
      assert.deepEqual(before, { storefront: (30 + 5) * days, "storefront/checkout": (20 + 10 + 20 + 10) * days, "storefront/launch": 10 * days, "storefront/search": 20 * days, maintenance: (10 + 10) * days, guides: 10 * days, unassigned: 5 * days });
      // With what is kept it is all that was ever measured, but for what `gizmo` used, which has no budget.
      const all = broam("SELECT sum(work) AS usd FROM period_charge WHERE window IN ('7d', 'gemini-weekly') AND owner <> 'gizmo'")[0]!["usd"] as number;
      const inSettled = broam("SELECT sum(price) AS usd FROM usage WHERE start < (SELECT max(end) FROM period WHERE window = '7d') AND session NOT IN (SELECT session FROM period_charge WHERE owner = 'gizmo')")[0]!["usd"] as number;
      assert.equal(round(Object.values(before).reduce((sum, usd) => sum + usd, 0) + inSettled), round(all));
    }));

  test("leaves a week out whose tokens had no price, and one that is inside another", () =>
    updated((broam) => {
      assert.deepEqual(broam(`SELECT ${PATH} AS path FROM budget_lifetime_spend AS own WHERE ${PATH} = 'guides'`), []);
      assert.equal(round(broam(`SELECT pre_retention_usd AS usd FROM budget_lifetime_spend AS own WHERE ${PATH} = 'storefront/checkout'`)[0]!["usd"]), (20 + 10 + 10) * 8);
    }, { broam: "UPDATE period SET work_per_percent = NULL WHERE provider = 'antigravity'; UPDATE period_charge SET work = 120000 WHERE provider = 'antigravity'; DELETE FROM usage WHERE provider = 'antigravity'" }));

  test("puts dollars beside what allowances paid and what overrides have left, each once", () =>
    updated((broam) => {
      const paid = broam(`SELECT window, kind, ${PATH} AS path, percent, usd FROM paid AS own ORDER BY rowid`);
      assert.equal(paid.length, 8);
      for (const { window, percent, usd } of paid) assert.equal(usd === null ? null : round(usd), window === "7d-fable" ? null : round((percent as number) * 10));
      assert.deepEqual([...new Set(paid.map(({ kind, path }) => `${kind} ${path}`))], ["override storefront/checkout", "release storefront/search"]);
      // Claude's week takes 10 dollars for each percent, and the one for Fable 5. So the first leaves more of the 5%.
      const [bounded, endless, withdrawn] = broam("SELECT amount, usd, expires_at FROM override ORDER BY number");
      const spent = broam("SELECT sum(usd) AS usd FROM paid WHERE kind = 'override'")[0]!["usd"] as number;
      assert.ok(spent > 0 && spent < 50);
      assert.deepEqual({ ...bounded, usd: round(bounded!["usd"]) }, { amount: "5", usd: 50, expires_at: 1_808_125_200 }, "until the reset, which comes before seven days are over");
      assert.deepEqual(endless, { amount: '"no-limit"', usd: null, expires_at: UPDATED + 86_400 });
      assert.deepEqual(withdrawn, { amount: "3", usd: null, expires_at: null });
    }));

  test("finds what a percent takes in the open week when no week is settled, and says nothing where nobody knows", () => {
    updated((broam) => assert.deepEqual(broam("SELECT DISTINCT round(usd / percent, 3) AS rate FROM paid WHERE window = '7d' AND provider = 'claude'"), [{ rate: 10 }]), { broam: "UPDATE usage_limit SET learned = NULL" });
    updated((broam) => assert.deepEqual(broam("SELECT DISTINCT usd, budget_id IS NULL AS lost FROM paid"), [{ usd: null, lost: 0 }]), { broam: "UPDATE usage_limit SET learned = NULL; DELETE FROM reading" });
  });

  test("writes down every share that single providers had, which count no more", () =>
    updated((broam) => {
      const [event, ...others] = broam("SELECT at, actor_json, origin, change_set_id, summary, diff_json FROM audit_event");
      assert.deepEqual(others, []);
      assert.deepEqual([event!["at"], event!["actor_json"], event!["origin"], event!["change_set_id"]], [UPDATED, '{"kind":"broam"}', "broam", null]);
      assert.match(event!["summary"] as string, /^Updated from Broam 0\.2: 3 ongoing budgets, 2 active and 1 closed epics/u);
      const changes = JSON.parse(event!["diff_json"] as string) as { readonly target: { readonly name: string }; readonly field: string; readonly before: number; readonly after: number }[];
      assert.deepEqual(changes.map(({ target, field, before, after }) => [target.name, field, before, after]), [["Storefront", "share", 50, 30], ["Storefront", "share@codex/7d", 60, 30], ["Checkout", "share@claude/7d", 12, 15], ["Reserve", "share@codex/7d", 5, 10]]);
    }));

  test("has starts, runs and releases name budgets by their IDs, and wakes the threads that wait", () =>
    updated((broam, turns) => {
      const paths = new Map(broam("SELECT budget_id, legacy_owner FROM budget_alias WHERE is_direct = 1").map(({ budget_id: id, legacy_owner: path }) => [id, path]));
      const named = (id: unknown): unknown => (id === "" ? "" : (paths.get(id) ?? `no budget: ${id as string}`));
      assert.deepEqual(turns("SELECT request_id, owner, is_named, status, expected_usd, wake_attempt, delivered_unused_attempts, woken_at, next_try_at FROM start ORDER BY rowid").map(({ request_id: id, owner, is_named: isNamed, status, expected_usd: usd, ...rest }) => [id, named(owner), isNamed, status, usd, Object.values(rest)]), [
        ["waits-path", "storefront", 1, "waiting", null, [0, 0, null, null]],
        ["waits-nowhere", "", 1, "waiting", null, [0, 0, null, null]],
        ["waits-unassigned", "unassigned", 1, "waiting", null, [0, 0, null, null]],
        ["waits-unnamed", "storefront", 0, "waiting", null, [0, 0, null, null]],
        ["waits-thread", "guides", 1, "queued", null, [0, 0, null, null]],
        ["goes-delegated", "storefront/search", 1, "admitted", 5, [0, 0, null, null]],
        ["goes-workflow", "guides", 1, "admitted", 5, [0, 0, null, null]],
      ]);
      assert.deepEqual(turns("SELECT project, work_type FROM start WHERE request_id = 'waits-nowhere'"), [{ project: "docs", work_type: "accessibility" }]);
      assert.deepEqual(new Set(turns("SELECT work FROM release WHERE number <> 18 AND item <> 'flow'").map(({ work }) => named((JSON.parse(work as string) as { owner: string }).owner))), new Set(["storefront/search", "storefront"]));
      assert.deepEqual(turns("SELECT work FROM release WHERE number = 18 OR item = 'flow' ORDER BY number").map(({ work }) => JSON.parse(work as string) as unknown), [{ kind: "owner", owner: "" }, { kind: "workflow", workspace: "w", workflow: "nightly" }]);
      // A budget was removed while two runs of it went on.
      assert.deepEqual([...turns("SELECT budget FROM claim ORDER BY rowid"), ...turns("SELECT budget FROM pending_send")].map(({ budget }) => named(budget)), ["unassigned", "maintenance", "unassigned"]);
      // What runs set aside is in US dollars now, and what was released before is over, because it was a part of one limit.
      const [first, second] = turns("SELECT usd FROM claim ORDER BY rowid");
      assert.ok(first!["usd"] === null && (second!["usd"] as number) > 0, JSON.stringify([first, second]));
      assert.deepEqual(turns("SELECT count(*) AS count FROM release WHERE ended_at IS NULL"), [{ count: 0 }]);
    }, {
      turns: `UPDATE release SET work = '{"kind":"owner","owner":"gizmo/x"}' WHERE number = 18;
        INSERT INTO release (item, work, provider, account, window, amount, at, launch, launch_number, launches) VALUES ('flow', '{"kind":"workflow","workspace":"w","workflow":"nightly"}', 'claude', 'claude-1', '7d', 2, 1, 'flow-1', 1, 1);
        INSERT INTO claim VALUES ('w', 'one', NULL, NULL, 1, NULL, 'gizmo', '{}', '{}'), ('w', 'two', NULL, NULL, 1, NULL, 'maintenance', '{"claude/7d":0.5}', '{}');
        INSERT INTO pending_send VALUES ('w', 'one', 'm', 1, 'gizmo', '[]');`,
    }));

  test("lets go of what was set aside for starts that are over", () =>
    updated((_, turns) => assert.deepEqual(turns("SELECT request_id, is_reserved, expected_usd FROM start WHERE status = 'admitted' ORDER BY rowid"), [{ request_id: "goes-delegated", is_reserved: 0, expected_usd: null }, { request_id: "goes-workflow", is_reserved: 1, expected_usd: 5 }]), {
      // One had ten minutes to begin. The other began before that, and runs.
      turns: "UPDATE start SET admitted_at = admitted_at - 600; UPDATE start SET run_id = 'run', run_began_at = admitted_at + 60 WHERE request_id = 'goes-workflow'",
    }));

  test("leaves each budget one gate whose number goes on, and none of a budget that is gone", () =>
    updated((broam, turns) => {
      const paths = new Map(broam("SELECT budget_id, legacy_owner FROM budget_alias WHERE is_direct = 1").map(({ budget_id: id, legacy_owner: path }) => [id, path]));
      const gates = turns("SELECT budget, pool, state, number, at, gate, published_number FROM gate_state");
      assert.ok(gates.every(({ pool, gate }) => pool === "" && gate === null));
      assert.deepEqual(new Map(gates.map(({ budget, state, number, published_number: published }) => [paths.get(budget), [state, number, published]])), new Map<unknown, unknown>([
        ["storefront", ["open", 0, 0]], ["storefront/checkout", ["closed", 9, 8]], ["storefront/search", ["open", 2, 2]], ["storefront/launch", ["removed", 8, 8]], ["maintenance", ["open", 0, 0]], ["guides", ["open", 0, 0]], ["unassigned", ["open", 0, 0]],
      ].map(([path, gate]) => [path, gate] as const)));
    }, { turns: "UPDATE gate_state SET state = 'closed', number = 9, at = 1807585200, published_number = 7 WHERE budget = 'storefront/checkout' AND pool = 'claude/7d'; UPDATE gate_state SET number = 8, published_number = 8 WHERE budget = 'storefront/checkout' AND pool = 'codex/7d'" }));

  test("updates a store in which nobody had set anything", () =>
    updated((broam, turns) => {
      assert.deepEqual(broam("SELECT id, share FROM budget"), [{ id: "bdg_unassigned", share: 90 }]);
      assert.deepEqual(broam("SELECT * FROM budget_alias"), [{ legacy_owner: "unassigned", budget_id: "bdg_unassigned", is_direct: 1 }]);
      assert.deepEqual(broam("SELECT * FROM thread_attribution"), []);
      assert.deepEqual(new Set(turns("SELECT owner FROM start").map(({ owner }) => owner)), new Set(["", "bdg_unassigned"]));
    }, { broam: "PRAGMA foreign_keys = OFF; DELETE FROM setting; DELETE FROM finish; DELETE FROM recorded" }));

  test("changes nothing when something in the way stops it, and goes on where it was stopped between the files", () =>
    inFolder((folder) => {
      leave("0.2.0", folder);
      const now = (): number => UPDATED;
      change(join(folder, "broam.db"), "ALTER TABLE removed_charge RENAME TO elsewhere");
      const files = (): readonly unknown[] => [everything(folder, "broam"), everything(folder, "turns")];
      const before = files();
      for (const open of [() => new Store(folder, "write", now), () => new TurnStore(folder, now)]) assert.throws(open, /no such table/u);
      assert.deepEqual(files(), before);
      assert.deepEqual([ask(folder, "broam", "PRAGMA user_version"), ask(folder, "turns", "PRAGMA user_version")], [[{ user_version: 2 }], [{ user_version: 2 }]]);
      change(join(folder, "broam.db"), "ALTER TABLE elsewhere RENAME TO removed_charge");

      // Broam is killed once the first file is done.
      new Store(folder, "write", now).close();
      const budgets = ask(folder, "broam", "SELECT * FROM budget");
      assert.deepEqual(ask(folder, "turns", "PRAGMA user_version"), [{ user_version: 2 }]);
      new TurnStore(folder, () => UPDATED + 60).close();
      assert.deepEqual([ask(folder, "turns", "PRAGMA user_version"), ask(folder, "broam", "SELECT * FROM budget")], [[{ user_version: 3 }], budgets]);
      assert.equal(ask(folder, "turns", "SELECT owner FROM start WHERE request_id = 'waits-path'")[0]!["owner"], budgets[0]!["id"]);
    }));

  test("goes from 0.1.3 to the present in one start", () =>
    inFolder((folder) => {
      leave("0.1.3-limits", folder);
      update(folder);
      assert.deepEqual(ask(folder, "broam", "SELECT name, kind, share FROM budget ORDER BY rowid"), [{ name: "Storefront", kind: "ongoing", share: 50 }, { name: "Unassigned", kind: "system", share: 40 }]);
      assert.deepEqual(ask(folder, "broam", "SELECT name, review_needed FROM work_type ORDER BY name").map(({ name, review_needed: needed }) => [name, needed]), [["accessibility", 0], ["building", 1], ["dependency-updates", 0], ["orchestration", 1], ["review", 1]]);
    }));
});
