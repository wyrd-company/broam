import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";

import type { CodingAgent } from "../interface/http-api.generated.ts";
import { sessionDigest } from "../sources/sessions.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Asking } from "./asking.ts";
import type { RunRead, ThreadRead, ThreadSeen } from "./types.ts";

const NOW = Date.UTC(2027, 2, 1, 9);
const SECOND = 1000;
const AGENTS: Record<string, CodingAgent> = { claudeAgent: "claude-code", codex: "codex" };

suite("a run", () => {
  let store: TurnStore;
  let asking: Asking;
  let runs: RunRead[];
  let reads: number;

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    [store, runs, reads] = [new TurnStore(null), [], 0];
    asking = new Asking({
      store,
      server: () => ({ agentOf: (instance) => AGENTS[instance] ?? null, instances: [{ instance: "claudeAgent", name: "Claude", provider: "claude" }] }),
      read: async () => (reads++, { runsAfter: (time: number) => runs.filter(({ startedAt }) => startedAt !== null && startedAt > time) }) as unknown as ThreadRead,
    });
    asking.follow("box");
    mock.timers.tick(SECOND);
  });
  afterEach(() => {
    mock.timers.reset();
    store.close();
  });

  const run = (rest: Partial<RunRead> = {}): RunRead => ({ id: `run-${runs.length}`, isOver: false, askedAt: Date.now(), startedAt: Date.now(), endedAt: null, limit: null, instance: "claudeAgent", model: "m", conversation: "c", message: "m", isWake: false, isPrompt: true, hasWorked: true, canResume: true, ...rest });
  const judge = async (one = runs.at(-1)!, instance = "claudeAgent"): Promise<void> => asking.judge({ workspace: "box", id: "one", model: { instance, model: "m" }, active: one.isOver ? null : one.id, latest: one } as unknown as ThreadSeen);
  const asks = (instance: string | null = null): void => asking.asked("box", sessionDigest("claude-code", "c"), instance, Date.now());
  const state = (): unknown[] => asking.of("box").map(({ state, unasked, since }) => [state, unasked, since])[0]!;
  const over = (one: RunRead): RunRead => ({ ...one, isOver: true, endedAt: Date.now() });

  test("counts once it has been going for a minute, and only once", async () => {
    runs = [run()];
    mock.timers.tick(59 * SECOND);
    await judge();
    assert.deepEqual([state(), reads], [["waiting", 0, null], 0]);
    mock.timers.tick(SECOND);
    await judge();
    assert.deepEqual(state(), ["not-asking", 1, NOW / 1000 + 1]);
    await judge();
    runs = [over(runs[0]!)];
    await judge();
    assert.deepEqual([state(), reads], [["not-asking", 1, NOW / 1000 + 1], 1]);
  });

  test("counts at once when its hook asks and its thread is known, and otherwise when it is over", async () => {
    runs = [run()];
    asks("claudeAgent");
    assert.deepEqual(state(), ["holding", 0, null]);
    asking.forget("box");
    assert.deepEqual(state(), ["waiting", 0, null]);
    runs = [run()];
    asks();
    assert.deepEqual(state(), ["waiting", 0, null]);
    runs = [over(runs[0]!)];
    await judge();
    assert.deepEqual(state(), ["holding", 0, null]);
  });

  test("that another one hid is counted with it, each by its own question", async () => {
    const begun = run();
    asks();
    mock.timers.tick(10);
    const first = over(begun);
    mock.timers.tick(1);
    const second = run();
    mock.timers.tick(500);
    runs = [first, over(second)];
    await judge();
    assert.deepEqual(state(), ["not-asking", 1, Math.floor(second.startedAt! / 1000)]);
    // The first of two that did not ask says since when.
    mock.timers.tick(5 * SECOND);
    const [third, fourth] = [over(run()), over(run({ startedAt: Date.now() + 1 }))];
    runs.push(third, fourth);
    await judge();
    assert.deepEqual(state(), ["not-asking", 3, Math.floor(second.startedAt! / 1000)]);
  });

  test("is judged by the questions of its own time alone, also when others came since", async () => {
    const begun = run();
    asks();
    mock.timers.tick(SECOND);
    const first = over(begun);
    mock.timers.tick(SECOND);
    // What woke the thread asks without a run that carries a message, and another turn has just begun.
    asks();
    mock.timers.tick(SECOND);
    const later = run();
    runs = [first, later];
    await judge(first);
    assert.deepEqual(state(), ["holding", 0, null], "the later one is not looked at yet");
    asking.forget("box");
    mock.timers.tick(61 * SECOND);
    asks();
    runs = [first, { ...later, isOver: true, endedAt: Date.now() - SECOND }];
    await judge();
    assert.equal(state()[0], "not-asking", "a question after its end is not its own");
  });

  test("changes nothing when it runs no hook, never began, or can have begun while Broam was away", async () => {
    asks("claudeAgent");
    for (const rest of [{ isPrompt: false }, { conversation: null }, { hasWorked: false }, { askedAt: NOW - 1 }, { instance: "cursor" }]) {
      mock.timers.tick(10 * SECOND);
      runs = [over(run(rest))];
      await judge();
    }
    const before = reads;
    runs = [over(run({ startedAt: null }))];
    await judge();
    await judge(over(run()), "cursor");
    assert.equal(reads, before, "nothing is read for these");
    assert.deepEqual(state(), ["holding", 0, null]);
    // One that its provider refused has begun.
    mock.timers.tick(10 * SECOND);
    runs = [over(run({ hasWorked: false, limit: { message: "", resetsAt: null } }))];
    await judge();
    assert.equal(state()[0], "not-asking");
  });

  test("that began before the latest one that counts changes nothing", async () => {
    const long = run();
    mock.timers.tick(30 * SECOND);
    asks("claudeAgent");
    mock.timers.tick(30 * SECOND);
    runs = [{ ...long, conversation: "another" }];
    await judge();
    assert.deepEqual(state(), ["holding", 0, null]);
  });
});
