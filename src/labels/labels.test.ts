import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import type { Source } from "../interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, type Seconds } from "../pools/types.ts";
import { Store, type Thread } from "../store/store.ts";
import { labelNow, Labels, sourceKey, sourceOf } from "./labels.ts";

const BY = { workspace: "box" };

suite("what threads are for", () => {
  let store: Store;
  let now: Seconds;
  let covers: Map<string, string>;
  let labels: Labels;
  const begin = (): void => {
    store = new Store(null);
    now = MONDAY + HOUR;
    covers = new Map();
    labels = new Labels(store, () => covers, () => now);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: [], token: "t", session: "{}" }, now);
  };
  beforeEach(begin);
  const thread = (id: string, rest: Partial<Thread> = {}): boolean => store.saveThreads([{ workspace: "box", id, project: "shop", title: id, parent: null, group: null, latestRun: null, latestRunAt: null, ...rest }]);
  const cover = (source: Source, owner: string | null): void => void (owner === null ? covers.delete(sourceKey(source)) : covers.set(sourceKey(source), owner));
  const PROJECT = { kind: "project", workspace: "box", project: "shop" } as const;
  const WORKSPACE = { kind: "workspace", workspace: "box" } as const;
  const GROUP = { kind: "thread-group", "thread-group": "g" } as const;
  const owner = (id: string): unknown => {
    const label = labels.labelOf("box", id);
    // Whoever decides about one thread works its label out from what is so now, and gets the same.
    assert.deepEqual(labelNow("box", id, { covers, place: (...of) => store.thread(...of), said: (...of) => store.saidOf(...of) }), label);
    return Object.values(label.owner);
  };
  /** What a thread was for in an interval. `end` is that of its pool's week when it is over, and what was known then counts. */
  const ownerAt = (id: string | null, at: Seconds, end?: Seconds): string | null => labels.history(end).at({ workspace: "box", thread: id }, at).owner;

  test("the closest one that says it decides: the thread, who started it, its group, its project, its workspace", () => {
    thread("root", { group: { id: "g", name: "Checkout" } });
    thread("child", { parent: "root", project: "docs" });
    thread("grandchild", { parent: "child" });
    const steps: [() => void, unknown, unknown][] = [
      [() => undefined, [null, null], [null, null]],
      [() => cover(WORKSPACE, "tools"), ["tools", "workspace"], ["tools", "parent-thread"]],
      [() => cover(PROJECT, "storefront"), ["storefront", "project"], ["storefront", "parent-thread"]],
      [() => cover(GROUP, "storefront/checkout"), ["storefront/checkout", "thread-group"], ["storefront/checkout", "parent-thread"]],
      [() => labels.say("box", "root", { owner: "billing" }, BY), ["billing", "thread"], ["billing", "parent-thread"]],
      [() => labels.say("box", "grandchild", { owner: "unassigned" }, BY), ["billing", "thread"], ["unassigned", "thread"]],
      [() => labels.say("box", "grandchild", { owner: null }, BY), ["billing", "thread"], ["billing", "parent-thread"]],
    ];
    for (const [step, root, grandchild] of steps) {
      step();
      labels.follow();
      assert.deepEqual([owner("root"), owner("grandchild")], [root, grandchild]);
    }
    for (const source of [WORKSPACE, PROJECT, GROUP]) assert.deepEqual(sourceOf(sourceKey(source)), source);
  });

  const updates: Source = { kind: "work-type", "work-type": "dependency-updates" };
  const typed = (id: string, type: string | null): void => labels.say("box", id, { "work-type": type }, BY);

  test("what covers a type of work comes after the thread and the one that started it, and before its group, project and workspace", () => {
    thread("root", { group: { id: "g", name: "Checkout" } });
    thread("child", { parent: "root", project: "docs" });
    thread("alone");
    for (const source of [WORKSPACE, PROJECT, GROUP]) cover(source, "storefront");
    cover(updates, "updates");
    labels.follow();
    assert.deepEqual([owner("root"), owner("alone")], [["storefront", "thread-group"], ["storefront", "project"]], "work without a type goes past it");
    typed("child", "dependency-updates");
    assert.deepEqual(owner("child"), ["storefront", "parent-thread"], "a person's thread pays for its delegate");
    for (const id of ["root", "alone"]) typed(id, "dependency-updates");
    assert.deepEqual([owner("root"), owner("child"), owner("alone")], [["updates", "work-type"], ["updates", "parent-thread"], ["updates", "work-type"]]);
    // A delegate of another type stays with the one that started it, whatever covers that.
    cover({ kind: "work-type", "work-type": "review" }, "reviews");
    labels.follow();
    typed("child", "review");
    assert.deepEqual([owner("child"), labels.labelOf("box", "child")["work-type"]], [["updates", "parent-thread"], { value: "review", from: "thread" }]);
    labels.say("box", "root", { owner: "billing" }, BY);
    assert.deepEqual([owner("root"), owner("child")], [["billing", "thread"], ["billing", "parent-thread"]]);
    labels.say("box", "alone", { owner: "unassigned" }, BY);
    assert.deepEqual(owner("alone"), ["unassigned", "thread"]);
    for (const source of [updates, GROUP]) assert.deepEqual(sourceOf(sourceKey(source)), source);
  });

  test("a thread has the type of the one that started it, and what covers that pays for it when nothing says whom the other is for", () => {
    thread("root", { project: "tools" });
    thread("child", { parent: "root", project: "tools" });
    typed("root", "dependency-updates");
    cover(updates, "updates");
    labels.follow();
    assert.deepEqual([owner("child"), labels.labelOf("box", "child")["work-type"].from], [["updates", "parent-thread"], "parent-thread"]);
    typed("child", "review");
    cover(updates, null);
    cover({ kind: "work-type", "work-type": "review" }, "reviews");
    labels.follow();
    assert.deepEqual([owner("root"), owner("child")], [[null, null], ["reviews", "work-type"]]);
  });

  test("the first type of a thread counts for its whole week, whether it comes before or after its owner and whatever covers its place, and a later one from its interval on", () => {
    for (const id of ["typed", "first", "second"]) thread(id);
    cover(PROJECT, "storefront");
    cover(updates, "updates");
    labels.follow("set", true);
    now = MONDAY + DAY;
    typed("typed", "dependency-updates");
    typed("first", "dependency-updates");
    labels.say("box", "second", { owner: "billing" }, BY);
    now += INTERVAL;
    labels.say("box", "first", { owner: "billing" }, BY);
    typed("second", "dependency-updates");
    assert.deepEqual([ownerAt("typed", MONDAY), ownerAt("typed", now)], ["updates", "updates"]);
    assert.deepEqual([ownerAt("first", MONDAY), ownerAt("first", now - INTERVAL), ownerAt("first", now)], ["updates", "updates", "billing"], "an owner that comes after it counts from then on");
    assert.deepEqual([ownerAt("second", MONDAY), ownerAt("second", now)], ["updates", "billing"], "its type counts for what was before the owner that somebody named, and no further");

    now = MONDAY + 2 * DAY;
    typed("typed", "building");
    assert.deepEqual([ownerAt("typed", MONDAY), ownerAt("typed", now - INTERVAL), ownerAt("typed", now)], ["updates", "updates", "storefront"]);
    labels.movePeriod("box", "typed", BY);
    assert.deepEqual([ownerAt("typed", MONDAY), ownerAt("typed", now)], ["storefront", "storefront"], "a person had the week moved");
    assert.deepEqual([ownerAt("typed", MONDAY - INTERVAL, MONDAY), ownerAt(null, now)], [null, null]);
  });

  test("a type that a budget covers brings its week along, also when it leaves for another, and keeps it when the budget goes", () => {
    thread("one");
    cover(PROJECT, "storefront");
    labels.follow("place", true);
    typed("one", "dependency-updates");
    now = MONDAY + DAY;
    cover(updates, "updates");
    labels.follow("add", true);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], ["updates", "updates"]);
    now = MONDAY + 2 * DAY;
    cover(updates, "other");
    labels.follow("edit", true);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], ["other", "other"]);
    now = MONDAY + 3 * DAY;
    cover(updates, null);
    labels.follow("remove");
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now - INTERVAL), ownerAt("one", now)], ["other", "other", "storefront"]);
    assert.ok(labels.history().changes({ workspace: "box", thread: "one" }).includes(now), "what is added up is apart there");
    assert.deepEqual(labels.history().sourcesAt({ workspace: "box", thread: "one" }, now), [updates, PROJECT, WORKSPACE]);
  });

  test("a change of what covers a type is followed by what a thread of that type says, and not by one of another", () => {
    for (const id of ["one", "two"]) thread(id);
    typed("one", "dependency-updates");
    typed("two", "review");
    cover(updates, "updates");
    labels.follow("add", true);
    typed("two", "building");
    assert.equal(labels.history().isChangedSince("add"), false);
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(labels.history().isChangedSince("add"), true);
  });

  test("a change names only the parts that change, and only an owner comes from a source", () => {
    thread("one");
    cover(PROJECT, "storefront");
    labels.follow();
    labels.say("box", "one", { "work-type": "review" }, BY);
    assert.deepEqual(labels.labelOf("box", "one"), { owner: { value: "storefront", from: "project" }, "work-type": { value: "review", from: "thread" }, operator: { value: null, from: null } });
  });

  test("two threads that T3 Code says started each other end in what their project says", () => {
    thread("one", { parent: "two" });
    thread("two", { parent: "one" });
    cover(PROJECT, "storefront");
    labels.follow();
    assert.deepEqual([owner("one"), owner("two")], [["storefront", "parent-thread"], ["storefront", "parent-thread"]]);
  });

  test("the first label that a thread gets for itself counts for everything before it, and a later one from its interval on", () => {
    thread("one");
    labels.follow();
    now = MONDAY + DAY + 2 * MINUTE;
    labels.say("box", "one", { owner: "storefront" }, BY);
    labels.follow();
    assert.deepEqual([ownerAt("one", MONDAY - DAY, MONDAY), ownerAt("one", MONDAY), ownerAt("one", now), ownerAt(null, now)], [null, "storefront", "storefront", null]);

    now = MONDAY + 2 * DAY + 2 * MINUTE;
    labels.say("box", "one", { owner: "billing" }, BY);
    labels.follow();
    const changed = MONDAY + 2 * DAY;
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", changed - INTERVAL), ownerAt("one", changed), ownerAt("one", now + DAY)], ["storefront", "storefront", "billing", "billing"]);
    assert.ok(labels.history().changes({ workspace: "box", thread: "one" }).includes(changed));

    // Another part that comes for the first time counts for everything as well.
    labels.say("box", "one", { "work-type": "review" }, BY);
    labels.follow();
    assert.deepEqual(labels.history().at({ workspace: "box", thread: "one" }, MONDAY), { owner: "storefront", "work-type": "review", operator: null });
  });

  test("what a budget covers holds for the present week from its start on every pool, and leaves the weeks that are over", () => {
    thread("one");
    labels.follow();
    now = MONDAY + 3 * DAY;
    cover(PROJECT, "storefront");
    labels.follow("add", true);
    // Codex's week began a day ago, and what was before it is over.
    const codex = MONDAY + 2 * DAY;
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", codex), ownerAt("one", codex - INTERVAL, codex), ownerAt("one", MONDAY - INTERVAL, MONDAY)], ["storefront", "storefront", null, null]);

    now = MONDAY + 4 * DAY;
    cover(PROJECT, "tools");
    labels.follow("edit", true);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", codex), ownerAt("one", now)], ["tools", "tools", "tools"]);
    // A week later, the one before still has what covered it at its end.
    const next = MONDAY + 7 * DAY;
    now = next + DAY;
    cover(PROJECT, "billing");
    labels.follow("later", true);
    assert.deepEqual([ownerAt("one", MONDAY, next), ownerAt("one", next - INTERVAL, next), ownerAt("one", next), ownerAt("one", now)], ["tools", "tools", "billing", "billing"]);
  });

  test("a change in the minutes after a reset, in the interval that the week began in, leaves the week before alone", () => {
    const reset = MONDAY + 130;
    thread("one");
    labels.follow();
    now = MONDAY + 200;
    cover(PROJECT, "storefront");
    labels.follow("add", true);
    assert.deepEqual([ownerAt("one", MONDAY - DAY, reset), ownerAt("one", MONDAY, reset), ownerAt("one", MONDAY + INTERVAL)], [null, null, "storefront"]);
  });

  test("what a thread says of itself stays with its time, whatever comes to cover it", () => {
    thread("one");
    cover(PROJECT, "storefront");
    labels.follow();
    now = MONDAY + DAY;
    labels.say("box", "one", { owner: "docs" }, BY);
    labels.follow();
    now = MONDAY + 2 * DAY;
    labels.say("box", "one", { owner: null }, BY);
    labels.follow();
    now = MONDAY + 3 * DAY;
    cover(PROJECT, "billing");
    labels.follow("edit", true);
    // It was covered when it was labelled, so that label was not its first.
    assert.deepEqual([MONDAY, MONDAY + DAY, MONDAY + 2 * DAY - INTERVAL, MONDAY + 2 * DAY, now].map((at) => ownerAt("one", at)), ["billing", "docs", "docs", "billing", "billing"]);
  });

  test("a budget that is taken away leaves what was used under it, until another covers the same", () => {
    thread("one");
    cover(PROJECT, "storefront");
    labels.follow();
    now += DAY;
    cover(PROJECT, null);
    labels.follow("remove");
    assert.deepEqual([ownerAt("one", now - HOUR), ownerAt("one", now)], ["storefront", null]);
    now += DAY;
    cover(PROJECT, "billing");
    labels.follow("add", true);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now - HOUR), ownerAt("one", now)], ["billing", "billing", "billing"]);
  });

  test("a thread that moves to another group is for something else from then on, and one that only ran is not looked at", () => {
    cover(GROUP, "storefront/checkout");
    assert.equal(thread("one", { group: { id: "g", name: "Checkout" } }), true);
    labels.follow();
    assert.equal(thread("one", { group: { id: "g", name: "Checkout" }, latestRun: "run-1", latestRunAt: now }), false);
    now += DAY;
    assert.equal(thread("one"), true);
    labels.follow();
    assert.deepEqual([ownerAt("one", now - HOUR), ownerAt("one", now)], ["storefront/checkout", null]);
  });

  test("a thread that is labelled before Broam has seen it has the label from its beginning", () => {
    labels.say("box", "later", { owner: "billing" }, BY);
    labels.follow();
    assert.deepEqual(owner("later"), ["billing", "thread"]);
    now += DAY;
    thread("later");
    labels.follow();
    assert.equal(ownerAt("later", MONDAY), "billing");
  });

  test("a week is moved on the pools of which it is the present one, and nothing else is", () => {
    thread("one");
    labels.follow();
    labels.say("box", "one", { owner: "storefront", "work-type": "building" }, BY);
    now = MONDAY + 4 * DAY;
    labels.say("box", "one", { owner: "billing" }, BY);
    labels.movePeriod("box", "one", BY);
    // Of one pool the week began on Monday. Of the other it began a day ago, and what was before that is over.
    const codex = MONDAY + 3 * DAY;
    assert.deepEqual([MONDAY, codex - INTERVAL, codex, now].map((at) => ownerAt("one", at)), ["billing", "billing", "billing", "billing"]);
    assert.deepEqual([ownerAt("one", MONDAY - INTERVAL, MONDAY), ownerAt("one", codex - INTERVAL, codex), ownerAt("one", codex)], [null, "storefront", "billing"]);
    assert.equal(labels.history().at({ workspace: "box", thread: "one" }, MONDAY)["work-type"], "building");

    // What it is labelled with in the same minute, after that, counts from then on alone.
    labels.say("box", "one", { owner: "docs" }, BY);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], ["billing", "docs"]);
  });

  test("a week that is moved in the minutes after a reset is the new one", () => {
    thread("one");
    labels.follow();
    labels.say("box", "one", { owner: "storefront" }, BY);
    const reset = MONDAY + 7 * DAY + 130;
    now = reset + MINUTE;
    labels.say("box", "one", { owner: "billing" }, BY);
    labels.movePeriod("box", "one", BY);
    assert.deepEqual([ownerAt("one", MONDAY, reset), ownerAt("one", reset - DAY, reset), ownerAt("one", now + INTERVAL)], ["storefront", "storefront", "billing"]);
  });

  test("moving the week of a thread without a label keeps nothing from its first one", () => {
    thread("one");
    labels.follow();
    labels.movePeriod("box", "one", BY);
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(ownerAt("one", MONDAY), "billing");
  });

  test("the week of a thread that moved to another group in it is moved to what covers it now", () => {
    cover(GROUP, "storefront/checkout");
    thread("one");
    labels.follow();
    now = MONDAY + 2 * DAY;
    thread("one", { group: { id: "g", name: "Checkout" } });
    labels.follow();
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], [null, "storefront/checkout"]);
    labels.movePeriod("box", "one", BY);
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now), ownerAt("one", MONDAY - INTERVAL, MONDAY)], ["storefront/checkout", "storefront/checkout", null]);
  });

  test("nothing that happens after a reset reaches the week before, also not the interval in which that ended", () => {
    const reset = MONDAY + 2 * MINUTE;
    now = MONDAY - 2 * DAY;
    thread("one");
    thread("other");
    labels.follow();
    now = MONDAY - DAY;
    labels.say("box", "one", { owner: "storefront", "work-type": "building" }, BY);
    const last = (id: string): unknown => labels.history(reset).at({ workspace: "box", thread: id }, MONDAY);
    const before = [last("one"), last("other")];
    now = reset + MINUTE;
    for (const id of ["one", "other"]) {
      // The first label that the other one gets counts for the present week alone too.
      labels.say("box", id, { owner: "billing", "work-type": "review", operator: "ana" }, BY);
      labels.movePeriod("box", id, BY);
    }
    cover(PROJECT, "tools");
    labels.follow("add", true);
    assert.deepEqual([last("one"), last("other")], before);
    assert.deepEqual(before, [{ owner: "storefront", "work-type": "building", operator: null }, { owner: null, "work-type": null, operator: null }]);
    assert.deepEqual([ownerAt("one", MONDAY + INTERVAL), ownerAt("other", MONDAY + INTERVAL)], ["billing", "billing"]);
  });

  test("a change of what is covered is followed by what a thread there says or does, and by nothing else", () => {
    const DOCS = { kind: "project", workspace: "box", project: "docs" } as const;
    const steps: [string, () => void, boolean][] = [
      ["a label of another project's thread", () => labels.say("box", "elsewhere", { owner: "billing" }, BY), false],
      ["a thread that is new there", () => thread("new"), false],
      ["another change of a person", () => cover(DOCS, "tools"), false],
      ["a thread there that only ran", () => thread("one", { latestRun: "run-2" }), false],
      ["a label of a thread there", () => labels.say("box", "one", { "work-type": "review" }, BY), true],
      ["a week of a thread there that is moved", () => labels.movePeriod("box", "one", BY), true],
      ["a thread there that moves away", () => thread("one", { project: "docs" }), true],
      ["a thread that comes there", () => thread("elsewhere"), true],
      ["a label of a thread that one there started", () => labels.say("box", "child", { operator: "ana" }, BY), true],
    ];
    for (const [what, step, isSince] of steps) {
      begin();
      thread("one");
      thread("child", { parent: "one", project: "docs" });
      thread("elsewhere", { project: "docs" });
      labels.follow();
      labels.say("box", "one", { owner: "docs" }, BY);
      cover(PROJECT, "storefront");
      labels.follow("edit", true);
      assert.equal(labels.history().isChangedSince("edit"), false, what);
      step();
      labels.follow("later", true);
      assert.equal(labels.history().isChangedSince("edit"), isSince, what);
      assert.equal(labels.history().isChangedSince("other"), false, what);
    }
  });

  test("what is added up is kept apart at a thread's first label too, and undoing what came before that is refused", () => {
    const DOCS = { kind: "project", workspace: "box", project: "docs" } as const;
    cover(DOCS, "tools");
    thread("one");
    labels.follow("add", true);
    now += INTERVAL;
    cover(DOCS, null);
    labels.follow("remove");
    now += MINUTE;
    thread("one", { project: "docs" });
    labels.follow();
    now += INTERVAL;
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(ownerAt("one", MONDAY), "billing");
    assert.ok(labels.history().changes({ workspace: "box", thread: "one" }).includes(MONDAY + HOUR + 2 * INTERVAL));
    assert.equal(labels.history().isChangedSince("remove"), true);
  });

  test("where a thread was first seen to be is where it always was, and nobody knew it before", () => {
    cover(WORKSPACE, "tools");
    cover(PROJECT, "storefront");
    labels.follow("add", true);
    labels.say("box", "one", { "work-type": "review" }, BY);
    now = MONDAY + DAY;
    thread("one");
    labels.follow();
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], ["storefront", "storefront"]);
    assert.equal(ownerAt("one", MONDAY, now), "tools", "a week that ended before that is settled by its workspace");
  });

  test("taking away a label that was never there says nothing", () => {
    thread("one");
    labels.follow();
    labels.say("box", "one", { owner: null }, BY);
    now = MONDAY + DAY;
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(ownerAt("one", MONDAY), "billing");
  });

  test("historyBefore orders an undo and a removal in the same second by sequence number", () => {
    const by = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
    store.join({ workspace: "box", name: "box", address: "http://box", clients: ["agents/box"], token: "t1", session: "{}" }, MONDAY);
    thread("one", { group: { id: "g", name: "Checkout" } });
    cover(PROJECT, "storefront");
    labels.follow("init", true);
    now = MONDAY + DAY;
    const replaced = store.changeSettings(new Map([["cover:g", "billing"]]), "edit-1");
    store.addChange({ id: "edit-1", action: "budget.edit", at: now, by, setsLimit: false, answer: {}, replaced });
    cover(GROUP, "billing");
    labels.follow("edit-1", true);
    // Undo edit-1 BEFORE removing box, both at the exact same second.
    assert.equal(store.putBack(store.change("edit-1")!, "undo-1", now), "ok");
    const removed = store.changeSettings(new Map<string, unknown>([["workspace:box:removed", { at: now, clients: ["agents/box"] }]]), "rem-1");
    store.addChange({ id: "rem-1", action: "workspace.remove", at: now, by, setsLimit: false, answer: {}, replaced: removed });
    const [rem] = store.removals();
    assert.equal(labels.historyBefore(rem!.number).at({ workspace: "box", thread: "one" }, MONDAY).owner, "storefront");
  });
});
