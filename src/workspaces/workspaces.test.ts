import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import type { T3Code } from "../sources/t3code.ts";
import type { Xolotl } from "../sources/xolotl.ts";
import { Store } from "../store/store.ts";
import { CATCH_UP_MS, WorkspacePictures, Workspaces, type WorkspacePicture, type Writer } from "./workspaces.ts";

test("a session that takes long to end does not put an older address in the place of a newer one", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  const token = (name: string): string => createHash("sha256").update(name).digest("hex");
  for (const name of ["one", "two", "three"]) store.join({ workspace: "env-1", name: "build-box", address: `http://${name}:3773`, clients: ["agents/box"], token: token(name), session: name }, now());

  /** Every connection there was, by its address. Each ends when it is let, some time after it was asked to. */
  const connections: { readonly address: string; isOpen: boolean; readonly end: PromiseWithResolvers<void> }[] = [];
  const open = (): string[] => connections.filter(({ isOpen }) => isOpen).map(({ address }) => address);
  const connect = ({ address }: { readonly address: string }): T3Code => {
    const connection = { address, isOpen: true, end: Promise.withResolvers<void>() };
    connections.push(connection);
    const close = async (): Promise<void> => {
      await connection.end.promise;
      connection.isOpen = false;
    };
    return { address, follow: async () => undefined, close } as unknown as T3Code;
  };
  const silent = { good: () => undefined, bad: () => undefined, plain: () => undefined };
  const unused = { saveProjects: () => undefined, saveThreads: () => undefined, saveSessions: () => undefined, takeLimits: () => undefined, join: () => undefined, renewSession: () => false, saveScheduled: () => undefined, setSilent: () => undefined };
  const workspaces = new Workspaces(store, { ...unused, workspaceOf: (name) => store.workspaceOf(name, now()) }, {} as Xolotl, { heard: () => undefined, isLimited: () => false }, silent, now, connect);
  workspaces.start();
  assert.deepEqual(open(), ["http://one:3773"]);

  assert.equal(await workspaces.authenticate("two"), "env-1");
  assert.equal(await workspaces.authenticate("three"), "env-1");
  assert.equal(await workspaces.authenticate("two"), null);
  // The first connection ends long after both changes were asked for. The others end as soon as they are asked to.
  await new Promise(setImmediate);
  for (let turn = 0; turn < 20; turn++) {
    for (const { end } of connections) end.resolve();
    await new Promise(setImmediate);
  }
  assert.deepEqual(open(), ["http://three:3773"]);
  await workspaces.stop();
  assert.deepEqual(open(), [], "nothing that was followed on the way is left");
});

test("a server that takes long to answer does not keep Broam from looking at the others", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  for (const id of ["slow", "well"]) store.join({ workspace: id, name: id, address: `http://${id}:3773`, clients: [`agents/${id}`], token: createHash("sha256").update(id).digest("hex"), session: id }, now());
  const looked: string[] = [];
  const answers = Promise.withResolvers<void>();
  const connect = ({ id }: { readonly id: string }): T3Code => {
    const check = async (): Promise<string> => {
      looked.push(id);
      if (id === "slow") await answers.promise;
      return "there";
    };
    return { follow: async () => undefined, close: async () => undefined, check, refreshLimits: async () => undefined } as unknown as T3Code;
  };
  const silent = { good: () => undefined, bad: () => undefined, plain: () => undefined };
  const workspaces = new Workspaces(store, {} as Writer, {} as Xolotl, { heard: () => undefined, isLimited: () => false }, silent, now, connect);
  workspaces.start();
  const first = workspaces.look();
  await new Promise(setImmediate);
  await workspaces.look();
  assert.deepEqual(looked, ["slow", "well", "well"]);
  answers.resolve();
  await first;
  await workspaces.look();
  assert.deepEqual(looked, ["slow", "well", "well", "slow", "well"]);
  await workspaces.stop();
});

test("WorkspacePictures enforces a 60 s monotonic catch-up window immune to wall steps and repeated reconnects, waking on timer", async () => {
  assert.equal(CATCH_UP_MS, 60_000);
  let mono = 100_000;
  const events: [string, WorkspacePicture][] = [];
  const pictures = new WorkspacePictures({
    nowMonotonic: () => mono,
    onChange: (workspace, state) => events.push([workspace, state]),
  });

  // Start / join begins catching up for 60 s on the monotonic clock.
  pictures.beginCatchUp("ws-1");
  assert.equal(pictures.stateOf("ws-1"), "catching-up");
  assert.deepEqual(events, [], "initial catch-up does not emit a change from current");

  // Backward and forward wall-clock jumps do not affect monotonic catch-up.
  const realDateNow = Date.now;
  try {
    Date.now = () => realDateNow() - 120_000;
    mono += 20_000;
    // Repeated failed reconnect attempts never start the 60 s clock anew.
    pictures.beginCatchUp("ws-1");
    assert.equal(pictures.stateOf("ws-1"), "catching-up");

    Date.now = () => realDateNow() + 300_000;
    mono += 39_999;
    pictures.beginCatchUp("ws-1");
    assert.equal(pictures.stateOf("ws-1"), "catching-up", "still catching up 1 ms before 60 s monotonic");

    mono += 1;
    assert.equal(pictures.stateOf("ws-1"), "out-of-reach", "pure read reflects out-of-reach at exact 60 s monotonic");
    pictures.tick();
    assert.deepEqual(events, [["ws-1", "out-of-reach"]]);

    // Further failed reconnects while out-of-reach never re-enter catching-up or restart the timer.
    mono += 10_000;
    pictures.beginCatchUp("ws-1");
    assert.equal(pictures.stateOf("ws-1"), "out-of-reach");
    assert.deepEqual(events, [["ws-1", "out-of-reach"]]);

    // Returning to current counts again immediately; losing connection later starts a fresh 60 s catch-up.
    pictures.markCurrent("ws-1");
    assert.equal(pictures.stateOf("ws-1"), "current");
    assert.deepEqual(events, [["ws-1", "out-of-reach"], ["ws-1", "current"]]);

    pictures.beginCatchUp("ws-1");
    assert.equal(pictures.stateOf("ws-1"), "catching-up");
    assert.deepEqual(events, [["ws-1", "out-of-reach"], ["ws-1", "current"], ["ws-1", "catching-up"]]);

    pictures.remove("ws-1");
    assert.equal(pictures.stateOf("ws-1"), undefined);
  } finally {
    Date.now = realDateNow;
    pictures.stop();
  }

  // Real timer fires onChange without any external tick or event.
  const timedEvents: [string, WorkspacePicture][] = [];
  const timed = new WorkspacePictures({
    catchUpMs: 60,
    onChange: (workspace, state) => timedEvents.push([workspace, state]),
  });
  try {
    timed.beginCatchUp("ws-timer");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(timed.stateOf("ws-timer"), "out-of-reach");
    assert.deepEqual(timedEvents, [["ws-timer", "out-of-reach"]]);
  } finally {
    timed.stop();
  }
});

test("Workspaces picture follows only shell synced signals and ignores follow errors or config updates", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  store.join({ workspace: "env-1", name: "build-box", address: "http://box:3773", clients: ["agents/box"], token: createHash("sha256").update("tok").digest("hex"), session: "sess" }, now());
  let emitReport!: (followed: Parameters<Parameters<T3Code["follow"]>[0]>[0]) => void;
  let emitError!: (error: unknown) => void;
  const logged: string[] = [];
  const changes: [string, WorkspacePicture][] = [];
  const connect = (): T3Code =>
    ({
      drivers: {},
      follow: async (report: typeof emitReport, failed: typeof emitError) => {
        emitReport = report;
        emitError = failed;
      },
      close: async () => undefined,
    }) as unknown as T3Code;
  const log = { good: () => undefined, bad: (_where: string, text: string) => logged.push(text), plain: () => undefined };
  const unused = { saveProjects: () => undefined, saveThreads: () => undefined, saveSessions: () => undefined, takeLimits: () => undefined, join: () => undefined, workspaceOf: () => null, renewSession: () => false, saveScheduled: () => undefined, setSilent: () => undefined };
  const workspaces = new Workspaces(store, unused, {} as Xolotl, { heard: () => undefined, isLimited: () => false, pictureChanged: (id, state) => changes.push([id, state]) }, log, now, connect);
  workspaces.start();
  try {
    assert.equal(workspaces.picture("env-1"), "catching-up");
    emitReport({ providers: true });
    assert.equal(workspaces.picture("env-1"), "catching-up", "provider catalog updates never mark the shell picture current");

    emitReport({ synced: true });
    assert.equal(workspaces.picture("env-1"), "current");

    // Non-shell errors reported via follow's error callback log only and leave a healthy shell picture current.
    emitError(new Error("subscribeServerConfig failed"));
    assert.equal(workspaces.picture("env-1"), "current", "follow error callback must not move a current shell picture to catching-up");
    assert.equal(logged.length, 1);

    // Only a shell synced: false signal transitions current -> catching-up.
    emitReport({ synced: false });
    assert.equal(workspaces.picture("env-1"), "catching-up");
    assert.deepEqual(changes, [["env-1", "current"], ["env-1", "catching-up"]]);
  } finally {
    await workspaces.stop();
  }
});

test("what began a thread is kept once, also when a later look at it finds nothing any more", async () => {
  const store = new Store(null);
  const now = (): number => MONDAY;
  store.join({ workspace: "box", name: "box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now());
  const ran = (run: string): void => void store.saveThreads([{ workspace: "box", id: "nightly", project: "docs", title: "", parent: null, group: null, latestRun: run, latestRunAt: now() }]);
  const works = (session: string): void => void store.recordInterval({ start: now() - (session === "first" ? 600 : 300), usage: [{ client: "agents/box", session, provider: "claude", account: "a", model: null, requests: 1, tokens: 1, price: 1, unpricedTokens: 0 }] });
  const looks: string[] = [];
  let beganWith: { readonly message: string; readonly scheduledTaskId: string | null } | null = { message: "m-1", scheduledTaskId: "every-night" };
  const connect = (): T3Code => ({ follow: async () => undefined, close: async () => undefined, check: async () => "there", refreshLimits: async () => undefined, lookInto: async (thread: string) => (looks.push(thread), { sessions: [], beganWith }) }) as unknown as T3Code;
  const silent = { good: () => undefined, bad: (_: string, text: string) => assert.fail(text), plain: () => undefined };
  const writer = { saveProjects: () => undefined, saveThreads: () => undefined, takeLimits: () => undefined, join: () => undefined, workspaceOf: () => null, renewSession: () => false, setSilent: () => undefined, saveSessions: (...given: [string, string, string, readonly string[]]) => store.saveSessions(...given, now()), saveScheduled: (...given: Parameters<Store["saveScheduled"]>) => store.saveScheduled(...given) };
  const workspaces = new Workspaces(store, writer as Writer, {} as Xolotl, { heard: () => undefined, isLimited: () => false }, silent, now, connect);
  workspaces.start();
  ran("run-1");
  works("first");
  await workspaces.look();
  assert.deepEqual([...store.scheduledThreads()], [JSON.stringify(["box", "nightly"])]);
  // It runs again in a conversation that nobody knows, and cannot be read any more, or its start is gone.
  for (const found of [null, { message: "m-1", scheduledTaskId: null }]) {
    beganWith = found;
    ran(`run ${String(found)}`);
    works("second");
    await workspaces.look();
    assert.equal(store.scheduledThreads().size, 1);
  }
  assert.equal(looks.length, 3, "it was looked at each time");
  await workspaces.stop();
});
