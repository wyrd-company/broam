import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import type { Charge } from "../pools/measure.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import type { StoredOverride, WorkspaceRemoval } from "../store/store.ts";
import { activeOverridesOf, expiryOf, grantedUsd, isOverrideActiveInInterval, overrideUsedOn, overridesIn, removalOf } from "./overrides.ts";

const PERSON = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const override = (number: number, rest: Partial<StoredOverride> = {}): StoredOverride => ({
  number, id: `override-${number}`, changeId: `press-${number}`, workspace: "box", thread: "t1", provider: "claude", model: "claude-opus-5-6", amount: 3, at: MONDAY + 60, by: PERSON, withdrawnAt: null, withdrawnNumber: null,
  pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: MONDAY, until: MONDAY + WEEK, settledUsed: null }],
  usd: 30, expiresAt: MONDAY + 60 + WEEK, confirmsReservations: false, ...rest,
});
const charge = (thread: string, usd: number, interval: Seconds = MONDAY): Charge => ({ interval, workspace: "box", client: "box", session: thread, model: "claude-opus-5-6", work: usd, percent: usd });
const removal = (rest: Partial<WorkspaceRemoval> = {}): WorkspaceRemoval => ({ number: 10, change: "rem-1", workspace: "box", at: MONDAY + 2 * INTERVAL + 60, settledTo: null, undoneAt: null, undoneNumber: null, rejoinedAt: null, rejoinedNumber: null, ...rest });

suite("overrides", () => {
  test("hold for seven days, and for one without a limit", () => {
    assert.deepEqual([expiryOf(3, MONDAY), expiryOf("no-limit", MONDAY)], [MONDAY + WEEK, MONDAY + DAY]);
  });

  test("may pay what they were granted, which follows from capacity where nobody knew that then", () => {
    assert.deepEqual([grantedUsd(override(1), 1000), grantedUsd(override(1, { usd: null }), 1000), grantedUsd(override(1, { usd: null }), null), grantedUsd(override(1, { usd: null, amount: "no-limit" }), 1000)], [30, 30, Infinity, Infinity]);
  });

  test("pay from the interval in which they were granted to the one in which they end or are withdrawn", () => {
    const active = (one: StoredOverride): number[] => [0, 1, 2, 3, 4].filter((index) => isOverrideActiveInInterval(one, MONDAY + index * INTERVAL));
    const at = MONDAY + INTERVAL + 60;
    assert.deepEqual(active(override(1, { at })), [1, 2, 3, 4]);
    assert.deepEqual(active(override(1, { at, withdrawnAt: MONDAY + 3 * INTERVAL + 60 })), [1, 2, 3]);
    assert.deepEqual(active(override(1, { at, expiresAt: MONDAY + 3 * INTERVAL })), [1, 2]);
    assert.deepEqual(active(override(1, { at, withdrawnAt: at })), [], "withdrawn in the same second as granted");
    assert.deepEqual(active(override(1, { at, expiresAt: null })), [], "one that had ended before the update");
  });

  test("end with their workspace, and come back when its removal is undone", () => {
    const active = (one: StoredOverride, removals: readonly WorkspaceRemoval[]): number[] => [0, 1, 2, 3, 4].filter((index) => isOverrideActiveInInterval(one, MONDAY + index * INTERVAL, removals));
    assert.deepEqual(active(override(5), [removal()]), [0, 1, 2]);
    assert.deepEqual(active(override(5), [removal({ undoneAt: MONDAY + 4 * INTERVAL + 60, undoneNumber: 20 })]), [0, 1, 2, 4]);
    // What was granted after the workspace came back in the same second is not ended by that.
    const later = override(12, { at: MONDAY + 2 * INTERVAL + 60 });
    const rejoined = removal({ rejoinedAt: MONDAY + 2 * INTERVAL + 60, rejoinedNumber: 11 });
    assert.deepEqual([removalOf(override(5), [rejoined])?.change, removalOf(later, [rejoined])], ["rem-1", null]);
    assert.deepEqual(activeOverridesOf([override(5), later], new Map(), 1000, MONDAY + DAY, [rejoined]).map(({ id }) => id), ["override-12"]);
  });

  test("are open until their time, as long as something is left of them", () => {
    const open = (one: StoredOverride, paid: number, now = MONDAY + DAY) => activeOverridesOf([one], new Map([[one.id, paid]]), 1000, now).map(({ granted, left, until }) => [granted, left, until]);
    assert.deepEqual([open(override(1), 12), open(override(1), 30), open(override(1), 0, MONDAY + 60 + WEEK), open(override(1, { withdrawnAt: MONDAY + 70 }), 0), open(override(1, { amount: "no-limit", usd: null }), 999)], [[[30, 18, MONDAY + 60 + WEEK]], [], [], [], [[Infinity, Infinity, MONDAY + 60 + WEEK]]]);
  });

  test("of a thread and those that started it pay the nearest first, each up to what it has left", () => {
    const all = [override(1, { thread: "parent" }), override(2, { thread: "parent" }), override(3, { thread: "child" })];
    const left = new Map([["override-1", 15], ["override-2", 30], ["override-3", 10]]);
    const pay = (charges: readonly Charge[]) => overridesIn(charges, all, left, ({ session }) => ({ workspace: "box", thread: session }), (_, thread) => (thread === "child" ? ["child", "parent"] : [thread]), () => "a").map(({ allowance, percent }) => [allowance, percent]);
    assert.deepEqual(pay([charge("child", 35), charge("other", 20)]), [["override-3", 10], ["override-1", 15], ["override-2", 10]]);
    assert.deepEqual(pay([charge("child", 35)]), [["override-2", 20]], "what they paid is gone for the next");
  });

  test("say what they paid on one limit in percent, also once that week is settled", () => {
    const paid = [{ kind: "override" as const, allowance: "override-1", percent: 0.5 }, { kind: "override" as const, allowance: "override-2", percent: 2 }, { kind: "returning" as const, allowance: null, percent: 1 }];
    const [pool] = override(1).pools;
    assert.deepEqual([overrideUsedOn(override(1), pool!, () => paid), overrideUsedOn(override(1), { ...pool!, settledUsed: 0.8 }, () => [])], [0.5, 0.8]);
  });
});
