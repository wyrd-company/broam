import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";

import { DAY, HOUR, MINUTE, WEEK } from "../src/pools/types.ts";
import { Store } from "../src/store/store.ts";
import { Serving } from "./serving.ts";
import { at } from "./standing.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const pool = "claude/7d";
const expect = (offset: number | null, id = pool) => ({ pool: id, at: offset === null ? null : at(offset) });

suite("what a person can say of a reset", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());
  const pacing = async () => (await broam.person("budgets", {})).pacing;
  const claude = async () => (await pacing()).find(({ pool: id }) => id === pool)!;
  const refused = async (...resets: ReturnType<typeof expect>[]) => (await broam.asked("expected-reset.set", { "change-id": randomUUID(), resets })).refused?.code;
  const undoRefused = async (undo: string) => (await broam.asked("change.undo", { "change-id": randomUUID(), undo })).refused?.code;
  const set = (offset: number | null, id = randomUUID(), poolId = pool) => broam.change("expected-reset.set", { resets: [expect(offset, poolId)] }, id);
  const advance = async (offset: number) => {
    broam.clock.now = MONDAY + offset;
    await broam.broam.look();
  };

  test("an earlier plan moves the lines and forecast, leaves the week and reserve alone, and is editable and undoable", async () => {
    await broam.thread("build");
    await broam.work(MONDAY + 2 * DAY, { build: 0.25 });
    const before = await broam.person("budgets", {});
    const id = randomUUID();
    const edit = randomUUID();
    const result = await set(3 * DAY, id);
    const after = await broam.person("budgets", {});
    const one = after.pacing[0]!;
    assert.deepEqual(one["expected-reset"], { pool, by: "Ana Lee", state: "expected", at: at(3 * DAY) });
    assert.deepEqual([one["resets-at"], one["plan-until"]], [at(WEEK), at(3 * DAY)]);
    assert.ok(one["elapsed-pct"]! > before.pacing[0]!["elapsed-pct"]!);
    assert.deepEqual([one["used-pct"], after["division-revision"]], [before.pacing[0]!["used-pct"], before["division-revision"]]);
    await set(4 * DAY, edit);
    assert.deepEqual(await set(3 * DAY, id), result);
    assert.equal((await claude())["plan-until"], at(4 * DAY));
    assert.equal(await undoRefused(id), "cannot-undo");
    await broam.restart();
    await broam.change("change.undo", { undo: edit });
    assert.deepEqual(await pacing(), after.pacing);
    const removal = randomUUID();
    await set(null, removal);
    assert.deepEqual(await pacing(), before.pacing);
    await broam.change("change.undo", { undo: removal });
    assert.deepEqual(await pacing(), after.pacing);
    await broam.change("change.undo", { undo: id });
    assert.deepEqual(await pacing(), before.pacing);
  });

  test("nothing changes on a bad time or repeated limit, and undo cannot put back a time that is over", async () => {
    await broam.work(MONDAY + HOUR, {});
    for (const offset of [0, HOUR, WEEK, WEEK + DAY]) assert.equal(await refused(expect(offset)), "time-not-possible");
    assert.equal(await refused(expect(DAY), expect(DAY + HOUR)), "invalid-call");
    assert.equal(await refused(expect(DAY), expect(DAY, "claude/5h")), "not-found");
    assert.equal(await refused(expect(null)), "not-found");
    await set(HOUR + MINUTE);
    const id = randomUUID();
    assert.equal((await set(DAY, id))["undo-until"], at(HOUR + MINUTE));
    await advance(HOUR + MINUTE);
    assert.equal(await undoRefused(id), "cannot-undo");
    assert.equal((await claude())["plan-until"], at(DAY));
  });

  test("the missed notice needs an accepted reading after two hours, survives a restart and goes when the reset comes", async () => {
    await broam.thread("build");
    await broam.work(MONDAY + 2 * DAY, { build: 0.25 });
    const time = 2 * DAY + HOUR;
    await set(time);
    await advance(time + 70 * MINUTE);
    const due = await claude();
    assert.deepEqual([due["expected-reset"]!.state, due["hours-to-reset"]], ["due", 0]);
    const deadline = time + 2 * HOUR;
    await advance(deadline);
    const unknown = await claude();
    assert.deepEqual([unknown["expected-reset"]!.state, unknown["plan-until"]], ["unknown", at(WEEK)]);
    broam.read(12, MONDAY + deadline);
    await advance(deadline);
    assert.equal((await claude())["expected-reset"]!.state, "missed");
    await broam.restart();
    assert.equal((await claude())["expected-reset"]!.state, "missed");
    const store = new Store(broam.dataDir(), "read");
    try {
      assert.equal(store.expectedResets().get(pool)?.missedAt, MONDAY + deadline);
      const reset = MONDAY + time + 3 * HOUR;
      broam.xolotl.reads.push({ provider: "claude", at: reset, windows: [{ name: "7d", used: 0, resetsAt: reset + WEEK, length: WEEK }] });
      await advance(reset - MONDAY);
      const fresh = await claude();
      assert.deepEqual([fresh["expected-reset"], fresh["used-pct"], store.expectedResets().size], [null, 0, 0]);
    } finally {
      store.close();
    }
  });

  test("removing a missed entry cannot be undone, and a late first use never brings an unused one back", async () => {
    broam.read(10, MONDAY);
    await advance(HOUR);
    await set(2 * HOUR);
    broam.read(10, MONDAY + 4 * HOUR);
    await advance(4 * HOUR);
    const removal = randomUUID();
    assert.equal((await set(null, removal))["undo-until"], null);
    assert.equal(await undoRefused(removal), "cannot-undo");
    broam.read(0, MONDAY + WEEK);
    await advance(WEEK + HOUR);
    await set(WEEK + 2 * HOUR);
    broam.read(0, MONDAY + WEEK + 4 * HOUR);
    await advance(WEEK + 4 * HOUR);
    assert.equal((await claude())["expected-reset"], null);
    broam.read(8, MONDAY + WEEK + 5 * HOUR);
    await advance(WEEK + 5 * HOUR);
    assert.equal((await claude())["expected-reset"], null);
  });

  test("catching up past the first use still sees that nothing was used at the deadline", async () => {
    broam.read(0, MONDAY);
    await advance(MINUTE);
    await set(HOUR);
    broam.read(0, MONDAY + 3 * HOUR);
    const first = MONDAY + 4 * HOUR;
    broam.xolotl.reads.push({ provider: "claude", at: first, windows: [{ name: "7d", used: 1, resetsAt: first + WEEK, length: WEEK }] });
    await advance(4 * HOUR);
    const one = await claude();
    assert.deepEqual([one["began-at"], one["used-pct"], one["expected-reset"]], [at(4 * HOUR), 1, null]);
  });

  test("a stale reading cannot prove a miss, and a Fable claim that lowers both weeks ends both entries", async () => {
    const family = "claude/7d-fable";
    const read = (offset: number, used: number, resetsAt: number) => broam.xolotl.reads.push({ provider: "claude", at: MONDAY + offset, windows: ["7d", "7d-fable"].map((name) => ({ name, used, resetsAt: MONDAY + resetsAt, length: WEEK })) });
    read(0, 20, WEEK);
    await advance(MINUTE);
    await set(HOUR, randomUUID(), pool);
    await set(2 * HOUR, randomUUID(), family);
    read(4 * HOUR, 20, WEEK - DAY);
    await advance(4 * HOUR);
    assert.deepEqual((await pacing()).map((one) => one["expected-reset"]?.state), ["unknown", "unknown"]);
    read(5 * HOUR, 0, WEEK);
    await advance(5 * HOUR);
    assert.deepEqual((await pacing()).map((one) => [one["used-pct"], one["expected-reset"]]), [[0, null], [0, null]]);
  });

  test("both Antigravity allowances can change and undo independently", async () => {
    const [other, gemini] = ["antigravity/3p-weekly", "antigravity/gemini-weekly"] as const;
    const limits = (begun: boolean) => broam.box.setLimits({ readAt: broam.clock.now, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 10, resetsAt: MONDAY + WEEK }, { id: "3p-weekly", minutes: WEEK / MINUTE, used: 0, ...(begun && { resetsAt: MONDAY + WEEK }) }] });
    limits(false);
    await until(async () => (await broam.broam.look(), (await pacing()).length === 2));
    assert.equal(await refused(expect(DAY, gemini), expect(DAY, other)), "time-not-possible");
    const plans = async () => (await pacing()).map((one) => one["expected-reset"]?.at ?? null);
    assert.deepEqual(await plans(), [null, null]);
    broam.clock.now += MINUTE;
    limits(true);
    await until(async () => (await broam.broam.look(), (await pacing()).every((p) => p["began-at"] !== null)));
    await set(DAY, randomUUID(), gemini);
    assert.deepEqual(await plans(), [at(DAY), null]);
    const id = randomUUID();
    await set(2 * DAY, id, gemini);
    await set(DAY, randomUUID(), other);
    assert.deepEqual(await plans(), [at(2 * DAY), at(DAY)]);
    await broam.change("change.undo", { undo: id });
    assert.deepEqual(await plans(), [at(DAY), at(DAY)]);
  });
});
