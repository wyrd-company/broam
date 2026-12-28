import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";

import type { HoldStatus } from "../sources/xolotl.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Holds } from "./holds.ts";
import type { Hold, Refusal } from "./types.ts";

const NOW = Date.UTC(2027, 2, 5, 16);
const asking = (session: string, rest: Partial<Hold> = {}): Omit<Hold, "id" | "told" | "askedAt" | "isUp"> => ({ workspace: "env-1", thread: `thread of ${session}`, run: { id: `run of ${session}`, began: NOW }, agent: "claude-code", session, clients: ["agents/box"], model: null, reason: "Checkout has used its 40% of Claude's week", reopensAt: NOW / 1000 + 3600, quietSince: null, waitsUntil: Date.now() + 2000, ...rest });

suite("the conversations on hold", () => {
  let store: TurnStore;
  let holds: Holds;
  /** What was sent, and what the gateway does with each request. */
  let sent: Hold[][];
  let after: number[];
  let answers: (() => Promise<Record<string, HoldStatus>>)[];
  let refusals: Refusal[];
  const told: string[] = [];
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const pass = async (milliseconds: number): Promise<void> => {
    for (let left = milliseconds; left > 0; left -= 100) {
      mock.timers.tick(Math.min(left, 100));
      await settled();
    }
  };
  const gateway = {
    hold: async (set: readonly Hold[], since: number) => {
      sent.push([...set]);
      after.push(since);
      const said: Record<string, HoldStatus> = await (answers.shift() ?? (async () => ({})))();
      return { settled: new Map(set.map(({ id, session }) => [id, said[session] ?? ("held" as const)])), refusals: refusals.filter(({ id }) => id > since) };
    },
  };
  const down = async (): Promise<never> => Promise.reject(new Error("no answer"));

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    [store, sent, after, answers, refusals] = [new TurnStore(null), [], [], [], []];
    told.length = 0;
    holds = new Holds(store, gateway, (some) => told.push(...some.map(({ id }) => String(id))));
  });
  afterEach(() => {
    mock.timers.reset();
    store.close();
  });

  test("go out one request at a time, and whoever asks meanwhile goes with the next one", async () => {
    const first = Promise.withResolvers<Record<string, HoldStatus>>();
    answers.push(() => first.promise);
    const asked = ["a", "b", "c"].map((session) => holds.ask(asking(session)));
    await settled();
    assert.deepEqual(sent.map((set) => set.map(({ session }) => session)), [["a", "b", "c"]]);
    const later = holds.ask(asking("d"));
    await settled();
    assert.equal(sent.length, 1);
    first.resolve({ b: "busy", c: "late" });
    assert.deepEqual(await Promise.all(asked), ["held", "busy", "late"]);
    assert.equal(await later, "held");
    assert.deepEqual(sent[1]!.map(({ session }) => session), ["a", "d"], "what the gateway has rejected is never sent again");
    assert.deepEqual(holds.all().map(({ session, isUp }) => [session, isUp]), [["a", true], ["d", true]]);
  });

  test("keep their ID while they stand, and get another one after they were rejected", async () => {
    answers.push(async () => ({ a: "busy" }));
    assert.equal(await holds.ask(asking("a")), "busy");
    assert.equal(await holds.ask(asking("a")), "held");
    assert.equal(await holds.ask(asking("a", { reopensAt: NOW / 1000 + 7200 })), "held");
    const ids = sent.map(([hold]) => hold!.id);
    assert.notEqual(ids[0], ids[1]);
    assert.equal(ids[1], ids[2]);
  });

  test("carry the time their hook waits until, and that nobody waits any more once they are up", async () => {
    const asked = [holds.ask(asking("claude", { waitsUntil: NOW + 1500 })), holds.ask(asking("codex", { agent: "codex", quietSince: NOW - 500, waitsUntil: NOW + 1500 }))];
    await Promise.all(asked);
    assert.deepEqual(sent.at(-1)!.map(({ quietSince, waitsUntil }) => [quietSince, waitsUntil]), [[null, NOW + 1500], [NOW - 500, NOW + 1500]]);
    // A gateway that lost them does not take Claude Code's up again, and Codex's only when it has been quiet.
    await holds.send();
    assert.deepEqual(sent.at(-1)!.map(({ quietSince, waitsUntil }) => [quietSince, waitsUntil]), [[null, NOW], [NOW - 500, null]]);
  });

  test("are sent again after a failure while the hook waits, and settle later when it does not any more", async () => {
    answers.push(down, down);
    const soon = holds.ask(asking("a", { waitsUntil: NOW + 2000 }));
    await pass(400);
    assert.equal(await soon, "held");
    assert.equal(sent.length, 3);

    answers.push(...Array.from({ length: 20 }, () => down));
    const late = holds.ask(asking("b", { waitsUntil: NOW + 2400 }));
    await pass(3000);
    const tries = sent.length;
    await pass(3000);
    assert.equal(sent.length, tries, "nobody waits for it, so it goes with the usual set");
    answers.length = 0;
    // The gateway can have taken it up, although its answer was lost. The set that asks again says so.
    answers.push(async () => ({ b: "late" }));
    await holds.send();
    assert.equal(await late, "late");
  });

  test("that the gateway took up after the hook went are taken off at once", async () => {
    const slow = Promise.withResolvers<Record<string, HoldStatus>>();
    answers.push(() => slow.promise);
    const asked = holds.ask(asking("a", { waitsUntil: NOW + 1000 }));
    await pass(1000);
    slow.resolve({ a: "held" });
    assert.equal(await asked, "late");
    await settled();
    assert.deepEqual([sent.length, sent[1], holds.all()], [2, [], []]);
    // One that was up by then stays, whatever became of its hook.
    await holds.ask(asking("b", { waitsUntil: Date.now() + 1000 }));
    await pass(5000);
    await holds.send();
    assert.deepEqual(holds.all().map(({ session, isUp }) => [session, isUp]), [["b", true]]);
  });

  test("have ended once the gateway says so, or 15 seconds after it was last told of them", async () => {
    await holds.ask(asking("a"));
    assert.equal(await holds.end("a"), true);
    assert.deepEqual(sent.at(-1), []);
    await holds.ask(asking("b"));
    answers.push(down, down, down);
    assert.equal(await holds.end("b"), false);
    await pass(14_900);
    assert.equal(await holds.end("b"), false);
    await pass(200);
    assert.equal(await holds.end("b"), true);
    assert.equal(await holds.end("never held"), true);
    assert.equal(sent.length, 5, "nothing is sent for one that is not there");
  });

  test("leave nobody waiting when Broam stops", async () => {
    answers.push(...Array.from({ length: 20 }, () => down));
    const asked = holds.ask(asking("a", { quietSince: NOW, waitsUntil: null }));
    await pass(1000);
    holds.stop();
    assert.equal(await asked, "late");
    assert.equal(await holds.ask(asking("b")), "late");
  });

  test("tell what is so now with the next set, and are there again after a restart", async () => {
    await holds.ask(asking("a"));
    holds.tell("a", "Claude is down to its reserve, 10%", NOW / 1000 + 60);
    const again = new Holds(store, gateway, () => undefined);
    await again.send();
    assert.deepEqual(sent.at(-1)!.map(({ id, reason, reopensAt }) => [id, reason, reopensAt]), [[sent[0]![0]!.id, "Claude is down to its reserve, 10%", NOW / 1000 + 60]]);
    // What a conversation was told before is still known, for a report that comes late.
    assert.deepEqual(store.holdsOf("env-1", "thread of a", NOW)[0]!.told, [NOW / 1000 + 3600, NOW / 1000 + 60]);
  });

  test("that Broam had asked for when it ended are not sent again, and what they refused is known with their run", async () => {
    answers.push(() => new Promise(() => undefined));
    void holds.ask(asking("a"));
    await settled();
    const [{ id }] = sent[0] as [Hold];
    // It was written before it was sent.
    assert.deepEqual([store.holds().map(({ state }) => state), store.hold(id)?.run?.id], [["asked"], "run of a"]);
    await pass(20_000);
    refusals = [{ id: 1, hold: id, at: NOW + 500 }];
    const again = new Holds(store, gateway, (some) => told.push(...some.map((one) => `${one.hold === id}`)));
    assert.equal(await again.end("a"), true);
    assert.deepEqual([sent[1], told, store.holds()], [[], ["true"], []]);
    assert.deepEqual(store.openRefusals("env-1", "thread of a").length, 1);
  });

  test("that Broam ended without an answer can still stand after a restart", async () => {
    await holds.ask(asking("a"));
    answers.push(down);
    assert.equal(await holds.end("a"), false);
    const again = new Holds(store, gateway, () => undefined);
    answers.push(down);
    assert.equal(await again.end("a"), false);
    assert.equal(await again.end("a"), true);
    assert.deepEqual(store.holds(), []);
    // The same goes for one that stood and that Broam ends before it has sent anything.
    await holds.ask(asking("b"));
    answers.push(down);
    const third = new Holds(store, gateway, () => undefined);
    assert.equal(await third.end("b"), false);
    assert.equal(third.has("env-1", "thread of b"), true);
  });

  test("bring each refusal once, also after a restart, and before anybody knows that they are gone", async () => {
    await holds.ask(asking("a"));
    const [{ id }] = holds.all() as [Hold];
    refusals = [{ id: 7, hold: id, at: NOW }, { id: 9, hold: id, at: NOW + 1 }];
    const before: number[] = [];
    await holds.end("a").then(() => before.push(told.length));
    await holds.send();
    await new Holds(store, gateway, (some) => told.push(...some.map((one) => String(one.id)))).send();
    assert.deepEqual([told, after, before], [["7", "9"], [0, 0, 9, 9], [2]]);
  });
});
