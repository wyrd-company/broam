import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";

import type { HoldStatus } from "../sources/xolotl.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Holds } from "./holds.ts";
import type { Hold } from "./types.ts";

const NOW = Date.UTC(2027, 2, 5, 16);
const asking = (session: string, rest: Partial<Hold> = {}): Omit<Hold, "id" | "askedAt" | "isUp"> => ({ workspace: "env-1", thread: `thread of ${session}`, agent: "claude-code", session, clients: ["agents/box"], model: null, pool: "claude/7d", reason: "Checkout has used its 40% of Claude's week", reopensAt: NOW / 1000 + 3600, quietSince: null, waitsUntil: Date.now() + 2000, ...rest });

suite("the conversations on hold", () => {
  let store: TurnStore;
  let holds: Holds;
  /** What was sent, and what the gateway does with each request. */
  let sent: Hold[][];
  let answers: (() => Promise<Record<string, HoldStatus>>)[];
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const pass = async (milliseconds: number): Promise<void> => {
    for (let left = milliseconds; left > 0; left -= 100) {
      mock.timers.tick(Math.min(left, 100));
      await settled();
    }
  };
  const gateway = {
    hold: async (set: readonly Hold[]) => {
      sent.push([...set]);
      const said: Record<string, HoldStatus> = await (answers.shift() ?? (async () => ({})))();
      return new Map(set.map(({ id, session }) => [id, said[session] ?? ("held" as const)]));
    },
  };
  const down = async (): Promise<never> => Promise.reject(new Error("no answer"));

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    [store, sent, answers] = [new TurnStore(null), [], []];
    holds = new Holds(store, gateway);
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
    holds.tell("a", { reason: "Claude is down to its reserve, 10%", reopensAt: NOW / 1000 + 60 });
    const again = new Holds(store, gateway);
    await again.send();
    assert.deepEqual(sent.at(-1)!.map(({ id, reason, reopensAt }) => [id, reason, reopensAt]), [[sent[0]![0]!.id, "Claude is down to its reserve, 10%", NOW / 1000 + 60]]);
  });

  test("that Broam had asked for when it ended are not sent again, and can still have stood", async () => {
    answers.push(() => new Promise(() => undefined));
    void holds.ask(asking("a"));
    await settled();
    // It was written before it was sent.
    assert.deepEqual(store.holds().map(({ state }) => state), ["asked"]);
    await pass(20_000);
    const again = new Holds(store, gateway);
    assert.equal(await again.end("a"), true);
    assert.deepEqual([sent[1], store.holds()], [[], []]);
    // Whatever ran until Broam knew it to be gone can have been refused, and nothing after that.
    assert.deepEqual([store.holdsOf("env-1", "thread of a", Date.now()).length, store.holdsOf("env-1", "thread of a", Date.now() + 1).length], [1, 0]);
  });

  test("were asked for when that was done first, also when another turn is refused under the same one", async () => {
    await holds.ask(asking("a"));
    await pass(1000);
    await holds.ask(asking("a"));
    assert.deepEqual(store.holds().map(({ hold: { askedAt } }) => askedAt), [NOW]);
  });

  test("that Broam ended without an answer can still stand after a restart", async () => {
    await holds.ask(asking("a"));
    answers.push(down);
    assert.equal(await holds.end("a"), false);
    const again = new Holds(store, gateway);
    answers.push(down);
    assert.equal(await again.end("a"), false);
    assert.equal(await again.end("a"), true);
    assert.deepEqual(store.holds(), []);
    // The same goes for one that stood and that Broam ends before it has sent anything.
    await holds.ask(asking("b"));
    answers.push(down);
    const third = new Holds(store, gateway);
    assert.equal(await third.end("b"), false);
    assert.equal(third.has("env-1", "thread of b"), true);
  });
});
