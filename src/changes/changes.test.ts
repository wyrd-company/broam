import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

import { NOTHING } from "../../tests/running.ts";
import { MONDAY } from "../../tests/told.ts";
import { Refused } from "../budgets/budgets.ts";
import { DAY, MINUTE, type Seconds } from "../pools/types.ts";
import { Store, type Person } from "../store/store.ts";
import { Changes } from "./changes.ts";

const ANA: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const BEN: Person = { ...ANA, subject: "2", name: null };

suite("the changes that people make", () => {
  let store: Store;
  let now: Seconds;
  let isSound: boolean;
  let reset: Seconds | null;
  let changedSince: string | null;
  let changes: Changes;
  beforeEach(() => {
    store = new Store(null);
    now = MONDAY;
    isSound = true;
    reset = MONDAY + DAY;
    changedSince = null;
    changes = new Changes(store, { isSound: () => isSound, follow: () => undefined, nextReset: () => reset, isChangedSince: (change) => change === changedSince }, () => now);
  });
  const set = (id: string, settings: Record<string, unknown>): unknown => changes.make(id, "shares.save", ANA, () => ({ settings: new Map(Object.entries(settings)) }));
  const settings = (): unknown => Object.fromEntries(store.settings());
  const refusal = (undone: string): unknown => {
    try {
      changes.undo(`undo-${undone}-${now}`, undone, BEN);
    } catch (error) {
      if (error instanceof Refused) return [error.refusal.code, error.refusal.message];
      throw error;
    }
    return "it was put back";
  };

  test("a change is made once and kept with who made it, also when a newer one came in between", () => {
    const answer = set("one", { a: 1 });
    assert.deepEqual(answer, { "undo-until": "2027-03-01T09:10:00Z" });
    now += MINUTE;
    set("two", { a: 2 });
    assert.deepEqual(set("one", { a: 3 }), answer);
    assert.deepEqual(settings(), { a: 2 });
    const { action, at, by } = store.change("one")!;
    assert.deepEqual({ action, at, by }, { action: "shares.save", at: MONDAY, by: ANA });
  });

  test("a refused change leaves nothing behind, and is decided again when it comes again", () => {
    const refuse = (): never => { throw new Refused("share-too-large", "At most 5%"); };
    assert.throws(() => changes.make("one", "shares.save", ANA, () => { store.changeSettings(new Map([["a", 1]]), "one"); return refuse(); }), Refused);
    assert.deepEqual([settings(), store.change("one")], [{}, null]);
    set("one", { a: 1 });
    assert.deepEqual(settings(), { a: 1 });
  });

  test("undo puts back exactly what was there, and what a person took away too", () => {
    set("one", { a: 1, b: 1 });
    set("two", { a: null, b: 2, c: 3 });
    assert.deepEqual(settings(), { b: 2, c: 3 });
    assert.deepEqual(changes.undo("back", "two", BEN), { "undo-until": null });
    assert.deepEqual(settings(), { a: 1, b: 1 });
    assert.equal(store.change("back")!.by.subject, "2");
    assert.deepEqual(refusal("two"), ["cannot-undo", "This is put back already."]);
    // What came before is the newest again, so it can be put back as well.
    changes.undo("further", "one", ANA);
    assert.deepEqual(settings(), {});
  });

  test("undo is refused after a newer change of the same, also when that set the same value, and not after one of something else", () => {
    set("one", { a: 1 });
    set("two", { b: 1 });
    assert.equal(refusal("one"), "it was put back");
    set("three", { a: 1 });
    set("four", { a: 2 });
    set("five", { a: 1 });
    assert.deepEqual(refusal("three"), ["cannot-undo", "Something newer changed the same."]);
    assert.deepEqual(settings(), { a: 1, b: 1 });
  });

  test("undo is refused when what it puts back does not fit any more, and changes nothing", () => {
    set("one", { a: 1 });
    isSound = false;
    assert.deepEqual(refusal("one"), ["cannot-undo", "It does not fit any more. Something newer took what it would need."]);
    assert.deepEqual([settings(), store.change("one")!.undoneBy], [{ a: 1 }, null]);
  });

  test("undo is refused after ten minutes, for a change that has had its effect, and for one that nobody made", () => {
    set("one", { a: 1 });
    changes.make("label", "thread.label", ANA, () => ({}));
    assert.deepEqual(refusal("label"), ["cannot-undo", "This cannot be put back."]);
    assert.deepEqual(refusal("none"), ["not-found", "Broam knows no such change."]);
    now += 10 * MINUTE + 1;
    assert.deepEqual(refusal("one"), ["cannot-undo", "The ten minutes in which this can be put back are over."]);
    now = MONDAY;
    set("two", { a: 2 });
    now += 10 * MINUTE;
    assert.equal(refusal("two"), "it was put back");
  });

  const settle = (end: Seconds): void => store.settle({ provider: "codex", account: "codex-1", window: "7d" }, { period: { start: end - DAY, end, resetsAt: end + 6 * DAY, from: end - DAY, to: end, divided: 0, before: 0, outside: 0, workPerPercent: null, charges: [] }, isConfirmed: true, next: null, learned: null }, () => NOTHING);

  test("undo is refused once a week in which the change was made is over, and the change says so when it is made", () => {
    reset = MONDAY + 2 * MINUTE;
    assert.deepEqual(set("one", { a: 1 }), { "undo-until": "2027-03-01T09:02:00Z" });
    now += 2 * MINUTE;
    // Whatever is measured by then, as when the account is gone.
    reset = null;
    assert.deepEqual(refusal("one"), ["cannot-undo", "A week in which this was changed is over."]);
    assert.deepEqual(settings(), { a: 1 });
    // One that is made as the week begins is the new week's.
    assert.deepEqual(set("two", { a: 2 }), { "undo-until": "2027-03-01T09:12:00Z" });
    assert.equal(refusal("two"), "it was put back");
  });

  test("undo is refused once any week is settled that ended after the change, also when its reset came ahead of its date", () => {
    settle(MONDAY);
    set("one", { a: 1 });
    now += 2 * MINUTE;
    settle(now - MINUTE);
    assert.deepEqual(refusal("one"), ["cannot-undo", "A week in which this was changed is over."]);
  });

  test("undo is refused when a thread that the change covers was labelled or moved since", () => {
    set("one", { a: 1 });
    changedSince = "one";
    assert.deepEqual(refusal("one"), ["cannot-undo", "A thread that this covers was labelled or moved since."]);
    assert.deepEqual([settings(), store.change("one")!.undoneBy], [{ a: 1 }, null]);
  });
});
