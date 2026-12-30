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
    const asked = [holds.ask(asking("claude", { waitsUntil: NOW + 1500, hookAskedAt: NOW - 100 })), holds.ask(asking("codex", { agent: "codex", quietSince: NOW - 500, waitsUntil: NOW + 1500, hookAskedAt: NOW - 100 }))];
    await Promise.all(asked);
    assert.deepEqual(sent.at(-1)!.map(({ quietSince, waitsUntil, hookAskedAt }) => [quietSince, waitsUntil, hookAskedAt]), [[null, NOW + 1500, null], [NOW - 500, NOW + 1500, null]]);
    // A gateway that lost them does not take Claude Code's up again, and Codex's only when it has been quiet.
    await holds.send();
    assert.deepEqual(sent.at(-1)!.map(({ quietSince, waitsUntil, hookAskedAt }) => [quietSince, waitsUntil, hookAskedAt]), [[null, 0, null], [NOW - 500, null, null]]);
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

suite("holds translated onto Xolotl's clock", () => {
  /** Independent clocks: Broam's wall clock, Broam's monotonic clock, and Xolotl's holds clock. */
  function harness(initialSkew: number) {
    let mono = 10_000;
    let xolotlClock = NOW + initialSkew;
    let cachedOffset: number | null = null;
    let supportsClock: boolean | undefined;
    let nextProbeDelay: readonly [number, number] = [0, 0];
    let nextHoldDelay: readonly [number, number] = [0, 0];
    let probeFails = 0;
    let holdFails = 0;
    let legacy = false;
    const calls: string[] = [];
    const puts: Hold[][] = [];
    let statusFor: (hold: Hold) => HoldStatus = () => "held";

    const advance = (ms: number): void => {
      mono += ms;
      xolotlClock += ms;
      mock.timers.tick(ms);
    };

    const gateway = {
      nowMonotonic: () => mono,
      clock: async (): Promise<number | null> => {
        calls.push("DELETE");
        const [reqMs, resMs] = nextProbeDelay;
        nextProbeDelay = [0, 0];
        if (reqMs > 0) advance(reqMs);
        if (probeFails > 0) {
          probeFails--;
          cachedOffset = null;
          supportsClock = undefined;
          throw new Error("probe failed");
        }
        const sampled = xolotlClock;
        if (resMs > 0) advance(resMs);
        if (legacy) {
          cachedOffset = null;
          supportsClock = false;
          return null;
        }
        cachedOffset = sampled - mono;
        supportsClock = true;
        return cachedOffset;
      },
      offset: async (): Promise<number | null> => {
        if (cachedOffset !== null) return cachedOffset;
        if (supportsClock === false) return null;
        return gateway.clock();
      },
      hold: async (set: readonly Hold[]): Promise<ReadonlyMap<string, HoldStatus>> => {
        calls.push(`PUT:${set.length}`);
        puts.push(set.map((one) => ({ ...one })));
        const [reqMs, resMs] = nextHoldDelay;
        nextHoldDelay = [0, 0];
        if (reqMs > 0) advance(reqMs);
        if (holdFails > 0) {
          holdFails--;
          cachedOffset = null;
          supportsClock = undefined;
          throw new Error("hold failed");
        }
        const sampled = xolotlClock;
        const result = new Map(set.map((one) => [one.id, statusFor(one)]));
        if (resMs > 0) advance(resMs);
        if (legacy) {
          cachedOffset = null;
          supportsClock = false;
        } else {
          cachedOffset = sampled - mono;
          supportsClock = true;
        }
        return result;
      },
    };

    return {
      gateway,
      calls,
      puts,
      advance,
      stepXolotl: (delta: number) => {
        xolotlClock += delta;
      },
      setProbeDelay: (reqMs: number, resMs: number) => {
        nextProbeDelay = [reqMs, resMs];
      },
      setHoldDelay: (reqMs: number, resMs: number) => {
        nextHoldDelay = [reqMs, resMs];
      },
      failProbes: (count: number) => {
        probeFails = count;
      },
      failHolds: (count: number) => {
        holdFails = count;
      },
      setLegacy: (value: boolean) => {
        legacy = value;
      },
      setStatus: (fn: (hold: Hold) => HoldStatus) => {
        statusFor = fn;
      },
      get monoNow() {
        return mono;
      },
      get xolotlNow() {
        return xolotlClock;
      },
      get offset() {
        return cachedOffset;
      },
    };
  }

  let store: TurnStore;
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
    store = new TurnStore(null);
  });
  afterEach(() => {
    mock.timers.reset();
    store.close();
  });

  for (const skew of [-25_000, 25_000]) {
    test(`probes with DELETE first and translates quietSince, waitsUntil and hookAskedAt when Xolotl's clock is ${skew > 0 ? "ahead" : "behind"} by 25 s`, async () => {
      const env = harness(skew);
      const holds = new Holds(store, env.gateway);

      // Idle send refreshes with DELETE, never an empty PUT.
      await holds.send();
      assert.deepEqual(env.calls, ["DELETE"]);

      // Step Broam's wall clock wildly backward by 40 s while monotonic clock stays steady: translation must ignore wall steps.
      mock.timers.setTime(NOW - 40_000);
      const monoNow = env.monoNow;
      const became = await holds.ask(asking("conv", { agent: "codex", quietSince: monoNow - 300, waitsUntil: monoNow + 1500, hookAskedAt: monoNow - 120 }));
      assert.equal(became, "held");
      assert.deepEqual(env.calls, ["DELETE", "PUT:1"]);
      const sentHold = env.puts[0]![0]!;
      assert.equal(sentHold.quietSince, env.xolotlNow - 300);
      assert.equal(sentHold.waitsUntil, env.xolotlNow + 1500);
      assert.equal(sentHold.hookAskedAt, env.xolotlNow - 120);

      // Once up, renewal keeps quietSince unchanged and drops waitsUntil and hookAskedAt.
      await holds.send();
      const renewed = env.puts[1]![0]!;
      assert.equal(renewed.quietSince, sentHold.quietSince);
      assert.equal(renewed.waitsUntil, null);
      assert.equal(renewed.hookAskedAt, null);
    });
  }

  test("backward wall-clock step between capturing monotonic times and placement moves neither translated times nor local expiry", async () => {
    const env = harness(25_000);
    const holds = new Holds(store, env.gateway);
    await holds.send();
    const capturedMono = env.monoNow;
    const expectedXolotl = env.xolotlNow;
    // Simulate a 10 s backward wall-clock step during an async T3 Code read before Holds.ask runs.
    mock.timers.setTime(NOW - 10_000);
    env.advance(100);
    const became = await holds.ask(asking("step-read", { agent: "codex", quietSince: capturedMono, waitsUntil: capturedMono + 1500, hookAskedAt: capturedMono + 500 }));
    assert.equal(became, "held");
    const sentHold = env.puts[0]![0]!;
    assert.equal(sentHold.quietSince, expectedXolotl);
    assert.equal(sentHold.waitsUntil, expectedXolotl + 1500);
    assert.equal(sentHold.hookAskedAt, expectedXolotl + 500);
  });

  test("never sends a timed hold without a clock reading, and re-probes with DELETE after a failed call", async () => {
    const env = harness(15_000);
    const holds = new Holds(store, env.gateway);
    env.failProbes(20);
    const monoNow = env.monoNow;
    const ask = holds.ask(asking("down", { waitsUntil: monoNow + 500, hookAskedAt: monoNow }));
    for (let i = 0; i < 6; i++) {
      env.advance(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await ask, "late");
    assert.equal(env.puts.length, 0, "no timed hold goes out without a reading");
    assert.ok(env.calls.every((call) => call === "DELETE"));

    // Once Xolotl answers, probe succeeds, hold stands; then a failed PUT clears the offset and the next send probes DELETE first.
    env.failProbes(0);
    const ok = await holds.ask(asking("up", { agent: "codex", quietSince: env.monoNow, waitsUntil: env.monoNow + 1500, hookAskedAt: env.monoNow }));
    assert.equal(ok, "held");
    const callsBeforeFail = env.calls.length;
    env.failHolds(1);
    await assert.rejects(holds.send());
    await holds.send();
    assert.deepEqual(env.calls.slice(callsBeforeFail), ["PUT:1", "DELETE", "PUT:1"]);
  });

  test("slow answers err early on the offset, and slow requests keep the offset safe", async () => {
    const env = harness(-12_000);
    const holds = new Holds(store, env.gateway);
    // 250 ms request transit, 300 ms response transit: offset must err 300 ms early.
    env.setProbeDelay(250, 300);
    await holds.send();
    const monoNow = env.monoNow;
    await holds.ask(asking("slow", { agent: "codex", quietSince: monoNow, waitsUntil: monoNow + 1500, hookAskedAt: monoNow - 50 }));
    const sentHold = env.puts[0]![0]!;
    assert.equal(sentHold.quietSince, env.xolotlNow - 300);
    assert.equal(sentHold.waitsUntil, env.xolotlNow + 1500 - 300);
    assert.equal(sentHold.hookAskedAt, env.xolotlNow - 50 - 300);
  });

  test("translates each time once, stores it in turns.db, and resends it unchanged after restart even when Xolotl jumps 10 s ahead", async () => {
    const env = harness(-5_000);
    const holds = new Holds(store, env.gateway);
    const monoNow = env.monoNow;
    assert.equal(await holds.ask(asking("codex-saved", { agent: "codex", quietSince: monoNow, waitsUntil: null })), "held");
    const savedQuiet = env.puts[0]![0]!.quietSince!;
    assert.equal(savedQuiet, env.xolotlNow);
    // Persisted in turns.db on Xolotl's clock.
    assert.equal(store.holds()[0]!.hold.quietSince, savedQuiet);

    // Simulate Xolotl restarting with its clock +10 s ahead AND Broam restarting from turns.db.
    env.stepXolotl(10_000);
    env.failHolds(1);
    await assert.rejects(holds.send());
    const afterRestart = new Holds(store, env.gateway);
    await afterRestart.send();
    // Resent hold keeps the exact original translated quietSince, never re-translated with the new +10 s offset.
    const resent = env.puts.at(-1)![0]!;
    assert.equal(resent.quietSince, savedQuiet);
    assert.equal(resent.waitsUntil, null);
    assert.equal(resent.hookAskedAt, null);

    // A new hold established after the restart uses the new offset.
    assert.equal(await afterRestart.ask(asking("fresh-after", { agent: "codex", quietSince: env.monoNow, waitsUntil: null })), "held");
    const freshSent = env.puts.at(-1)!.find(({ session }) => session === "fresh-after")!;
    assert.equal(freshSent.quietSince, env.xolotlNow);
    assert.equal(freshSent.quietSince! - savedQuiet, 10_000);
  });

  test("falls back cleanly to wall-clock times without hookAskedAt when Xolotl is older than 0.9.5", async () => {
    const env = harness(0);
    env.setLegacy(true);
    const holds = new Holds(store, env.gateway);
    const monoNow = env.monoNow;
    const wallNow = Date.now();
    assert.equal(await holds.ask(asking("old-gw", { agent: "codex", quietSince: monoNow - 200, waitsUntil: monoNow + 1500, hookAskedAt: monoNow - 50 })), "held");
    const sentHold = env.puts[0]![0]!;
    assert.equal(sentHold.quietSince, wallNow - 200);
    assert.equal(sentHold.waitsUntil, wallNow + 1500);
    assert.equal(sentHold.hookAskedAt, null);
  });
});
