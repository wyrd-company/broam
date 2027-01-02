import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { suite, test } from "node:test";

import { NOTHING } from "../../tests/running.ts";
import type { StoodAll } from "../budgets/settling.ts";
import { MONDAY, used } from "../../tests/told.ts";
import { DAY, INTERVAL, WEEK, type Interval, type Seconds } from "../pools/types.ts";
import { OtherVersionError } from "./database.ts";
import { TurnStore } from "./turn-store.ts";
import { Store, UNDOABLE, WORKSPACE_HELD, WORKSPACE_REMOVED, type Joining, type LimitReading, type Thread } from "./store.ts";

const START = MONDAY;
const CLAUDE = { provider: "claude", account: "claude-1", window: "7d" } as const;
const SHORT = { ...CLAUDE, window: "5h" } as const;
const interval = (index: number, price = 1): Interval => ({ start: START + index * INTERVAL, usage: [used("a", price)] });
const reading = (at: Seconds, percent: number, rest: Partial<LimitReading> = {}): LimitReading => ({ ...CLAUDE, length: WEEK, at, used: percent, resetsAt: START + WEEK, ...rest });
/** The intervals that are kept, by their number. */
const kept = (store: Store): number[] => store.usageOf(CLAUDE, 0).map((one) => (one.interval - START) / INTERVAL);

/** Keeps an interval with the readings that came with it. */
function record(store: Store, one: Interval, readings: readonly LimitReading[]): boolean {
  if (!store.recordInterval(one)) return false;
  store.recordReadings(readings, true, 0);
  return true;
}

/** Runs with a folder that is gone afterwards. */
function inFolder(work: (folder: string) => void): void {
  const folder = mkdtempSync(join(tmpdir(), "broam-store-"));
  try {
    work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

suite("what was measured", () => {
  test("an interval that comes twice is kept once, as it first came", () => {
    const store = new Store(null);
    assert.equal(record(store, interval(1), [reading(START + 500, 4)]), true);
    assert.equal(record(store, interval(1, 99), [reading(START + 501, 50)]), false);
    assert.deepEqual(store.usageOf(CLAUDE, 0), [{ interval: START + INTERVAL, ...used("a", 1) }]);
    assert.deepEqual(store.readingsOf(CLAUDE), [{ at: START + 500, used: 4, resetsAt: START + WEEK }]);
  });

  test("a page that could not be written is nowhere, and the same page is kept when it comes again", () => {
    inFolder((folder) => {
      const store = new Store(folder);
      const page = (fails: boolean): void =>
        store.transaction(() => {
          record(store, interval(1), [reading(START + 500, 4)]);
          record(store, interval(2), [reading(START + 800, 5)]);
          if (fails) throw new Error("the disk is full");
          store.setState("intervals-to", START + 3 * INTERVAL);
        });
      assert.throws(() => page(true), /disk is full/u);
      assert.deepEqual([kept(store), store.limits(), store.readingsOf(CLAUDE), store.oldestInterval(), store.state("intervals-to")], [[], [], [], null, null]);
      page(false);
      assert.deepEqual(kept(store), [1, 2]);
      const before = [store.usageOf(CLAUDE, 0), store.limits(), store.readingsOf(CLAUDE)];
      store.close();
      const again = new Store(folder);
      assert.deepEqual([again.usageOf(CLAUDE, 0), again.limits(), again.readingsOf(CLAUDE)], before);
      again.close();
    });
  });

  test("a pool is known since the earliest reading that stays and says how long it lasts", () => {
    const store = new Store(null);
    const known = (): Seconds | null => store.knownSince(CLAUDE).known;
    store.recordReadings([reading(START, 1)], false, 10);
    assert.equal(known(), null, "one that a later one takes the place of leaves nothing");
    store.recordReadings([reading(START + 60, 1, { length: null })], true, 20);
    store.recordReadings([reading(START + 120, 1)], true, 30);
    assert.equal(known(), 30);
    store.recordReadings([reading(START + 180, 1)], true, 40);
    store.recordReadings([reading(START + 30, 1)], true, 25);
    assert.equal(known(), 25);
    assert.deepEqual(store.knownReadings(CLAUDE, START + 60).map((one) => [one.at - START, one.known]), [[60, 20], [120, 30], [180, 40]]);
  });

  test("a pool's first reading is remembered when a later one takes its place, until the pool or its account is gone", () => {
    const store = new Store(null);
    store.recordReadings([reading(START + 60, 1)], false, START + 60);
    store.recordReadings([reading(START + 240, 1)], true, START + 299);
    assert.deepEqual(store.readingsOf(CLAUDE).map((one) => one.at - START), [240]);
    assert.equal(store.firstReadingAt(CLAUDE), START + 60);
    store.recordReadings([reading(START + 30, 1)], true, START + 600);
    assert.equal(store.firstReadingAt(CLAUDE), START + 30, "one that comes late can be earlier");
    store.deleteBefore(START + DAY);
    assert.equal(store.firstReadingAt(CLAUDE), null);
    for (const account of ["claude-1", "claude-10"]) store.recordReadings([reading(START + 60, 1, { account })], false, START + 60);
    store.endAccount({ provider: "claude", id: "claude-1", since: START });
    assert.deepEqual([store.firstReadingAt(CLAUDE), store.firstReadingAt({ ...CLAUDE, account: "claude-10" })], [null, START + 60]);
  });

  test("a file that has only readings says by them when a pool was read first", () => {
    inFolder((folder) => {
      const store = new Store(folder);
      store.recordReadings([reading(START + 60, 1)], true, START + 60);
      store.close();
      const db = new DatabaseSync(join(folder, "broam.db"));
      db.exec("DELETE FROM state WHERE name LIKE 'first-reading %'");
      db.close();
      const again = new Store(folder);
      assert.equal(again.firstReadingAt(CLAUDE), START + 60);
      again.recordReadings([reading(START + 360, 2)], true, START + 599);
      assert.equal(again.firstReadingAt(CLAUDE), START + 60);
      again.close();
    });
  });

  test("intervals are given in their order, whichever came first, and only a provider's own", () => {
    const store = new Store(null);
    for (const index of [5, 6, 0, 1, 7]) store.recordInterval(interval(index));
    store.recordInterval({ start: START + 3 * INTERVAL, usage: [used("c", 1, { provider: "codex", account: "codex-1" })] });
    assert.deepEqual(kept(store), [0, 1, 5, 6, 7]);
    assert.deepEqual(store.usageOf(CLAUDE, START + 5 * INTERVAL).length, 3);
    assert.deepEqual(store.modelsSince(START + 3 * INTERVAL).map(({ provider, requests, hasPrice }) => [provider, requests, hasPrice]), [["claude", 5, true], ["codex", 1, true]]);
    assert.deepEqual(store.modelsSince(START + 3600), []);
  });

  test("a reading since the last interval gives way to the one that comes with the next", () => {
    const store = new Store(null);
    const percents = (which?: "kept"): number[] => store.readingsOf(CLAUDE, 0, which).map((one) => one.used);
    record(store, interval(0), [reading(START + 200, 1)]);
    for (const [at, percent] of [[200, 1], [320, 2], [380, 3]] as const) store.recordReadings([reading(START + at, percent)], false, 0);
    assert.deepEqual([percents(), percents("kept")], [[1, 2, 3], [1]]);
    record(store, interval(1), [reading(START + 380, 3)]);
    assert.deepEqual(percents(), [1, 3], "Xolotl's intervals hold the last reading alone, so Broam would not have the other after a stop");
    store.recordReadings([reading(START + 320, 2)], false, 0);
    assert.deepEqual(percents(), [1, 3]);
  });

  test("a settled period is written once, with its charges for each session and where the next goes on", () => {
    const store = new Store(null);
    record(store, interval(0), [reading(START + 100, 1)]);
    const charge = { workspace: null, client: "agents/box", session: "a", model: "claude-opus-5-6", work: 1, percent: 2 };
    const period = { start: START, end: START + WEEK, resetsAt: START + WEEK, from: START, to: START + WEEK, divided: 5, before: 1, outside: null, workPerPercent: null };
    const purpose = { owner: "storefront", "work-type": "review", operator: null };
    const stood: StoodAll = { reserve: 10, reserveLeft: 8, budgets: [{ budget: "storefront", name: "Storefront", product: null, share: 90, used: 4, extra: 0.5, borrowed: 0, lent: 0, expired: 86.5 }] };
    const ended = { period: { ...period, charges: [{ ...charge, ...purpose, interval: START, extra: 0.5 }, { ...charge, ...purpose, interval: START + INTERVAL }] }, isConfirmed: true, next: { at: START + WEEK, readFrom: START + WEEK, ended: { resetsAt: START + WEEK, used: 5 } }, learned: { since: START, stretches: [10], low: [] } };
    store.settle(CLAUDE, ended, stood);
    assert.deepEqual(store.periodsOf(CLAUDE), [{ ...period, charges: [{ ...charge, ...purpose, interval: START + INTERVAL, work: 2, percent: 4, paid: 0 }] }]);
    assert.deepEqual(store.settledUntil(CLAUDE), { beginning: ended.next, learned: ended.learned });
    assert.throws(() => store.settle(CLAUDE, ended, null), /UNIQUE/u);
    const [week] = store.lastPeriods(CLAUDE, 6);
    assert.deepEqual([week!.reserve, week!.reserveLeft, store.stoodIn(week!)], [10, 8, stood.budgets]);
    assert.deepEqual(store.chargedIn(week!, "owner"), [{ name: "storefront", scheduled: false, percent: 4, extra: 0.5 }]);
    assert.equal(store.periodsOf(CLAUDE)[0]!.charges.length, 1);
  });

  test("a deletion leaves what an open period needs, and what is settled", () => {
    const store = new Store(null);
    const old = START + 6 * WEEK;
    const short = { window: "5h", length: 5 * 3600 };
    for (const index of [0, 1, 2]) record(store, interval(index), [reading(START + index * INTERVAL + 100, index), reading(START + index * INTERVAL + 100, index, short)]);
    store.recordInterval({ start: START + 3 * INTERVAL, usage: [used("c", 1, { provider: "codex", account: "codex-1" })] });
    store.recordReadings([reading(old, 9), reading(old, 9, short)], true, 0);
    const period = { start: START, end: START + INTERVAL, resetsAt: START + INTERVAL, from: START, to: START + INTERVAL, divided: 0, before: 0, outside: 0, workPerPercent: null, charges: [] };
    for (const limit of [CLAUDE, SHORT]) store.settle(limit, { period, isConfirmed: true, next: { at: START + INTERVAL, readFrom: START + INTERVAL, ended: { resetsAt: START + INTERVAL, used: 0 } }, learned: null }, null);
    store.deleteBefore(old);
    assert.deepEqual(kept(store), [1, 2], "both pools are open since the second interval");
    assert.deepEqual(store.readingsOf(CLAUDE).map((one) => one.used), [1, 2, 9]);
    assert.deepEqual(store.usageOf({ provider: "codex", account: "codex-1" }, 0), []);
    assert.equal(store.periodsOf(CLAUDE).length, 1);
    store.deleteBefore(old + 1);
    assert.deepEqual([kept(store), store.limits(), store.readingsOf(CLAUDE)], [[], [], []], "nobody has read them since");
  });
});

test("one process has the folder, only its own account can read it, and only one connection writes what was measured", () => {
  inFolder((folder) => {
    const [turns, store] = [new TurnStore(folder), new Store(folder)];
    for (const name of ["broam.db", "turns.db"]) assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600);
    const other = spawnSync(process.execPath, ["--input-type=module", "-e", `import { TurnStore } from ${JSON.stringify(new URL("turn-store.ts", import.meta.url).href)}; new TurnStore(${JSON.stringify(folder)});`], { encoding: "utf8" });
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /database is locked/u);

    // Whoever reads sees what is written, and waits for no change that is under way.
    const reader = new Store(folder, "read");
    store.setState("started-at", 1);
    store.transaction(() => {
      store.setState("started-at", 2);
      assert.equal(reader.state("started-at"), 1);
    });
    assert.equal(reader.state("started-at"), 2);
    assert.throws(() => reader.setState("started-at", 3), /readonly/u);
    for (const one of [reader, store, turns]) one.close();
  });
});

test("a store of another version is refused, and left as it was", () => {
  for (const version of [0, 7]) {
    inFolder((folder) => {
      const file = join(folder, "broam.db");
      const other = new DatabaseSync(file);
      other.exec(`CREATE TABLE usage (start INTEGER); INSERT INTO usage VALUES (${START}); PRAGMA user_version = ${version};`);
      other.close();
      const before = readFileSync(file);
      assert.throws(() => new Store(folder), (error: unknown) => error instanceof OtherVersionError && error.message.startsWith(file));
      assert.deepEqual(readFileSync(file), before);
    });
  }
  inFolder((folder) => {
    new Store(folder).close();
    new Store(folder).close();
  });
});

suite("workspaces", () => {
  const joining = (token: string, changed: Partial<Joining> = {}): Joining => ({ workspace: "env-1", name: "build-box", address: "http://build-box:3773", clients: ["agents/box"], token, session: `session of ${token}`, ...changed });
  const sessionOf = (store: Store): string | undefined => store.sessionOf("env-1")?.session;

  test("everything that comes with a new token takes effect when that is first used, however many answers were lost between them", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.join(joining("two", { name: "box", address: "http://192.0.2.10:3773", clients: ["agents/new"] }), START + 10);
    store.join(joining("three", { address: "http://192.0.2.11:3773", clients: ["agents/newest"] }), START + 20);
    assert.deepEqual(store.workspaceOf("one", START + 30), { id: "env-1", isNew: false }, "nobody had used it, and it is what the hook has");
    const first = { id: "env-1", name: "build-box", address: "http://build-box:3773", held: true, joinedAt: START, clients: ["agents/box"] };
    assert.deepEqual([sessionOf(store), store.workspaces()], ["session of one", [first]]);

    assert.deepEqual(store.workspaceOf("two", START + 40), { id: "env-1", isNew: true });
    assert.deepEqual([sessionOf(store), store.workspaces()], ["session of two", [{ ...first, name: "box", address: "http://192.0.2.10:3773", clients: ["agents/new"] }]]);
    assert.equal(store.workspaceOf("one", START + 50), null);
    assert.deepEqual(store.workspaceOf("two", START + 50), { id: "env-1", isNew: false });
    assert.deepEqual(store.workspaceOf("three", START + 60), { id: "env-1", isNew: true });
    assert.deepEqual(store.workspaces()[0]!.clients, ["agents/newest"]);
  });

  test("a key is one server's, also one that a server has asked for and not used yet", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.join(joining("two", { clients: ["agents/new"] }), START + 10);
    for (const client of ["agents/box", "agents/new"]) assert.deepEqual(store.ownerOf(["agents/free", client], "env-2"), { client, name: "build-box" });
    assert.equal(store.ownerOf(["agents/box", "agents/new"], "env-1"), null);
    assert.equal(store.ownerOf(["agents/free"], "env-2"), null);
    store.workspaceOf("two", START + 20);
    assert.equal(store.ownerOf(["agents/box"], "env-2"), null, "it gave that one up");
  });

  test("what was used with a key stays the workspace's that had it then, whenever Broam learns of it", () => {
    const CLIENTS = ["agents/box", "agents/new"];
    const found = [1, 4, 20].map((every) => {
      const store = new Store(null);
      const changes: Record<number, () => void> = {
        2: () => store.join(joining("one"), START + 2.5 * INTERVAL),
        5: () => {
          store.join(joining("two", { clients: ["agents/new"] }), START + 5.25 * INTERVAL);
          store.workspaceOf("two", START + 5.5 * INTERVAL);
        },
        8: () => store.join(joining("three", { workspace: "env-2", name: "other" }), START + 8.5 * INTERVAL),
      };
      const waiting: number[] = [];
      for (let index = 0; index < 20; index++) {
        changes[index]?.();
        waiting.push(index);
        // Xolotl gives the intervals that are over, and after a stop those of the whole time.
        if (index % every === every - 1) for (const one of waiting.splice(0)) store.recordInterval({ start: START + one * INTERVAL, usage: CLIENTS.map((client) => used("a", 1, { client })) });
      }
      return CLIENTS.map((client) => store.usageOf(CLAUDE, 0).filter((one) => one.client === client).map(({ workspace }) => workspace?.at(-1)).join(""));
    });
    // The first six intervals began before the first workspace gave the key up, and nobody had it until the second one came.
    for (const one of found) assert.deepEqual(one, ["1".repeat(6) + "2".repeat(14), "1".repeat(20)]);
  });

  test("what a workspace uses of Antigravity is the account's that its server names by then, and until one is named nobody knows better", () => {
    const store = new Store(null);
    const google = { provider: "antigravity", account: "google-1" } as const;
    const use = (index: number, clients: readonly string[]): void => void store.recordInterval({ start: START + index * INTERVAL, usage: clients.map((client) => ({ ...used(client, 1, { client, provider: "antigravity" }), account: null })) });
    const told = (): unknown[] => store.usageOf(google, 0).map(({ interval: at, client, account, named }) => [(at - START) / INTERVAL, client, account, named === undefined ? null : (named - START) / INTERVAL]);
    store.beginAccount("antigravity", "google-1", START);
    store.join(joining("one"), START);
    store.join(joining("two", { workspace: "env-2", clients: ["agents/den"] }), START);
    store.setAccountsOf("env-1", "antigravity", ["google-1"], START);
    use(0, ["agents/den", "agents/box", "agents/new"]);
    use(1, ["agents/box", "agents/den"]);
    assert.deepEqual(told(), [[0, "agents/den", "", null], [0, "agents/box", "google-1", null], [0, "agents/new", "", null], [1, "agents/box", "google-1", null], [1, "agents/den", "", null]]);
    // The order stays the same, so that what is added up does.
    store.setAccountsOf("env-2", "antigravity", ["google-2"], START + 2 * INTERVAL);
    use(2, ["agents/den"]);
    assert.deepEqual(told(), [[0, "agents/den", "google-2", 2], [0, "agents/box", "google-1", null], [0, "agents/new", "", null], [1, "agents/box", "google-1", null], [1, "agents/den", "google-2", 2]]);
    // A key that comes later brings its workspace's account.
    store.join(joining("three", { workspace: "env-2", clients: ["agents/den", "agents/new"] }), START + 3 * INTERVAL);
    store.workspaceOf("three", START + 3 * INTERVAL);
    assert.deepEqual(told()[2], [0, "agents/new", "google-2", 3]);
    // What was used while it named one stays that one's, also when Broam reads it only after another is named.
    store.setAccountsOf("env-1", "antigravity", ["google-2"], START + 5 * INTERVAL);
    store.setAccountsOf("env-2", "antigravity", ["google-1"], START + 5 * INTERVAL);
    for (const index of [4, 5]) use(index, ["agents/box", "agents/den"]);
    assert.deepEqual(told().slice(5), [[4, "agents/box", "google-1", null], [5, "agents/den", "google-1", null]]);
    assert.deepEqual(store.accountsNamed("antigravity"), ["google-1", "google-2"]);
  });

  test("what is settled keeps apart what was for something else, and no workspace that joins later gets any of it", () => {
    const store = new Store(null);
    store.recordReadings([reading(START, 1)], true, 0);
    const charge = { interval: START, workspace: null, client: "agents/box", session: "a", model: null, work: 1, percent: 1 };
    const charges = [charge, { ...charge, interval: START + INTERVAL }, { ...charge, interval: START + 2 * INTERVAL }];
    const period = { start: START, end: START + WEEK, resetsAt: START + WEEK, from: START, to: START + WEEK, divided: 3, before: 0, outside: 0, workPerPercent: null, charges };
    store.settle(CLAUDE, { period: { ...period, charges: charges.map((one) => ({ ...one, ...NOTHING, owner: one.interval < START + 2 * INTERVAL ? "storefront" : "billing" })) }, isConfirmed: true, next: null, learned: null }, null);
    const settled = store.periodsOf(CLAUDE);
    assert.deepEqual(settled[0]!.charges.map(({ owner, percent, workspace }) => [owner, percent, workspace]), [["storefront", 2, null], ["billing", 1, null]]);
    store.join(joining("one"), START + WEEK);
    assert.deepEqual(store.periodsOf(CLAUDE), settled);
  });

  test("the last week that is settled is known also when its account is gone, and a short period is none", () => {
    const store = new Store(null);
    assert.equal(store.lastWeekEnd(), null);
    const period = { start: START, end: START + DAY, resetsAt: START + WEEK, from: START, to: START + DAY, divided: 1, before: 0, outside: 0, workPerPercent: null, charges: [] };
    store.settle(CLAUDE, { period, isConfirmed: true, next: null, learned: null }, null);
    store.settle(SHORT, { period: { ...period, start: START + 2 * DAY, end: START + 2 * DAY + 5 * 3600, resetsAt: START + 2 * DAY + 5 * 3600 }, isConfirmed: true, next: null, learned: null }, null);
    store.endAccount({ provider: "claude", id: CLAUDE.account, since: START });
    assert.equal(store.lastWeekEnd(), START + DAY);
  });

  test("a renewed session is kept only in the place of the one it was made from", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    const { number } = store.sessionOf("env-1")!;
    assert.equal(store.renewSession(number, "session of one", "renewed"), true);
    assert.equal(store.renewSession(number, "session of one", "late"), false);
    store.join(joining("two"), START);
    store.workspaceOf("two", START);
    assert.equal(store.renewSession(number, "renewed", "again"), false);
    assert.equal(store.session(number), null, "its key is gone with it");
    assert.equal(sessionOf(store), "session of two");
  });

  test("a thread's conversations are read once for each run, and one that it shares with its child is its own", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    const thread = (id: string, latestRun: string | null, latestRunAt: Seconds | null, parent: string | null = null): Thread => ({ workspace: "env-1", id, project: "shop", title: id, parent, group: null, latestRun, latestRunAt });
    store.saveThreads([thread("old", "run-1", START - 40 * DAY), thread("new", "run-2", START), thread("idle", null, null)]);
    assert.deepEqual(store.threadsToRead("env-1", START - 7 * DAY), [{ id: "new", run: "run-2" }]);
    store.saveSessions("env-1", "new", "run-2", ["one", "two"], START);
    assert.deepEqual(store.threadsToRead("env-1", START - 7 * DAY), []);
    store.saveThreads([thread("new", "run-3", START + 60)]);
    assert.equal(store.threadsToRead("env-1", START - 7 * DAY).length, 1);
    store.saveThreads([thread("child", "run-4", START + 60, "new")]);
    store.saveSessions("env-1", "child", "run-4", ["two", "three", "four"], START);
    store.saveSessions("env-1", "new", "run-5", ["four"], START);
    assert.deepEqual(Object.fromEntries(store.threadSessions().map(({ session, thread: owner }) => [session, owner])), { one: "new", two: "new", three: "child", four: "new" });
  });

  test("a conversation keeps since when each thread was known to have it, and the last one has it", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    const thread = (id: string, parent: string | null = null): Thread => ({ workspace: "env-1", id, project: "shop", title: id, parent, group: null, latestRun: "run", latestRunAt: START });
    store.saveThreads([thread("new"), thread("child", "new"), thread("other")]);
    store.saveSessions("env-1", "child", "run", ["shared"], START);
    store.saveSession("env-1", "shared", "other", START + 1);
    store.saveSessions("env-1", "new", "run", ["shared"], START + 2);
    // Nothing of what is said again, by either of them, is newer.
    for (const id of ["new", "child", "other"]) store.saveSessions("env-1", id, "run", ["shared"], START + 3);
    assert.deepEqual(store.threadSessions().map(({ thread: owner, since }) => [owner, since - START]), [["child", 0], ["new", 2]]);
    assert.equal(store.threadOf("env-1", "shared"), "new");
    // What it used is that thread's too, by whichever key.
    for (const [index, client] of [[1, "agents/box"], [3, "agents/laptop"], [4, null]] as const) store.recordInterval({ start: START + index * INTERVAL, usage: [used("shared", 1, { client }), used("a", 1)] });
    store.recordInterval({ start: START + 5 * INTERVAL, usage: [used("shared", 0)] });
    assert.deepEqual([store.usedIn("env-1", "new").map((start) => (start - START) / INTERVAL), store.usedIn("env-1", "child")], [[4, 3, 1], []]);
  });

  test("a conversation that no thread is known to have is found among those that were measured with the workspace's keys", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.recordInterval({ start: START, usage: [used("a", 1, { client: "agents/laptop" })] });
    assert.equal(store.hasUnknownSession("env-1", START), false, "the key is another's");
    store.recordInterval({ start: START + INTERVAL, usage: [used("a", 1)] });
    assert.deepEqual([store.hasUnknownSession("env-1", START), store.hasUnknownSession("env-1", START + DAY)], [true, false]);
    store.saveThreads([{ workspace: "env-1", id: "t", project: "shop", title: "t", parent: null, group: null, latestRun: "r", latestRunAt: START }]);
    store.saveSessions("env-1", "t", "r", ["a"], START);
    assert.equal(store.hasUnknownSession("env-1", START), false);
  });

  test("overrides are kept with who, which thread, how much and when, and settle what they paid on their pool", () => {
    const store = new Store(null);
    const by = { issuer: "https://id.example.com", subject: "sub-1", name: "Ana Lee" };
    const first = store.addOverride({
      changeId: "press-1", workspace: "env-1", thread: "t1", provider: "claude", model: "claude-opus-5-6", amount: 3, at: START + INTERVAL, by,
      pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: START, until: START + WEEK }],
    });
    const second = store.addOverride({
      changeId: "press-2", workspace: "env-1", thread: "t1", provider: "claude", model: "claude-opus-5-6", amount: "no-limit", at: START + WEEK + INTERVAL, by,
      pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: START + WEEK, until: START + 2 * WEEK }],
    });
    assert.equal(first.id, "override-1");
    assert.equal(second.id, "override-2");
    assert.equal(second.amount, "no-limit");
    assert.equal(store.overrides().length, 2);
    store.keepCounted(CLAUDE, { interval: START + INTERVAL, start: START, from: START, used: 10, loans: 0, lent: new Map() }, [
      { interval: START + INTERVAL, client: "agents/box", session: "s1", model: "claude-opus-5-6", budget: "shop", kind: "override", allowance: first.id, percent: 2.5 },
    ]);
    store.keepCounted(CLAUDE, { interval: START + WEEK + INTERVAL, start: START + WEEK, from: START + WEEK, used: 5, loans: 0, lent: new Map() }, [
      { interval: START + WEEK + INTERVAL, client: "agents/box", session: "s1", model: "claude-opus-5-6", budget: "shop", kind: "override", allowance: second.id, percent: 1.5 },
    ]);
    const period = { start: START, end: START + WEEK, resetsAt: START + WEEK, from: START, to: START + WEEK, divided: 10, before: 0, outside: 0, workPerPercent: 1, charges: [] };
    store.settle(CLAUDE, { period, isConfirmed: true, next: null, learned: null }, null);
    assert.equal(store.override(first.id)!.pools[0]!.settledUsed, 2.5);
    assert.equal(store.override(second.id)!.pools[0]!.settledUsed, null, "the next period's override is still open");
    assert.equal(store.withdrawOverride(second.id, START + WEEK + 2 * INTERVAL), true);
    assert.equal(store.withdrawOverride(second.id, START + WEEK + 3 * INTERVAL), false);
    assert.equal(store.override(second.id)!.withdrawnAt, START + WEEK + 2 * INTERVAL);
  });

  test("threads keep the model they are set to in T3 Code", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.saveThreads([{ workspace: "env-1", id: "t1", project: "shop", title: "One", parent: null, group: null, latestRun: null, latestRunAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" } }]);
    assert.deepEqual(store.thread("env-1", "t1")?.model, { instance: "claudeAgent", model: "claude-opus-5-6" });
    store.saveThreads([{ workspace: "env-1", id: "t1", project: "shop", title: "One", parent: null, group: null, latestRun: null, latestRunAt: null }]);
    assert.deepEqual(store.thread("env-1", "t1")?.model, { instance: "claudeAgent", model: "claude-opus-5-6" });
  });

  test("removing a workspace keeps its session only while undoable, frees its keys, and undoes cleanly unless taken or rejoined", () => {
    inFolder((folder) => {
      const store = new Store(folder);
      const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
      const rows = (): number => {
        const db = new DatabaseSync(join(folder, "broam.db"), { readOnly: true });
        const count = db.prepare("SELECT count(*) AS count FROM joining WHERE workspace = 'env-1'").get()!["count"] as number;
        db.close();
        return count;
      };
      store.join(joining("one"), START);
      const holdReplaced = store.changeSettings(new Map([[WORKSPACE_HELD("env-1"), false]]), "h1");
      store.addChange({ id: "h1", action: "workspace.hold", at: START, by, setsLimit: false, answer: {}, replaced: holdReplaced });
      assert.equal(store.workspaces()[0]!.held, false);
      store.recordInterval({ start: START, usage: [used("a", 1)] });

      const removedAt = START + INTERVAL;
      const removeReplaced = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at: removedAt, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "r1");
      store.addChange({ id: "r1", action: "workspace.remove", at: removedAt, by, setsLimit: false, answer: {}, replaced: removeReplaced });
      assert.deepEqual([store.workspaces(), store.isKnown("one"), store.sessionOf("env-1"), store.ownerOf(["agents/box"], "env-2")], [[], null, null, null]);
      assert.equal(rows(), 1, "the T3 Code session stays while the removal can be undone");
      // Usage during removal is unjoined.
      store.recordInterval({ start: removedAt, usage: [used("b", 1)] });
      assert.deepEqual(store.usageOf(CLAUDE, 0).map(({ workspace }) => workspace), ["env-1", null]);
      assert.equal(store.putBack(store.change("h1")!, "u-h1"), "changed", "cannot undo hold while removed");

      // Undo puts everything back, including held=false and usage from during the gap.
      assert.equal(store.putBack(store.change("r1")!, "u-r1"), "ok");
      assert.deepEqual([store.workspaces().map(({ id, held, clients }) => [id, held, clients]), store.isKnown("one")?.id, sessionOf(store)], [[["env-1", false, ["agents/box"]]], "env-1", "session of one"]);
      assert.deepEqual(store.usageOf(CLAUDE, 0).map(({ workspace }) => workspace), ["env-1", "env-1"]);

      // Remove again, and another server takes its key -> undo is refused as taken.
      const remove2At = START + 2 * INTERVAL;
      const remove2Replaced = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at: remove2At, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "r2");
      store.addChange({ id: "r2", action: "workspace.remove", at: remove2At, by, setsLimit: false, answer: {}, replaced: remove2Replaced });
      store.join(joining("other", { workspace: "env-2", name: "other" }), remove2At + 10);
      assert.equal(store.putBack(store.change("r2")!, "u-r2"), "taken");

      // Once the undo window expires, the removed workspace's T3 Code session is deleted from the store.
      store.forgetReplaced(remove2At + UNDOABLE + 1);
      assert.equal(rows(), 0, "the T3 Code session is deleted once undo has expired");

      // Re-joining after removal starts fresh as held=true and replaces the old state.
      store.join(joining("fresh", { clients: ["agents/other"] }), remove2At + 100);
      assert.deepEqual(store.workspaces().find(({ id }) => id === "env-1")?.held, true);
      assert.equal(store.isKnown("fresh")?.id, "env-1");
      store.close();
    });
  });

  test("same-second removal, key takeover, and second removal are ordered by sequence number", () => {
    const store = new Store(null);
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    const at = START + INTERVAL;
    store.join(joining("t1"), START);
    const r1 = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "r1");
    store.addChange({ id: "r1", action: "workspace.remove", at, by, setsLimit: false, answer: {}, replaced: r1 });
    // Another workspace takes the key and is itself removed in the exact same second.
    store.join(joining("t2", { workspace: "env-2", name: "other" }), at);
    const r2 = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-2"), { at, clients: ["agents/box"] }], [WORKSPACE_HELD("env-2"), null]]), "r2");
    store.addChange({ id: "r2", action: "workspace.remove", at, by, setsLimit: false, answer: {}, replaced: r2 });
    const [rem1, rem2] = store.removals();
    assert.ok(rem1!.number < rem2!.number);
    assert.equal(store.workspacesBefore(rem1!.number)({ client: "agents/box", workspace: "env-1", interval: START }), "env-1");
    assert.equal(store.workspacesBefore(rem2!.number)({ client: "agents/box", workspace: "env-2", interval: at }), "env-2");
    // Undoing env-1's removal is refused because env-2 took and released the key after rem1 in the same second.
    assert.equal(store.putBack(store.change("r1")!, "u-r1", at), "taken");
    // Undoing env-2's removal succeeds because nothing took the key after rem2.
    assert.equal(store.putBack(store.change("r2")!, "u-r2", at), "ok");
    store.close();
  });

  test("threads keep the last model they had on each provider, and moves are ordered by number", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.saveThreads([{ workspace: "env-1", id: "t1", project: "shop", title: "One", parent: null, group: null, latestRun: null, latestRunAt: null, model: { instance: "claudeAgent", model: "claude-fable-5-1" } }]);
    store.saveThreads([{ workspace: "env-1", id: "t1", project: "shop", title: "One", parent: null, group: null, latestRun: null, latestRunAt: null, model: { instance: "codex-alt", model: "gpt-6.3-astra" } }], { "codex-alt": "codex" });
    assert.deepEqual(store.threadModels("env-1", "t1"), new Map([
      ["claude", { instance: "claudeAgent", model: "claude-fable-5-1" }],
      ["codex", { instance: "codex-alt", model: "gpt-6.3-astra" }],
    ]));

    const by = { issuer: "https://id.example.com", subject: "sub-1", name: "Ana Lee" };
    const first = store.addMove({
      workspace: "env-1", thread: "t1", kind: "auto", changeId: null, heldRun: "run-1",
      from: { provider: "claude", account: "claude-1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 100, text: "Storefront closed on Claude", by: null,
    })!;
    assert.equal(store.latestAutoMove("env-1", "t1"), null, "unconfirmed auto move is not shown until its run is observed");
    assert.equal(store.addMove({
      workspace: "env-1", thread: "t1", kind: "auto", changeId: null, heldRun: "run-1",
      from: { provider: "claude", account: "claude-1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 101, text: "Storefront closed on Claude", by: null,
    })?.number, first.number);
    assert.equal(store.markMoveRan(first.number, START + 105), true);
    assert.equal(store.latestAutoMove("env-1", "t1")?.number, first.number);

    const second = store.addMove({
      workspace: "env-1", thread: "t1", kind: "auto", changeId: null, heldRun: "run-2",
      from: { provider: "codex", account: "codex-1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", instance: "antigravity", model: "gemini-3.8-flash" },
      at: START + 100, text: "Storefront closed on Codex", by: null,
    })!;
    assert.equal(store.markMoveRan(second.number, START + 106), true);

    // One active move per held run: a second press for run-3 is refused until the first is ended.
    const third = store.addMove({
      workspace: "env-1", thread: "t1", kind: "person", changeId: "press-1", heldRun: "run-3",
      from: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", periodStart: START, until: START + WEEK },
      to: { provider: "claude", account: "claude-1", window: "7d", instance: "claudeAgent", model: "claude-opus-5-6" },
      at: START + 100, text: "Moved to Claude", by,
    });
    assert.ok(third !== null);
    assert.equal(store.addMove({
      workspace: "env-1", thread: "t1", kind: "person", changeId: "press-2", heldRun: "run-3",
      from: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 100, text: "Moved to Codex", by,
    }), null);
    assert.equal(store.endMovesOf("env-1", "t1", START + 110), 1, "ends only unrun active move; ran moves stay intact");
    assert.equal(store.activeMove("env-1", "t1", "run-3"), null);
    const replacement = store.addMove({
      workspace: "env-1", thread: "t1", kind: "person", changeId: "press-2", heldRun: "run-3",
      from: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 112, text: "Moved to Codex", by,
    });
    assert.ok(replacement !== null && replacement.number > third.number);
    // Moves share the monotonic state('order') counter with overrides and removals.
    const ov = store.addOverride({
      changeId: "ov-1", workspace: "env-1", thread: "t1", provider: "claude", model: "claude-opus-5-6", amount: 2, at: START + 112, by,
      pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: START, until: START + WEEK }],
    });
    assert.ok(ov.number > replacement.number, "override and move share the monotonic state('order') counter");
    // Removing a workspace ends unrun moves in the same transaction; undoing the removal does not bring them back.
    const remReplaced = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at: START + 120, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "rem-1");
    store.addChange({ id: "rem-1", action: "workspace.remove", at: START + 120, by, setsLimit: false, answer: {}, replaced: remReplaced });
    assert.equal(store.activeMove("env-1", "t1", "run-3"), null);
    assert.equal(store.addMove({
      workspace: "env-1", thread: "t1", kind: "person", changeId: "press-while-removed", heldRun: "run-3",
      from: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 120, text: "Moved to Codex", by,
    }), null, "cannot record a move while the workspace is removed");
    assert.equal(store.putBack(store.change("rem-1")!, "undo-rem-1", START + 125), "ok");
    assert.equal(store.activeMove("env-1", "t1", "run-3"), null, "undoing workspace removal does not bring back ended moves");
    assert.equal(store.latestAutoMove("env-1", "t1")?.number, second.number, "ran auto moves remain in history");
    // Re-joining after removal clears remembered per-provider models and active moves.
    const rem2Replaced = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at: START + 130, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "rem-2");
    store.addChange({ id: "rem-2", action: "workspace.remove", at: START + 130, by, setsLimit: false, answer: {}, replaced: rem2Replaced });
    store.join(joining("rejoined"), START + 130);
    assert.deepEqual(store.threadModels("env-1", "t1"), new Map(), "rejoining clears pre-removal remembered thread models");
    assert.equal(store.activeMove("env-1", "t1", "run-1"), null, "rejoining clears active-move slot for reused held runs");
    assert.equal(store.movesOf("env-1", "t1").length, 4);

    // Old move rows go with deleteBefore when decisions of that age go, while newer ones stay.
    store.deleteBefore(START + 110);
    assert.deepEqual(store.movesOf("env-1", "t1").map(({ heldRun }) => heldRun), ["run-3"]);

    // addMove with endedMove supersedes an unrun move <= endedMove, and bounded endMovesOf never ends a newer press.
    const oldMove = store.addMove({
      workspace: "env-1", thread: "t2", kind: "person", changeId: "p-old", heldRun: "run-9",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 140, text: "Moved to Codex", by,
    });
    assert.ok(oldMove !== null);
    const newerMove = store.addMove({
      workspace: "env-1", thread: "t2", kind: "person", changeId: "p-new", heldRun: "run-9",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "antigravity", account: "agy-1", window: "gemini-weekly", instance: "antigravity", model: "gemini-3.8-flash" },
      at: START + 145, text: "Moved to Antigravity", by,
    }, oldMove.number);
    assert.ok(newerMove !== null && newerMove.number > oldMove.number);
    assert.equal(store.activeMove("env-1", "t2", "run-9")?.number, newerMove.number);
    assert.equal(store.endMovesOf("env-1", "t2", START + 146, oldMove.number), 0, "late bounded endMovesOf leaves newer press untouched");
    assert.equal(store.activeMove("env-1", "t2", "run-9")?.number, newerMove.number);
    assert.equal(store.addMove({
      workspace: "env-1", thread: "t2", kind: "person", changeId: "p-dup", heldRun: "run-9",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: START, until: START + WEEK },
      to: { provider: "codex", account: "codex-1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: START + 147, text: "Moved to Codex", by,
    }, oldMove.number), null, "still refuses concurrent press when active move is newer than endedMove");
    store.close();
  });

  test("caller keys are opaque, stable across restarts for one person, distinct across people and stores", () => {
    const folder = mkdtempSync(join(tmpdir(), "broam-caller-"));
    const ana = { issuer: "https://id.example.com", subject: "ana@example.com" };
    const ben = { issuer: "https://id.example.com", subject: "ben@example.com" };
    try {
      const first = new Store(folder);
      const anaKey1 = first.callerKey(ana);
      const benKey1 = first.callerKey(ben);
      assert.notEqual(anaKey1, benKey1);
      assert.match(anaKey1, /^[A-Za-z0-9_-]{43}$/u);
      assert.match(benKey1, /^[A-Za-z0-9_-]{43}$/u);
      assert.notEqual(anaKey1, ana.issuer);
      assert.notEqual(anaKey1, ana.subject);
      const plainInput = Buffer.concat(
        [ana.issuer, ana.subject].flatMap((part) => {
          const bytes = Buffer.from(part, "utf8");
          const length = Buffer.alloc(8);
          length.writeBigUInt64BE(BigInt(bytes.length));
          return [length, bytes];
        }),
      );
      for (const input of [ana.issuer, ana.subject, `${ana.issuer}:${ana.subject}`, `${ana.issuer}\n${ana.subject}`, plainInput]) {
        assert.notEqual(anaKey1, createHash("sha256").update(input).digest("base64url"));
        assert.notEqual(anaKey1, createHash("sha256").update(input).digest("hex"));
      }
      assert.notEqual(first.callerKey({ issuer: "a", subject: "bc" }), first.callerKey({ issuer: "ab", subject: "c" }));
      first.close();

      const reopened = new Store(folder);
      assert.equal(reopened.callerKey(ana), anaKey1);
      assert.equal(reopened.callerKey(ben), benKey1);
      reopened.close();

      const other = new Store(null);
      assert.notEqual(other.callerKey(ana), anaKey1);
      other.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("division revision rises on first join, rejoin after removal, and activating a pending join, not before a pending token is used", () => {
    const store = new Store(null);
    assert.equal(store.divisionRevision(), 0);
    store.join({ workspace: "w1", name: "box", address: "http://box", clients: ["agents/k1"], token: "tok-1", session: "s1" }, START);
    assert.equal(store.divisionRevision(), 1, "first join raises revision");
    // Pending join for an already-joined workspace leaves revision unchanged until its token takes effect.
    store.join({ workspace: "w1", name: "box", address: "http://box", clients: ["agents/k2"], token: "tok-2", session: "s2" }, START + 10);
    assert.equal(store.divisionRevision(), 1, "pending join does not raise revision before token use");
    assert.deepEqual(store.workspaceOf("tok-1", START + 15), { id: "w1", isNew: false });
    assert.equal(store.divisionRevision(), 1, "using existing token does not raise revision");
    assert.deepEqual(store.workspaceOf("tok-2", START + 20), { id: "w1", isNew: true });
    assert.equal(store.divisionRevision(), 2, "activating pending join raises revision");
    // Removing and rejoining raises revision at rejoin.
    store.changeSettings(new Map([[WORKSPACE_REMOVED("w1"), { at: START + 30, clients: ["agents/k2"] }]]), "rem-1");
    store.join({ workspace: "w1", name: "box", address: "http://box", clients: ["agents/k2"], token: "tok-3", session: "s3" }, START + 40);
    assert.equal(store.divisionRevision(), 3, "rejoin after removal raises revision");
    store.close();
  });

  test("need questions enforce one pending press per thread, share the order counter, respect workspace removal, and record run spans", () => {
    const store = new Store(null);
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    store.join(joining("one"), START);

    const first = store.addNeed({
      changeId: "n1", workspace: "env-1", thread: "t1", heldRun: "run-1", messageId: "broam:need:n1:run-1:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 10, by,
    });
    assert.ok(first !== null);
    assert.equal(store.latestNeed("env-1", "t1")?.number, first.number);
    // A second press is refused while the first is still newer than goneUpTo.
    assert.equal(store.addNeed({
      changeId: "n2", workspace: "env-1", thread: "t1", heldRun: "run-1", messageId: "broam:need:n2:run-1:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 11, by,
    }), null);

    // Recording run and answer updates history on the same row.
    assert.equal(store.markNeedRun(first.number, "ask-run-1", START + 12), true);
    assert.equal(store.markNeedRun(first.number, "ask-run-2", START + 13), false);
    assert.equal(store.recordNeedAnswer(first.number, "ask-run-1", START + 12, START + 15, { kind: "requests", low: 2, high: 4, what: "finish" }), true);
    assert.deepEqual(store.latestNeed("env-1", "t1")?.answer, { kind: "requests", low: 2, high: 4, what: "finish" });

    // Once TurnStore has retired `first.number`, passing `goneUpTo = first.number` lets a new press take over.
    const second = store.addNeed({
      changeId: "n3", workspace: "env-1", thread: "t1", heldRun: "run-1", messageId: "broam:need:n3:run-1:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 20, by,
    }, first.number);
    assert.ok(second !== null && second.number > first.number);
    assert.equal(store.latestNeed("env-1", "t1")?.number, second.number);

    // Draft mode (`heldRun: null`) also enforces one pending press per thread.
    const draft = store.addNeed({
      changeId: "d1", workspace: "env-1", thread: "t2", heldRun: null, messageId: "draft-msg-1",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 25, by,
    });
    assert.ok(draft !== null && draft.number > second.number);
    assert.equal(store.addNeed({
      changeId: "d2", workspace: "env-1", thread: "t2", heldRun: null, messageId: "draft-msg-1",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 26, by,
    }), null);

    // Workspace removal records a higher order number so even after undo a fresh press is allowed without goneUpTo.
    const remReplaced = store.changeSettings(new Map<string, unknown>([[WORKSPACE_REMOVED("env-1"), { at: START + 30, clients: ["agents/box"] }], [WORKSPACE_HELD("env-1"), null]]), "rem-n1");
    store.addChange({ id: "rem-n1", action: "workspace.remove", at: START + 30, by, setsLimit: false, answer: {}, replaced: remReplaced });
    assert.equal(store.putBack(store.change("rem-n1")!, "undo-rem-n1", START + 32), "ok");
    const afterUndo = store.addNeed({
      changeId: "n4", workspace: "env-1", thread: "t1", heldRun: "run-1", messageId: "broam:need:n4:run-1:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: START + 33, by,
    });
    assert.ok(afterUndo !== null && afterUndo.number > second.number, "removal invalidated prior press even after undo");

    // threadRequests reads historical usage samples for a thread's sessions.
    store.saveThreads([{ workspace: "env-1", id: "t1", project: "shop", title: "T1", parent: null, group: null, latestRun: "run-1", latestRunAt: START }]);
    store.saveSessions("env-1", "t1", "run-1", ["s1"], START);
    store.recordInterval({ start: START, usage: [used("s1", 6, { requests: 3 })] });
    assert.deepEqual(store.threadRequests("env-1", "t1", CLAUDE.provider, CLAUDE.account), [{ work: 6, requests: 3 }]);

    // Old needs are pruned with deleteBefore.
    store.deleteBefore(START + 40);
    assert.deepEqual(store.needs(), []);
  });
});

test("what held resets refill stays with each, also of those that expire together, and is not taken for what an older Broam wrote since with another expiry", () => {
  const folder = mkdtempSync(join(tmpdir(), "broam-resets-"));
  try {
    const store = new Store(folder);
    const held = (refills: string[] | null, expiresAt: number | null, count = 1) => ({ expiresAt, count, refills });
    store.setHeldResets("claude", [held(["7d-fable"], 900, 2), held(["5h", "7d"], 900), held(null, 900), held(["7d-fable"], null)]);
    store.setHeldResets("codex", [held(["7d"], 900)]);
    store.setHeldResets("claude", [held(["7d-fable"], 900), held(["5h", "7d"], 900), held(null, 900)]);
    const claude = [held(null, 900), held(["5h", "7d"], 900), held(["7d-fable"], 900)].map((one) => ({ provider: "claude", ...one }));
    assert.deepEqual(store.heldResets(), [...claude, { provider: "codex", ...held(["7d"], 900) }]);
    store.close();

    const older = new DatabaseSync(join(folder, "broam.db"));
    older.exec("DELETE FROM held_reset; INSERT INTO held_reset VALUES ('claude', 901, 3)");
    older.close();
    const again = new Store(folder);
    assert.deepEqual(again.heldResets(), [{ provider: "claude", ...held(null, 901, 3) }]);
    again.setHeldResets("claude", []);
    assert.deepEqual(again.heldResets(), []);
    again.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

suite("what is kept of what is deleted", () => {
  const CHECKOUT = "bdg_checkout";
  /** A store in a folder, in which a budget has one thread, with a way to ask its file and to change it. */
  const withBudget = (work: (store: Store, sql: (text: string) => Record<string, unknown>[]) => void): void =>
    inFolder((folder) => {
      const store = new Store(folder);
      const db = new DatabaseSync(join(folder, "broam.db"));
      db.exec(`INSERT INTO budget (id, kind, status, name, description, share, lends, never_borrows, rules_json, created_at) VALUES ('${CHECKOUT}', 'epic', 'active', 'Checkout', '', 10, 1, 0, '{}', 1), ('bdg_docs', 'ongoing', 'active', 'Docs', '', 10, 1, 0, '{}', 1)`);
      store.join(joining("box", ["agents/box"]), START);
      store.saveThreads([thread("one"), thread("child", { parent: "one" }), thread("other")]);
      for (const [id, session] of [["one", "a"], ["child", "b"], ["other", "c"]] as const) store.saveSession("box", session, id, START);
      try {
        work(store, (text) => db.prepare(text).all().map((row) => ({ ...row })));
      } finally {
        db.close();
        store.close();
      }
    });
  const joining = (workspace: string, clients: readonly string[]): Joining => ({ workspace, name: workspace, address: "http://127.0.0.1:1", clients, token: workspace, session: "{}" });
  const thread = (id: string, rest: Partial<Thread> = {}): Thread => ({ workspace: "box", id, project: "shop", title: id, parent: null, group: null, latestRun: null, latestRunAt: null, ...rest });
  const lifetime = (store: Store): Record<string, number> => Object.fromEntries([...store.lifetimeSpend()].map(([id, usd]) => [id, Math.round(usd * 1000) / 1000]));

  test("what each budget used in intervals that are deleted stays in what it used in all, and is added once", () =>
    withBudget((store, sql) => {
      sql(`INSERT INTO thread_attribution VALUES ('box', 'one', '${CHECKOUT}', 1, NULL)`);
      sql("INSERT INTO thread_meta (workspace, thread, declared_budget, updated_at) VALUES ('box', 'one', 'bdg_docs', 1), ('box', 'other', 'bdg_docs', 1)");
      // The child goes with the thread that started it. Nobody knows whose `d` is. A request without a price costs what others do for their tokens, a dollar for a thousand.
      for (const index of [0, 1, 10]) store.recordInterval({ start: START + index * INTERVAL, usage: [used("a", 4), used("b", 2), used("c", 3), used("d", 1), used("a", 0, { model: "new", tokens: 500, unpricedTokens: 500 })] });
      store.deleteBefore(START + 2 * INTERVAL);
      assert.deepEqual(lifetime(store), { [CHECKOUT]: 13, bdg_docs: 6, bdg_unassigned: 2 });
      assert.deepEqual(new Set(kept(store)), new Set([10]));
      store.deleteBefore(START + 2 * INTERVAL);
      assert.deepEqual(lifetime(store), { [CHECKOUT]: 13, bdg_docs: 6, bdg_unassigned: 2 });
      // A budget that became a part of another leaves it what it used.
      sql(`UPDATE budget SET status = 'merged', merged_into = 'bdg_docs' WHERE id = '${CHECKOUT}'`);
      store.deleteBefore(START + 20 * INTERVAL);
      assert.deepEqual(lifetime(store), { [CHECKOUT]: 13, bdg_docs: 15.5, bdg_unassigned: 3 });
    }));

  test("whoever knows better says which budget a use counts in, and nothing is deleted when that fails", () =>
    withBudget((store) => {
      store.recordInterval({ start: START, usage: [used("a", 4)] });
      assert.throws(() => store.deleteBefore(START + INTERVAL, { budgetOf: () => { throw new Error("No."); } }), /No\./u);
      assert.deepEqual([kept(store), lifetime(store), store.oldestInterval()], [[0], {}, START]);
      store.deleteBefore(START + INTERVAL, { budgetOf: ({ interval: at, workspace, session, provider, model }) => (assert.deepEqual([at, workspace, session, provider, model], [START, "box", "a", "claude", "claude-opus-5-6"]), "bdg_docs") });
      assert.deepEqual([kept(store), lifetime(store)], [[], { bdg_docs: 4 }]);
    }));

  test("what an account used that is gone stays in what its budgets used in all", () =>
    withBudget((store, sql) => {
      sql(`INSERT INTO thread_attribution VALUES ('box', 'one', '${CHECKOUT}', 1, NULL)`);
      store.beginAccount("claude", "claude-1", START);
      store.recordInterval(interval(0, 7));
      store.endAccount({ provider: "claude", id: "claude-1", since: START }, START + DAY);
      assert.deepEqual([kept(store), lifetime(store)], [[], { [CHECKOUT]: 7 }]);
    }));

  test("a calendar week is worked out for the last time and frozen before its first interval is deleted", () =>
    withBudget((store, sql) => {
      // START is a Monday at 09:00, and a week begins at 00:00.
      const week = START - 9 * 3600;
      for (const at of [week, week + WEEK, week + 2 * WEEK]) {
        sql(`INSERT INTO weekly_snapshot VALUES (${at}, '${CHECKOUT}', 'Checkout', 'epic', 10, NULL, 1, 0, 0, 0, 0, 0)`);
        sql(`INSERT INTO weekly_breakdown VALUES (${at}, 'repo', 'acme/shop', 1, 0, 0, 0)`);
      }
      store.recordInterval(interval(0, 7));
      const asked: unknown[] = [];
      store.deleteBefore(START + WEEK, { snapshot: (before) => void asked.push([before, kept(store)]) });
      assert.deepEqual(asked, [[week + 2 * WEEK, [0]]], "all that it needs is still there");
      for (const table of ["weekly_snapshot", "weekly_breakdown"]) assert.deepEqual(sql(`SELECT frozen FROM ${table} ORDER BY week_start`), [{ frozen: 1 }, { frozen: 1 }, { frozen: 0 }], table);
      store.deleteBefore(week + 2 * WEEK);
      assert.deepEqual(sql("SELECT frozen FROM weekly_snapshot ORDER BY week_start"), [{ frozen: 1 }, { frozen: 1 }, { frozen: 0 }], "a week that begins then loses nothing");
    }));

  test("what allowances paid stays once a week is settled, and the next week does not count it again", () =>
    withBudget((store, sql) => {
      const counted = (at: Seconds) => ({ interval: at, start: START, from: START, used: 1, loans: 0, lent: new Map() });
      const paid = (at: Seconds) => ({ interval: at, client: "agents/box", session: "a", model: null, budget: "checkout", kind: "override", allowance: "override-1", percent: 2 }) as const;
      for (const at of [START, START + INTERVAL]) store.keepCounted(CLAUDE, counted(at), [paid(at)]);
      const end = START + INTERVAL;
      store.recordReadings([reading(START, 1)], true, START);
      store.settle(CLAUDE, { isConfirmed: true, next: null, learned: null, period: { start: START, end, resetsAt: end, from: START, to: end, divided: 1, before: 0, outside: 0, charges: [], workPerPercent: 1 } }, null);
      assert.deepEqual([store.paidBack(CLAUDE).map((one) => one.interval), store.counted(CLAUDE).map((one) => one.interval)], [[end], [end]]);
      assert.deepEqual(sql("SELECT interval FROM paid ORDER BY 1"), [{ interval: START }, { interval: end }]);
      store.uncountFrom(CLAUDE, START);
      assert.deepEqual(sql("SELECT interval FROM paid"), [{ interval: START }], "what is settled is not counted anew");
      store.deleteBefore(end);
      assert.deepEqual(sql("SELECT interval FROM paid"), []);
    }));
});
