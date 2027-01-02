import assert from "node:assert/strict";
import { beforeEach, suite, test } from "node:test";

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
  let ended: Seconds;
  let changedSince: string | null;
  let changes: Changes;
  beforeEach(() => {
    store = new Store(null);
    now = MONDAY;
    isSound = true;
    reset = MONDAY + DAY;
    ended = MONDAY;
    changedSince = null;
    changes = new Changes(store, { problem: () => (isSound ? null : "It does not fit any more. Something newer took what it would need."), follow: () => undefined, mirror: () => undefined, nextReset: () => reset, lastWeekEnd: () => ended, isChangedSince: (change) => change === changedSince }, () => now);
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
    assert.equal(store.change("back")!.by!.subject, "2");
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

  test("undo is refused once any week has ended after the change, also when its reset came ahead of its date", () => {
    set("one", { a: 1 });
    now += 2 * MINUTE;
    ended = now - MINUTE;
    assert.deepEqual(refusal("one"), ["cannot-undo", "A week in which this was changed is over."]);
  });

  test("undo is refused when a thread that the change covers was labelled or moved since", () => {
    set("one", { a: 1 });
    changedSince = "one";
    assert.deepEqual(refusal("one"), ["cannot-undo", "A thread that this covers was labelled or moved since."]);
    assert.deepEqual([settings(), store.change("one")!.undoneBy], [{ a: 1 }, null]);
  });

  test("division revision checks inside the transaction after known change-id lookup, and rises on division saves and their undos alone", () => {
    assert.equal(store.divisionRevision(), 0);
    const first = changes.make("c1", "shares.save", ANA, () => ({ settings: new Map([["a", 1]]) }), 0);
    assert.equal(store.divisionRevision(), 1);
    // A second save at revision 1 raises it to 2.
    changes.make("c2", "shares.save", BEN, () => ({ settings: new Map([["a", 2]]) }), 1);
    assert.equal(store.divisionRevision(), 2);
    // A new press with stale revision 0 is refused and leaves settings and revision untouched.
    assert.throws(
      () => changes.make("c3", "shares.save", ANA, () => ({ settings: new Map([["a", 99]]) }), 0),
      (error: unknown) => error instanceof Refused && error.refusal.code === "division-changed",
    );
    assert.deepEqual([settings(), store.divisionRevision(), store.change("c3")], [{ a: 2 }, 2, null]);
    // A repeated press with known ID c1 and old revision 0 returns its first answer instead of refusing.
    assert.deepEqual(changes.make("c1", "shares.save", ANA, () => ({ settings: new Map([["a", 99]]) }), 0), first);
    assert.deepEqual([settings(), store.divisionRevision()], [{ a: 2 }, 2]);
    // A refused save at the current revision leaves revision untouched.
    assert.throws(() => changes.make("c4", "shares.save", ANA, () => { throw new Refused("share-too-large", "At most 5%"); }, 2), Refused);
    assert.equal(store.divisionRevision(), 2);
    // A non-division change (like thread.label or override) does not raise revision.
    changes.make("label-1", "thread.label", ANA, () => ({}));
    assert.equal(store.divisionRevision(), 2);
    // Undoing a division change raises revision without naming one.
    changes.undo("undo-c2", "c2", BEN);
    assert.equal(store.divisionRevision(), 3);
    assert.deepEqual(settings(), { a: 1 });
  });

  test("post-commit answer fields from `after` are stored, returned on replay, and skipped on replay or refusal", () => {
    let calls = 0;
    const after = (revises: boolean) => {
      calls += 1;
      return revises ? { rev: store.divisionRevision() } : undefined;
    };
    const first = changes.make("c1", "shares.save", ANA, () => ({ settings: new Map([["a", 1]]) }), 0, after);
    assert.deepEqual(first, { "undo-until": "2027-03-01T09:10:00Z", rev: 1 });
    assert.equal(calls, 1);
    assert.deepEqual(store.change("c1")!.answer, first);

    const second = changes.make("c2", "shares.save", BEN, () => ({ settings: new Map([["a", 2]]) }), 1, after);
    assert.deepEqual(second, { "undo-until": "2027-03-01T09:10:00Z", rev: 2 });
    assert.equal(calls, 2);

    // Replaying c1 returns its stored first answer without calling after again.
    assert.deepEqual(changes.make("c1", "shares.save", ANA, () => ({ settings: new Map([["a", 99]]) }), 0, after), first);
    assert.equal(calls, 2);

    // A refused call does not invoke after.
    assert.throws(() => changes.make("c3", "shares.save", ANA, () => ({ settings: new Map([["a", 99]]) }), 0, after), Refused);
    assert.equal(calls, 2);

    // Undo of a revising change calls after with revises=true and persists its result.
    const undone = changes.undo("u2", "c2", BEN, after);
    assert.deepEqual(undone, { "undo-until": null, rev: 3 });
    assert.equal(calls, 3);
    assert.deepEqual(store.change("u2")!.answer, undone);

    // Non-revising change gets revises=false and omits extra fields.
    const nonRev = changes.make("lbl", "thread.label", ANA, () => ({}), undefined, after);
    assert.deepEqual(nonRev, { "undo-until": null });
    assert.equal(calls, 4);
  });
});
