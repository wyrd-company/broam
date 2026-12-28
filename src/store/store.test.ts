import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { DAY, INTERVAL, WEEK, type Interval, type Seconds } from "../pools/types.ts";
import { Store, type LimitReading, type Thread } from "./store.ts";

const START = Date.UTC(2027, 2, 1, 9) / 1000;
const interval = (index: number, price = 1): Interval => ({ start: START + index * INTERVAL, usage: [{ client: "agents/box", session: "a".repeat(32), provider: "claude", model: "claude-opus-5-6", requests: 2, tokens: 900, price, unpricedTokens: 0 }] });
const reading = (at: Seconds, used: number): LimitReading => ({ provider: "claude", window: "7d", length: WEEK, at, used, resetsAt: START + WEEK });
const ofClaude = { provider: "claude", window: "7d" } as const;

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
    assert.deepEqual(store.intervals(), [interval(1)]);
    assert.deepEqual(store.readingsOf(ofClaude), [{ at: START + 500, used: 4, resetsAt: START + WEEK }]);
  });

  test("intervals stand in their order, whichever came first, and are there after a restart", () => {
    inFolder((folder) => {
      const store = new Store(folder);
      for (const index of [5, 6, 0, 1, 7]) store.recordInterval(interval(index), []);
      const expected = [0, 1, 5, 6, 7].map((index) => interval(index));
      assert.deepEqual(store.intervals(), expected);
      store.close();
      const again = new Store(folder);
      assert.deepEqual(again.intervals(), expected);
      again.close();
    });
  });

  test("a reading since the last interval gives way to the one that comes with the next", () => {
    const store = new Store(null);
    const used = (): number[] => store.readingsOf(ofClaude).map((one) => one.used);
    store.recordInterval(interval(0), [reading(START + 200, 1)]);
    store.recordReadings([reading(START + 200, 1)], false);
    store.recordReadings([reading(START + 320, 2)], false);
    store.recordReadings([reading(START + 380, 3)], false);
    assert.deepEqual(used(), [1, 2, 3]);
    store.recordInterval(interval(1), [reading(START + 380, 3)]);
    assert.deepEqual(used(), [1, 3], "Xolotl's intervals hold the last reading alone, so Broam would not have the other after a stop");
    store.recordReadings([reading(START + 320, 2)], false);
    assert.deepEqual(used(), [1, 3]);
  });

  test("a period that is over keeps its charges when its intervals are deleted, and the next keeps its beginning", () => {
    const store = new Store(null);
    for (let index = 0; index < 4; index++) store.recordInterval(interval(index), [reading(START + index * INTERVAL + 100, index)]);
    const past = { ...ofClaude, start: START, end: START + 3 * INTERVAL, used: 2, before: 0, outside: null, charges: [{ client: "agents/box", workspace: null, thread: null, percent: 2, work: 3 }] };
    store.archive(past);
    store.archive({ ...past, used: 77 });
    store.deleteIntervals(past.end);
    assert.deepEqual(store.pastPeriods(), [past]);
    assert.deepEqual(store.intervals(), [interval(3)]);
    assert.deepEqual(store.readingsOf(ofClaude).map(({ used }) => used), [2, 3]);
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
  const workspace = { id: "env-1", name: "build-box", address: "http://build-box:3773", joinedAt: START, clients: ["agents/box"] };

  test("a new token takes the place of the old one when it is first used, and not before", () => {
    const store = new Store(null);
    store.join(workspace, "digest-1", "session-1");
    assert.deepEqual(store.workspaceOf("digest-1"), { id: "env-1", isNew: true });
    assert.deepEqual(store.workspaceOf("digest-1"), { id: "env-1", isNew: false });

    // The answer to the second join is lost, so its token is never used.
    store.join({ ...workspace, name: "box", address: "http://192.0.2.10:3773" }, "digest-2", "session-2");
    assert.deepEqual(store.workspaceOf("digest-1"), { id: "env-1", isNew: false });
    assert.equal(store.sessionOf("env-1"), "session-1");
    assert.equal(store.workspaces()[0]!.address, "http://build-box:3773");

    store.join({ ...workspace, address: "http://192.0.2.10:3773" }, "digest-3", "session-3");
    assert.equal(store.workspaceOf("digest-2"), null);
    assert.deepEqual(store.workspaceOf("digest-3"), { id: "env-1", isNew: true });
    assert.equal(store.sessionOf("env-1"), "session-3");
    assert.equal(store.workspaces()[0]!.address, "http://192.0.2.10:3773");
    assert.equal(store.workspaceOf("digest-1"), null);
  });

  test("a renewed session is kept only in the place of the one it was made from", () => {
    const store = new Store(null);
    store.join(workspace, "digest-1", "session-1");
    assert.equal(store.renewSession("env-1", "session-1", "session-1b"), true);
    assert.equal(store.renewSession("env-1", "session-1", "session-1c"), false);
    assert.equal(store.sessionOf("env-1"), "session-1b");
  });

  test("a thread's conversations are read once for each run, and one that it shares with its child is its own", () => {
    const store = new Store(null);
    store.join(workspace, "digest-1", "session-1");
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
});
