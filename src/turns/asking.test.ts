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
      read: async () => (reads++, { runsAfter: (time: number) => runs.filter(({ began }) => began > time) }) as unknown as ThreadRead,
    });
  });
  afterEach(() => {
    mock.timers.reset();
    store.close();
  });

  /** T3 Code's clock is an hour ahead. */
  const AHEAD = 3_600_000;
  const begins = (rest: Partial<RunRead> = {}): RunRead => {
    const run = { id: `run-${Date.now()}`, isOver: false, askedAt: Date.now() + AHEAD, began: Date.now() + AHEAD, endedAt: null, limit: null, isFailed: false, isStopped: false, instance: "claudeAgent", model: "m", conversation: "c", message: "m", isWake: false, isPrompt: true, continues: null, hasWorked: true, canResume: true, ...rest };
    runs.push(run);
    asking.saw(shown(run));
    return run;
  };
  const shown = (one: RunRead, instance = "claudeAgent"): ThreadSeen => ({ workspace: "box", id: "one", model: { instance, model: "m" }, active: one.isOver ? null : one.id, latest: one }) as unknown as ThreadSeen;
  const over = (one: RunRead): RunRead => (runs[runs.indexOf(one)] = { ...one, isOver: true, endedAt: Date.now() + AHEAD });
  const asks = (instance: string | null = null, conversation = "c"): void => asking.asked("box", sessionDigest("claude-code", conversation), instance, Date.now());
  const state = (): unknown[] => asking.of("box").map(({ state, unasked, since }) => [state, unasked, since])[0]!;

  test("counts once it has been going for a minute, and only once", async () => {
    const run = begins();
    mock.timers.tick(59 * SECOND);
    await asking.judge(shown(run));
    assert.deepEqual([state(), reads], [["waiting", 0, null], 0]);
    mock.timers.tick(SECOND);
    await asking.judge(shown(run));
    assert.deepEqual(state(), ["not-asking", 1, NOW / 1000]);
    asking.saw(shown(run));
    await asking.judge(shown(run));
    await asking.judge(shown(over(run)));
    assert.deepEqual([state(), reads], [["not-asking", 1, NOW / 1000], 1]);
  });

  test("counts at once when its hook asks and its thread is known, and otherwise when it is over", async () => {
    asks("claudeAgent");
    assert.deepEqual(state(), ["holding", 0, null]);
    asking.forget("box");
    assert.deepEqual(state(), ["waiting", 0, null]);
    mock.timers.tick(10 * SECOND);
    // Its hook can be a little sooner here than T3 Code's report of the run.
    asks();
    mock.timers.tick(200);
    const run = begins();
    assert.deepEqual(state(), ["waiting", 0, null]);
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(run)));
    assert.deepEqual(state(), ["holding", 0, null]);
  });

  test("that another one hid is counted with it, each by its own question", async () => {
    const first = begins();
    mock.timers.tick(5);
    asks();
    mock.timers.tick(300);
    over(first);
    const second = begins();
    const since = Date.now();
    mock.timers.tick(500);
    await asking.judge(shown(over(second)));
    assert.deepEqual(state(), ["not-asking", 1, Math.floor(since / 1000)]);
    // The first of two that did not ask says since when.
    mock.timers.tick(5 * SECOND);
    over(begins());
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(begins())));
    assert.deepEqual(state(), ["not-asking", 3, Math.floor(since / 1000)]);
  });

  test("is judged by the questions of its own time alone", async () => {
    // One from long before, for a run that nobody saw.
    asks();
    mock.timers.tick(5 * SECOND);
    const first = begins();
    mock.timers.tick(2 * SECOND);
    over(first);
    const later = begins();
    mock.timers.tick(SECOND);
    asks();
    await asking.judge(shown(runs[0]!));
    assert.equal(state()[0], "not-asking", "what was asked since is the later one's, which is not looked at yet");
    await asking.judge(shown(over(later)));
    assert.deepEqual(state(), ["holding", 0, null]);
    mock.timers.tick(100);
    await asking.judge(shown(over(begins())));
    assert.equal(state()[0], "not-asking", "each question is one run's");
  });

  test("changes nothing when it runs no hook, never began, or can have begun while Broam was away", async () => {
    asks("claudeAgent");
    for (const rest of [{ isPrompt: false }, { conversation: null }, { hasWorked: false }, { instance: "cursor" }]) {
      mock.timers.tick(10 * SECOND);
      await asking.judge(shown(over(begins(rest))));
    }
    const before = reads;
    mock.timers.tick(10 * SECOND);
    const unseen = { ...runs[0]!, id: "unseen", began: Date.now() + AHEAD };
    runs.push(unseen);
    await asking.judge(shown(unseen));
    await asking.judge(shown(over(begins()), "cursor"));
    assert.equal(reads, before, "nothing is read for these");
    assert.deepEqual(state(), ["holding", 0, null]);
    // One that its provider refused has begun.
    mock.timers.tick(10 * SECOND);
    await asking.judge(shown(over(begins({ hasWorked: false, limit: { message: "", resetsAt: null } }))));
    assert.equal(state()[0], "not-asking");
  });

  test("that began before the latest one that counts changes nothing", async () => {
    const long = begins({ conversation: "another" });
    mock.timers.tick(30 * SECOND);
    asks("claudeAgent");
    mock.timers.tick(30 * SECOND);
    await asking.judge(shown(long));
    assert.deepEqual([state(), reads], [["holding", 0, null], 1]);
  });
});
