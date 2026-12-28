import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { MONDAY, used } from "../../tests/told.ts";
import type { EndedPeriod } from "../pools/measure.ts";
import { DAY, INTERVAL, WEEK, type Interval, type Seconds } from "../pools/types.ts";
import { whose } from "../workspaces/whose.ts";
import { Store, type Joining, type LimitReading, type Thread } from "./store.ts";

const START = MONDAY;
const CLAUDE = { provider: "claude", window: "7d" } as const;
const interval = (index: number, price = 1): Interval => ({ start: START + index * INTERVAL, usage: [used("a", price)] });
const reading = (at: Seconds, percent: number, rest: Partial<LimitReading> = {}): LimitReading => ({ ...CLAUDE, length: WEEK, at, used: percent, resetsAt: START + WEEK, ...rest });
/** The intervals that are kept, by their number. */
const kept = (store: Store): number[] => store.usageOf("claude", 0).map((one) => (one.interval - START) / INTERVAL);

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
    assert.equal(store.recordInterval(interval(1), [reading(START + 500, 4)]), true);
    assert.equal(store.recordInterval(interval(1, 99), [reading(START + 501, 50)]), false);
    assert.deepEqual(store.usageOf("claude", 0), [{ interval: START + INTERVAL, ...used("a", 1) }]);
    assert.deepEqual(store.readingsOf(CLAUDE), [{ at: START + 500, used: 4, resetsAt: START + WEEK }]);
  });

  test("a page that could not be written is nowhere, and the same page is kept when it comes again", () => {
    inFolder((folder) => {
      const store = new Store(folder);
      const page = (fails: boolean): void =>
        store.transaction(() => {
          store.recordInterval(interval(1), [reading(START + 500, 4)]);
          store.recordInterval(interval(2), [reading(START + 800, 5)]);
          if (fails) throw new Error("the disk is full");
          store.setState("intervals-to", START + 3 * INTERVAL);
        });
      assert.throws(() => page(true), /disk is full/u);
      assert.deepEqual([kept(store), store.limits(), store.readingsOf(CLAUDE), store.oldestInterval(), store.state("intervals-to")], [[], [], [], null, null]);
      page(false);
      assert.deepEqual(kept(store), [1, 2]);
      const before = [store.usageOf("claude", 0), store.limits(), store.readingsOf(CLAUDE)];
      store.close();
      const again = new Store(folder);
      assert.deepEqual([again.usageOf("claude", 0), again.limits(), again.readingsOf(CLAUDE)], before);
      again.close();
    });
  });

  test("intervals are given in their order, whichever came first, and only a provider's own", () => {
    const store = new Store(null);
    for (const index of [5, 6, 0, 1, 7]) store.recordInterval(interval(index), []);
    store.recordInterval({ start: START + 3 * INTERVAL, usage: [used("c", 1, { provider: "codex" })] }, []);
    assert.deepEqual(kept(store), [0, 1, 5, 6, 7]);
    assert.deepEqual(store.usageOf("claude", START + 5 * INTERVAL).length, 3);
    assert.deepEqual(store.modelsSince(START + 3 * INTERVAL).map(({ provider, requests, hasPrice }) => [provider, requests, hasPrice]), [["claude", 5, true], ["codex", 1, true]]);
    assert.deepEqual(store.modelsSince(START + 3600), []);
  });

  test("a reading since the last interval gives way to the one that comes with the next", () => {
    const store = new Store(null);
    const percents = (which?: "kept"): number[] => store.readingsOf(CLAUDE, 0, which).map((one) => one.used);
    store.recordInterval(interval(0), [reading(START + 200, 1)]);
    for (const [at, percent] of [[200, 1], [320, 2], [380, 3]] as const) store.recordReadings([reading(START + at, percent)], false);
    assert.deepEqual([percents(), percents("kept")], [[1, 2, 3], [1]]);
    store.recordInterval(interval(1), [reading(START + 380, 3)]);
    assert.deepEqual(percents(), [1, 3], "Xolotl's intervals hold the last reading alone, so Broam would not have the other after a stop");
    store.recordReadings([reading(START + 320, 2)], false);
    assert.deepEqual(percents(), [1, 3]);
  });

  test("a settled period is written once, with its charges for each session and where the next goes on", () => {
    const store = new Store(null);
    store.recordInterval(interval(0), [reading(START + 100, 1)]);
    const charge = { client: "agents/box", session: "a", model: "claude-opus-5-6", work: 1, percent: 2 };
    const period = { start: START, end: START + WEEK, resetsAt: START + WEEK, from: START, to: START + WEEK, divided: 5, before: 1, outside: null, workPerPercent: null };
    const ended: EndedPeriod = { period: { ...period, charges: [{ ...charge, interval: START }, { ...charge, interval: START + INTERVAL }] }, isConfirmed: true, next: { at: START + WEEK, isWaiting: false, endedReset: START + WEEK }, learned: { since: START, stretches: [10], low: [] } };
    store.settle(CLAUDE, ended);
    assert.deepEqual(store.periodsOf(CLAUDE), [{ ...period, charges: [{ ...charge, interval: START + INTERVAL, work: 2, percent: 4 }] }]);
    assert.deepEqual(store.settledUntil(CLAUDE), { beginning: ended.next, learned: ended.learned });
    assert.throws(() => store.settle(CLAUDE, ended), /UNIQUE/u);
    assert.equal(store.periodsOf(CLAUDE)[0]!.charges.length, 1);
  });

  test("a deletion leaves what an open period needs, and what is settled", () => {
    const store = new Store(null);
    const old = START + 6 * WEEK;
    const short = { window: "5h", length: 5 * 3600 };
    for (const index of [0, 1, 2]) store.recordInterval(interval(index), [reading(START + index * INTERVAL + 100, index), reading(START + index * INTERVAL + 100, index, short)]);
    store.recordInterval({ start: START + 3 * INTERVAL, usage: [used("c", 1, { provider: "codex" })] }, []);
    store.recordReadings([reading(old, 9), reading(old, 9, short)], true);
    const period = { start: START, end: START + INTERVAL, resetsAt: START + INTERVAL, from: START, to: START + INTERVAL, divided: 0, before: 0, outside: 0, workPerPercent: null, charges: [] };
    for (const limit of [CLAUDE, { provider: "claude", window: "5h" } as const]) store.settle(limit, { period, isConfirmed: true, next: { at: START + INTERVAL, isWaiting: false, endedReset: START + INTERVAL }, learned: null });
    store.deleteBefore(old);
    assert.deepEqual(kept(store), [1, 2], "both pools are open since the second interval");
    assert.deepEqual(store.readingsOf(CLAUDE).map((one) => one.used), [1, 2, 9]);
    assert.deepEqual(store.usageOf("codex", 0), []);
    assert.equal(store.periodsOf(CLAUDE).length, 1);
    store.deleteBefore(old + 1);
    assert.deepEqual([kept(store), store.limits(), store.readingsOf(CLAUDE)], [[], [], []], "nobody has read them since");
  });
});

test("one process has the file, and only its own account can read it", () => {
  inFolder((folder) => {
    const store = new Store(folder);
    assert.equal(statSync(join(folder, "broam.db")).mode & 0o777, 0o600);
    const other = spawnSync(process.execPath, ["--input-type=module", "-e", `import { Store } from ${JSON.stringify(new URL("store.ts", import.meta.url).href)}; new Store(${JSON.stringify(folder)});`], { encoding: "utf8" });
    assert.notEqual(other.status, 0);
    assert.match(other.stderr, /database is locked/u);
    store.close();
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

  test("what was used with a key stays the workspace's that had it then", () => {
    const store = new Store(null);
    const at = (seconds: Seconds, client = "agents/box"): string | null => whose(store)({ client, session: null, interval: START + seconds }).workspace;
    assert.equal(at(0), null);
    store.join(joining("one"), START + 1000);
    assert.equal(at(0), "env-1", "a first owner has what was used before it joined");
    store.join(joining("two", { clients: ["agents/new"] }), START + 1500);
    assert.deepEqual([at(1600), at(1600, "agents/new")], ["env-1", null], "nothing changes before the new token is used");
    store.workspaceOf("two", START + 2000);
    assert.deepEqual([at(500), at(1900), at(2100)], ["env-1", "env-1", null]);
    store.join(joining("three", { workspace: "env-2", name: "other" }), START + 3000);
    assert.deepEqual([at(500), at(1900), at(2100), at(3100)], ["env-1", "env-1", "env-2", "env-2"]);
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
    store.saveSessions("env-1", "new", "run-2", ["one", "two"]);
    assert.deepEqual(store.threadsToRead("env-1", START - 7 * DAY), []);
    store.saveThreads([thread("new", "run-3", START + 60)]);
    assert.equal(store.threadsToRead("env-1", START - 7 * DAY).length, 1);
    store.saveThreads([thread("child", "run-4", START + 60, "new")]);
    store.saveSessions("env-1", "child", "run-4", ["two", "three", "four"]);
    store.saveSessions("env-1", "new", "run-5", ["four"]);
    assert.deepEqual(Object.fromEntries(store.threadSessions().map(({ session, thread: owner }) => [session, owner])), { one: "new", two: "new", three: "child", four: "new" });
  });

  test("a conversation that no thread is known to have is found among those that were measured with the workspace's keys", () => {
    const store = new Store(null);
    store.join(joining("one"), START);
    store.recordInterval({ start: START, usage: [used("a", 1, { client: "agents/laptop" })] }, []);
    assert.equal(store.hasUnknownSession("env-1", START), false, "the key is another's");
    store.recordInterval({ start: START + INTERVAL, usage: [used("a", 1)] }, []);
    assert.deepEqual([store.hasUnknownSession("env-1", START), store.hasUnknownSession("env-1", START + DAY)], [true, false]);
    store.saveThreads([{ workspace: "env-1", id: "t", project: "shop", title: "t", parent: null, group: null, latestRun: "r", latestRunAt: START }]);
    store.saveSessions("env-1", "t", "r", ["a"]);
    assert.equal(store.hasUnknownSession("env-1", START), false);
  });
});
