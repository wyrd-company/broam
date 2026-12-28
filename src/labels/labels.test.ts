import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import type { Source } from "../interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, type Seconds } from "../pools/types.ts";
import { Store, type Thread } from "../store/store.ts";
import { Labels, sourceKey, sourceOf } from "./labels.ts";

const BY = { workspace: "box" };

suite("what threads are for", () => {
  let store: Store;
  let now: Seconds;
  let covers: Map<string, string>;
  let labels: Labels;
  beforeEach(() => {
    store = new Store(null);
    now = MONDAY + HOUR;
    covers = new Map();
    labels = new Labels(store, () => covers, () => now);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: [], token: "t", session: "{}" }, now);
  });
  const thread = (id: string, rest: Partial<Thread> = {}): boolean => store.saveThreads([{ workspace: "box", id, project: "shop", title: id, parent: null, group: null, latestRun: null, latestRunAt: null, ...rest }]);
  const cover = (source: Source, owner: string | null): void => void (owner === null ? covers.delete(sourceKey(source)) : covers.set(sourceKey(source), owner));
  const PROJECT = { kind: "project", workspace: "box", project: "shop" } as const;
  const WORKSPACE = { kind: "workspace", workspace: "box" } as const;
  const GROUP = { kind: "thread-group", "thread-group": "g" } as const;
  const owner = (id: string): unknown => Object.values(labels.labelOf("box", id).owner);
  /** What a thread was for in an interval. `end` is that of its pool's week when it is over. */
  const ownerAt = (id: string | null, at: Seconds, end: Seconds | null = null): string | null => labels.history().at({ workspace: "box", thread: id }, at, end).owner;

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
    assert.deepEqual([ownerAt("one", MONDAY - DAY, MONDAY), ownerAt("one", MONDAY), ownerAt("one", now), ownerAt(null, now)], ["storefront", "storefront", "storefront", null]);

    now = MONDAY + 2 * DAY + 2 * MINUTE;
    labels.say("box", "one", { owner: "billing" }, BY);
    labels.follow();
    const changed = MONDAY + 2 * DAY;
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", changed - INTERVAL), ownerAt("one", changed), ownerAt("one", now + DAY)], ["storefront", "storefront", "billing", "billing"]);
    assert.ok(labels.history().changes({ workspace: "box", thread: "one" }).includes(changed));

    // Another part that comes for the first time counts for everything as well.
    labels.say("box", "one", { "work-type": "review" }, BY);
    labels.follow();
    assert.deepEqual(labels.history().at({ workspace: "box", thread: "one" }, MONDAY, null), { owner: "storefront", "work-type": "review", operator: null });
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
    assert.deepEqual([ownerAt("one", MONDAY - INTERVAL, MONDAY), ownerAt("one", codex - INTERVAL, codex), ownerAt("one", codex)], ["storefront", "storefront", "billing"]);
    assert.equal(labels.history().at({ workspace: "box", thread: "one" }, MONDAY, null)["work-type"], "building");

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

  test("an undone change leaves what happened since at its own time, also what made no difference while the change stood", () => {
    const DOCS = { kind: "project", workspace: "box", project: "docs" } as const;
    cover(WORKSPACE, "tools");
    cover(PROJECT, "storefront");
    thread("one", { project: "docs" });
    labels.follow("first", true);
    now = MONDAY + DAY;
    // Storefront covers the other project too, and then the thread moves from there into the first.
    store.addChange({ id: "edit", action: "budget.edit", at: now, by: { issuer: "", subject: "", name: null }, setsLimit: false, answer: {}, replaced: [] });
    cover(DOCS, "storefront");
    labels.follow("edit", true);
    now = MONDAY + 2 * DAY;
    thread("one");
    labels.follow();
    assert.deepEqual([ownerAt("one", MONDAY), ownerAt("one", now)], ["storefront", "storefront"]);
    assert.ok(labels.history().changes({ workspace: "box", thread: "one" }).includes(now), "what it used before and after is added up apart");

    now += 5 * MINUTE;
    cover(DOCS, null);
    assert.ok(store.putBack(store.change("edit")!, "undo"));
    labels.follow();
    assert.deepEqual([MONDAY, MONDAY + 2 * DAY - INTERVAL, MONDAY + 2 * DAY, now].map((at) => ownerAt("one", at)), ["tools", "tools", "storefront", "storefront"]);
  });

  test("an own label that came while a budget covered the thread counts for everything once that budget is undone", () => {
    thread("one");
    labels.follow();
    now = MONDAY + DAY;
    store.addChange({ id: "add", action: "budget.add", at: now, by: { issuer: "", subject: "", name: null }, setsLimit: true, answer: {}, replaced: [] });
    cover(PROJECT, "storefront");
    labels.follow("add", true);
    now += MINUTE;
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(ownerAt("one", MONDAY), "storefront");
    cover(PROJECT, null);
    store.putBack(store.change("add")!, "undo");
    labels.follow();
    assert.equal(ownerAt("one", MONDAY), "billing");
  });

  test("taking away a label that was never there says nothing", () => {
    thread("one");
    labels.follow();
    labels.say("box", "one", { owner: null }, BY);
    now = MONDAY + DAY;
    labels.say("box", "one", { owner: "billing" }, BY);
    assert.equal(ownerAt("one", MONDAY), "billing");
  });
});
