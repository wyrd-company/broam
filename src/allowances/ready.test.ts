import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing, type Used } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Stands } from "../decisions/decisions.ts";
import type { ReadyWork } from "../interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, MINUTE, type Seconds } from "../pools/types.ts";
import { idsOfStart, startIdOf } from "../starts/starts.ts";
import type { StoredStart } from "../starts/types.ts";
import { READY, READY_ORDER, Store } from "../store/store.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Ready, readyItems, type EventsStopped, type ReadyItem, type Working } from "./ready.ts";

const CODEX = limit("codex", "7d");
const owner = (id: string, rest: Partial<ReadyItem> = {}): ReadyItem => ({ id: `ready-${id}`, work: { kind: "owner", owner: id }, owner: id, providers: null, workspace: null, ...rest });
const workflow = (id: string, rest: Partial<ReadyItem> = {}): ReadyItem => ({ id: `ready-${id}`, work: { kind: "workflow", workspace: "box", workflow: id }, owner: "a", providers: null, workspace: { id: "box", name: "build-box" }, ...rest });

suite("ready work", () => {
  let store: TurnStore;
  let now: Seconds;
  let items: ReadyItem[];
  let working: Working[] | null;
  /** What was used of each pool. Half of the week has passed, so it comes to twice that. */
  let used: { claude: Used; codex: Used };
  let spent: Map<string, number>;
  let canLaunch: boolean;
  let announced: number | null;
  let eventsStopped: EventsStopped | null;
  let isLimited: boolean;
  let isPresent: boolean;
  beforeEach(() => {
    [store, now, items, working, spent, canLaunch, isLimited, isPresent] = [new TurnStore(null), MONDAY, [owner("a"), owner("b"), owner("c")], [], new Map(), true, true, true];
    announced = null;
    eventsStopped = null;
    used = { claude: { by: { a: 40 } }, codex: { by: { a: 45 } } };
  });
  const make = (): Ready & { readonly stands: () => Stands } => {
    const stands = (): Stands => {
      const announcements = new Map(announced === null ? [] : [["claude/7d", { account: CLAUDE.account, week: MONDAY - 3.5 * DAY, expectedAt: announced, by: "Ana", missedAt: null }]]);
      const at = standing(divided({ a: 40, b: 5, c: 5 }), [poolOf(CLAUDE, { resetsIn: 3.5 * DAY, ...used.claude }), poolOf(CODEX, { resetsIn: 3.5 * DAY, ...used.codex })], { announcements, limitedSince: isLimited ? 0 : null });
      return { ...at, released: spent, get releases() { return ready.open({ ...at, released: spent }); } };
    };
    const ready: Ready = new Ready({ store, items: () => items, working: () => working, isCurrent: () => true, isPresent: () => isPresent, canLaunch: () => canLaunch, eventsStopped: () => eventsStopped, now: () => now, standing: stands });
    return Object.assign(ready, { stands });
  };
  let ready: ReturnType<typeof make>;
  /** Looks again after some minutes, and gives what is open: the item, its provider and how much. */
  const look = (minutes = 0): unknown[] => {
    ready = make();
    now += minutes * MINUTE;
    ready.review();
    return ready.releases().filter(({ endedAt }) => endedAt === null).map(({ item, limit: { provider }, amount }) => [item.slice("ready-".length), provider, Math.round(amount * 10) / 10]);
  };
  const launches = (): string[] => ready.notices().map((one) => one["launch-id"]);
  const runs = (id: string, isRunning = true): Working => ({ workspace: "box", lineage: [`${id}-thread`], owner: id, isRunning, isSilent: false });
  const begins = (launch: string): string => {
    const id = startIdOf("box", launch);
    const thread = idsOfStart(id, null).threadId;
    store.putStart({ id, workspace: "box", requestId: launch, owner: "a", isNamed: true, project: null, workType: "building", models: [], requestedThread: null, forThread: null, delegated: false, launchId: launch, workflow: null, status: "admitted", createdAt: now, lastAskedAt: now, admittedAt: now, chosen: null, threadId: thread, commandId: null, messageId: null, reserved: {}, releases: {}, runId: `run-${launch}`, runBeganAt: now, runEndedAt: null, labelledAt: null, withdrawnAt: null } satisfies StoredStart);
    return thread;
  };

  test("a due reset lets ready work take the last point above the reserve and no more", () => {
    used.claude = { by: { none: 89 } };
    assert.deepEqual(look(), []);
    announced = MONDAY;
    assert.deepEqual(look(), [["a", "claude", 1]]);
    assert.deepEqual(look(), [["a", "claude", 1]]);
    assert.deepEqual(launches(), ["launch-ready-a-1"]);
  });

  test("is released in its order, two points at a time, until the forecast with that lands on the reserve", () => {
    used.claude = { by: { none: 42.5 } };
    // Claude comes to 85, so five points would be left above the reserve. Codex comes to its reserve.
    assert.deepEqual(look(), [["a", "claude", 2], ["b", "claude", 2], ["c", "claude", 1]]);
    assert.deepEqual(look(1), [["a", "claude", 2], ["b", "claude", 2], ["c", "claude", 1]], "looking again gives nothing more");
    assert.deepEqual(launches(), ["launch-ready-a-1", "launch-ready-b-1", "launch-ready-c-1"]);
  });

  test("is not released for two points or less, without a forecast, a limit or an answer of every server", () => {
    used.claude = { by: { none: 44 } };
    assert.deepEqual(look(), []);
    used.claude = { by: { none: 10 }, hasBegun: false };
    assert.deepEqual(look(), []);
    used.claude = { by: { none: 10 } };
    isLimited = false;
    assert.deepEqual(look(), []);
    isLimited = true;
    working = null;
    assert.deepEqual(look(), []);
    working = [];
    assert.equal(look().length, 3);
  });

  test("stops being released when nothing would be left over any more, and nothing is taken back", () => {
    items = [owner("a")];
    used.claude = { by: { none: 42 } };
    assert.deepEqual(look(), [["a", "claude", 2]]);
    working = [runs("a")];
    used.claude = { by: { none: 46 } };
    assert.deepEqual(look(1), [["a", "claude", 2]]);
    spent = new Map([["release-1", 2]]);
    assert.deepEqual(look(1), [], "it is spent, and gets no more");
    used.claude = { by: { none: 40 } };
    assert.deepEqual(look(1), [["a", "claude", 2]]);
  });

  test("gets another part once it has spent one, and goes to the next item while it has not", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    working = [runs("a")];
    assert.deepEqual(look(1), [["a", "claude", 2]], "one at a time for each item");
    spent = new Map([["release-1", 2]]);
    assert.deepEqual(look(5), [["a", "claude", 2]]);
    assert.deepEqual(ready.releases().map(({ id, launches: one }) => [id, one]), [["release-1", true], ["release-2", false]], "it works, so nothing is launched");
    assert.deepEqual(launches(), []);
  });

  test("a series that has begun goes on until nothing would be left over, also with less than it takes to begin one", () => {
    items = [owner("a")];
    used.claude = { by: { none: 42.5 } };
    assert.deepEqual(look(), [["a", "claude", 2]]);
    working = [runs("a")];
    const spend = (release: string, percent: number): unknown[] => {
      spent = new Map([...spent, [release, percent]]);
      // What it used is in the forecast then.
      used.claude = { by: { none: 42.5 }, used: 42.5 + [...spent.values()].reduce((sum, one) => sum + one, 0) / 2 };
      return look(5);
    };
    assert.deepEqual([spend("release-1", 2), spend("release-2", 2), spend("release-3", 1)], [[["a", "claude", 2]], [["a", "claude", 1]], []]);
    // Another begins only when there is more than two points again.
    used.claude = { by: { none: 44 } };
    assert.deepEqual(look(1), []);
  });

  test("after a stop nothing begins by what is only remembered", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    assert.equal(launches().length, 1);
    // Broam starts again, and does not know yet what runs.
    working = null;
    look(3);
    assert.deepEqual([launches(), ready.open(ready.stands()).length], [[], 1]);
    // It was stopped for longer than a release lasts without a run, which nobody has written down.
    look(8);
    assert.deepEqual([launches(), ready.open(ready.stands()).length], [[], 0]);
    working = [];
    look(60);
    assert.equal(launches().length, 1);
    // Xolotl does not answer, so nobody knows what was used since.
    isPresent = false;
    items = [owner("a"), owner("b")];
    assert.equal(look(1).length, 1);
    isPresent = true;
    assert.equal(look(1).length, 2);
  });

  test("tops up work that is running or held, and publishes nothing for it, also without NATS", () => {
    canLaunch = false;
    used.claude = { by: { none: 30 } };
    working = [runs("b", false), runs("c")];
    assert.deepEqual(look(), [["b", "claude", 2], ["c", "claude", 2]]);
    assert.deepEqual(launches(), []);
  });

  test("says that it waits for events when it would have to be launched and none goes out", () => {
    [canLaunch, eventsStopped] = [false, { since: null }];
    used.claude = { by: { none: 30 } };
    working = [runs("b", false), { ...runs("c"), isSilent: true }];
    look();
    const waits = (): unknown[] => [...ready.waitsFor()].map(([id, { kind }]) => [id, kind]);
    assert.deepEqual(waits(), [["ready-a", "events"], ["ready-c", "workspace"]], "one that is held goes on, and one of a silent workspace is launched nowhere anyway");
    working = null;
    assert.deepEqual(waits(), [], "nobody knows yet what runs");
  });

  test("waits for events with a release that nobody has heard of, and not with one that was announced", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    store.syncNotices(ready.notices(), now);
    eventsStopped = { since: now };
    assert.deepEqual([...ready.waitsFor()], [["ready-a", { kind: "events", since: now }]]);
    store.markNoticePublished(ready.notices()[0]!.id);
    assert.deepEqual([...ready.waitsFor()], [], "a workspace can begin it");
    look(11);
    assert.deepEqual([...ready.waitsFor()], [], "nobody did, and its next try is not due");
    canLaunch = false;
    look(48);
    assert.equal(ready.waitsFor().size, 0);
    assert.deepEqual([look(1), [...ready.waitsFor()]], [[], [["ready-a", { kind: "events", since: eventsStopped.since }]]], "it would have to be announced again");
  });

  test("waits for events when only work that ran already was given something, and that has ended", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    working = [runs("a")];
    assert.equal(look().length, 1);
    eventsStopped = { since: now };
    assert.equal(ready.waitsFor().size, 0, "it runs");
    working = [];
    assert.deepEqual([look(1).length, ready.waitsFor().size], [1, 1], "nothing was ever announced for it");
  });

  test("waits for events with a new launch while the release of the one before is still open", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    const [first] = ready.notices();
    store.syncNotices(ready.notices(), now);
    store.markNoticePublished(first!.id);
    begins(first!["launch-id"]);
    working = [runs("a")];
    look(1);
    working = [];
    used.codex = { by: { none: 30 } };
    assert.deepEqual(look(1), [["a", "claude", 2], ["a", "codex", 2]]);
    assert.deepEqual(launches(), ["launch-ready-a-2"]);
    store.syncNotices(ready.notices(), now);
    eventsStopped = { since: now };
    assert.equal(ready.waitsFor().size, 1, "only the first was announced");
    store.markNoticePublished(ready.notices()[0]!.id);
    assert.equal(ready.waitsFor().size, 0);
  });

  test("does not wait for events once one of its releases on several providers was announced, whichever that is", () => {
    items = [owner("a")];
    used = { claude: { by: { none: 30 } }, codex: { by: { none: 30 } } };
    assert.equal(look().length, 2);
    const notices = ready.notices();
    assert.deepEqual([notices.length, new Set(notices.map((one) => one["launch-id"])).size], [2, 1]);
    for (const { id } of notices) {
      store.syncNotices([], now);
      store.syncNotices(notices, now);
      eventsStopped = { since: now };
      assert.equal(ready.waitsFor().size, 1, "nobody has heard of it");
      store.markNoticePublished(id);
      assert.equal(ready.waitsFor().size, 0, id);
      store.syncNotices([], now + 7 * 7 * DAY * 2);
    }
  });

  test("ends ten minutes after the last run of its threads, and one that nobody picked up comes again after an hour", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    assert.equal(look(9).length, 1);
    assert.deepEqual(look(1), [], "nobody began it");
    assert.deepEqual(look(49), []);
    assert.deepEqual([look(1), launches()], [[["a", "claude", 2]], ["launch-ready-a-1"]], "with the same launch");
    working = [runs("a")];
    begins("launch-ready-a-1");
    look(9);
    working = [];
    assert.equal(look(5).length, 1);
    working = [runs("a")];
    look(1);
    working = [];
    look(1);
    assert.equal(look(9).length, 1, "the ten minutes began anew");
    // What it was given ends, and it is given the next at once, which launches something new.
    assert.deepEqual([look(1).length, ready.releases().length, launches()], [1, 3, ["launch-ready-a-2"]]);
  });

  test("keeps its launch until a run of it has begun, however often it is released", () => {
    items = [owner("a", { providers: ["claude", "codex"] })];
    [used.claude, used.codex] = [{ by: { none: 30 } }, { by: { none: 30 } }];
    assert.deepEqual([look(), new Set(launches())], [[["a", "claude", 2], ["a", "codex", 2]], new Set(["launch-ready-a-1"])]);
    assert.deepEqual(ready.launch("launch-ready-a-1"), { id: "launch-ready-a-1", owner: "a", workflow: null, providers: ["claude", "codex"], openPools: new Map([["claude/7d", "release-1"], ["codex/7d", "release-2"]]) });
    begins("launch-ready-a-1");
    working = [runs("a")];
    look(1);
    assert.deepEqual([launches(), ready.launch("launch-ready-a-1")], [[], null]);
  });

  test("is launched nowhere else while the workspace in which it was last seen to run does not answer", () => {
    items = [owner("a"), owner("b")];
    used.claude = { by: { none: 30 } };
    working = [{ ...runs("a"), isSilent: true }];
    assert.deepEqual([look().length, launches(), [...ready.waitsFor()]], [2, ["launch-ready-b-1"], [["ready-a", { kind: "workspace", workspace: "box" }]]]);
    look(9);
    working = [{ ...runs("a", false), isSilent: true }, runs("b")];
    assert.deepEqual([look(1).length, launches(), [...ready.waitsFor()]], [2, ["launch-ready-b-1"], [["ready-a", { kind: "workspace", workspace: "box" }]]], "also when it was held there");
    working = [runs("b")];
    look(11);
    assert.deepEqual([launches().includes("launch-ready-a-1"), ready.waitsFor().size], [true, 0]);
  });

  test("uses only the providers that a person named", () => {
    items = [owner("a", { providers: ["codex"] }), owner("b")];
    used.claude = { by: { none: 30 } };
    assert.deepEqual(look(), [["b", "claude", 2]]);
  });

  test("a workflow is launched once, is topped up while it goes on, and then leaves the order", () => {
    items = [workflow("pass"), owner("b")];
    used.claude = { by: { none: 42.9 } };
    look();
    assert.deepEqual(ready.notices()[0]!.item, { kind: "workflow", workflow: "pass", workspace: { id: "box", name: "build-box" } });
    const thread = begins("launch-ready-pass-1");
    // A thread that it started, and one of the same owner that is not its own.
    working = [{ workspace: "box", lineage: ["child", thread], owner: "a", isRunning: true, isSilent: false }, runs("a")];
    look(1);
    spent = new Map([["release-1", 2]]);
    look(1);
    assert.deepEqual(ready.releases().filter(({ item }) => item === "ready-pass").map(({ launch, launches: one }) => [launch, one]), [["launch-ready-pass-1", true], ["launch-ready-pass-1", false]]);
    working = [{ workspace: "box", lineage: ["child", thread], owner: "a", isRunning: false, isSilent: false }];
    look(11);
    look(11);
    assert.equal(ready.releases().some(({ isDone }) => isDone), false, "it is held, and goes on");
    working = [runs("a")];
    look(11);
    assert.equal(ready.releases().some(({ isDone }) => isDone), true);
    const before = ready.releases().filter(({ item }) => item === "ready-pass").length;
    look(90);
    assert.equal(ready.releases().filter(({ item }) => item === "ready-pass").length, before);
  });

  test("a release ends with its week, and what a person took out is launched no more", () => {
    items = [owner("a")];
    used.claude = { by: { none: 30 } };
    look();
    items = [];
    assert.deepEqual([look(1).length, launches(), ready.launch("launch-ready-a-1")], [1, [], null]);
    used.claude = { by: { none: 30 }, resetsIn: 7.01 * DAY };
    assert.deepEqual(look(1), []);
  });
});

suite("the order of ready work", () => {
  const by = { issuer: "", subject: "", name: null };
  let store: Store;
  beforeEach(() => {
    store = new Store(null);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: [], token: "t", session: "{}" }, MONDAY);
  });
  const mark = (id: string, work: ReadyWork = { kind: "owner", owner: id }): void => void store.changeSettings(new Map([[READY(id), { work, providers: null }]]), `add-${id}`, MONDAY);
  const order = (): string[] => readyItems(store).map(({ id }) => id);

  test("is what a person said, with what came later at its end, and one that comes back behind everything", () => {
    for (const id of ["a", "b", "c"]) mark(id);
    assert.deepEqual(order(), ["a", "b", "c"]);
    store.changeSettings(new Map([[READY_ORDER, ["c", "a", "b"]]]), "order", MONDAY);
    mark("d");
    assert.deepEqual(order(), ["c", "a", "b", "d"]);
    store.addChange({ id: "out", action: "ready.remove", at: MONDAY, by, setsLimit: false, answer: {}, replaced: store.changeSettings(new Map([[READY("a"), null]]), "out", MONDAY) });
    assert.deepEqual(order(), ["c", "b", "d"]);
    store.putBack(store.change("out")!, "back", MONDAY + 60);
    assert.deepEqual(order(), ["c", "b", "d", "a"]);
    store.changeSettings(new Map([[READY_ORDER, ["a", "b", "c", "d"]]]), "order-2", MONDAY);
    assert.deepEqual(order(), ["a", "b", "c", "d"], "a person can put it anywhere again");
  });

  test("a workflow is charged to the owner of its last start, for as long as it is marked and its workspace is there", () => {
    store.recordWorkflow("box", "pass", "shop", MONDAY);
    mark("w", { kind: "workflow", workspace: "box", workflow: "pass" });
    store.recordWorkflow("box", "pass", "shop/one", MONDAY + HOUR);
    store.recordWorkflow("box", "other", "shop", MONDAY);
    store.forgetWorkflows(MONDAY + 40 * DAY);
    assert.deepEqual([readyItems(store).map((one) => one.owner), store.workflows().map((one) => one.workflow)], [["shop/one"], ["pass"]]);
    store.changeSettings(new Map([["workspace:box:removed", { at: MONDAY + DAY, clients: [] }]]), "gone", MONDAY + DAY);
    assert.equal(readyItems(store)[0]!.owner, null);
  });
});
