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
  /** What happens while T3 Code's answer is on its way. */
  let whileRead: () => void;

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    [store, runs, reads, whileRead] = [new TurnStore(null), [], 0, () => undefined];
    asking = new Asking({
      store,
      server: () => ({ agentOf: (instance) => AGENTS[instance] ?? null, instances: [{ instance: "claudeAgent", name: "Claude", provider: "claude" }] }),
      read: async () => {
        reads++;
        const found = [...runs];
        whileRead();
        return { runsAfter: (time: number) => found.filter(({ began }) => began > time) } as unknown as ThreadRead;
      },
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
  /** The hook asks. T3 Code says for which run, when Broam asks it. */
  const asks = (instance: string | null = null, run: RunRead | null = null): void => {
    const session = sessionDigest("claude-code", "c");
    asking.asked("box", session, instance, Date.now());
    if (run !== null) asking.isFor("box", session, Date.now(), run);
  };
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
    asks();
    mock.timers.tick(200);
    const run = begins();
    assert.deepEqual(state(), ["waiting", 0, null]);
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(run)));
    assert.deepEqual(state(), ["holding", 0, null]);
  });

  test("that another one hid is counted with it, each by the question that was for it", async () => {
    const first = begins();
    mock.timers.tick(5);
    asks(null, first);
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

  test("changes nothing as long as a question can have been its own", async () => {
    const first = over(begins());
    asks("claudeAgent");
    mock.timers.tick(SECOND);
    // T3 Code has the next one by the time Broam looks, so nobody knows which of the two asked.
    const second = begins();
    await asking.judge(shown(first));
    assert.deepEqual(state(), ["holding", 0, null]);
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(second)));
    assert.deepEqual(state(), ["holding", 0, null]);
    // Broam looked, and this one was not there yet. What was asked before then was not for it.
    mock.timers.tick(SECOND);
    const third = begins();
    await asking.judge(shown(over(third)));
    assert.deepEqual(state(), ["not-asking", 1, Math.floor((third.began - AHEAD) / 1000)]);
  });

  test("behind others in a queue is in doubt only as long as an older question can have been its own", async () => {
    const [first, second] = [over(begins()), ((asks("claudeAgent"), mock.timers.tick(SECOND)), begins())];
    await asking.judge(shown(first));
    mock.timers.tick(SECOND);
    const [ended, third] = [over(second), (mock.timers.tick(1), begins())];
    await asking.judge(shown(ended));
    assert.deepEqual(state(), ["holding", 0, null], "the one question can have been for either of two");
    mock.timers.tick(SECOND);
    const last = over(third);
    mock.timers.tick(1);
    begins();
    await asking.judge(shown(last));
    assert.deepEqual(state(), ["not-asking", 1, Math.floor((third.began - AHEAD) / 1000)]);
  });

  test("counts only once it is over or has been going for a minute, also when T3 Code has it with the one before", async () => {
    const first = over(begins({ isPrompt: false }));
    mock.timers.tick(5);
    // Its hook has not asked yet.
    const second = { ...first, id: "second", isOver: false, isPrompt: true, began: Date.now() + AHEAD };
    runs.push(second);
    whileRead = () => asking.saw(shown(second));
    await asking.judge(shown(first));
    assert.deepEqual(state(), ["waiting", 0, null]);
  });

  test("has asked when its hook does so while Broam reads the one before", async () => {
    const first = over(begins());
    let second: RunRead | undefined;
    whileRead = () => {
      mock.timers.tick(5);
      second = begins();
      asks();
    };
    await asking.judge(shown(first));
    whileRead = () => undefined;
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(second!)));
    assert.deepEqual(state(), ["holding", 0, null]);
  });

  test("that can have begun while Broam was away changes nothing, also when the next one is counted", async () => {
    runs.push({ ...begins(), id: "unseen", began: Date.now() + AHEAD - 1 });
    runs.splice(0, 1);
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(begins({ isPrompt: false }))));
    assert.deepEqual(state(), ["waiting", 0, null]);
  });

  test("that began before the setup command ran says nothing of the hook that is there now", async () => {
    const run = begins();
    mock.timers.tick(SECOND);
    asking.forget("box");
    mock.timers.tick(SECOND);
    await asking.judge(shown(over(run)));
    assert.deepEqual(state(), ["waiting", 0, null]);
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
    assert.deepEqual(state().slice(0, 2), ["not-asking", 2], "with the one before, which was not looked at");
  });

  test("that began before the latest one that counts changes nothing, however late T3 Code tells of it", async () => {
    // The soonest news of a run says how far T3 Code's clock is from Broam's.
    await asking.judge(shown(over(begins({ conversation: "another" }))));
    mock.timers.tick(SECOND);
    const began = Date.now() + AHEAD;
    mock.timers.tick(30 * SECOND);
    asks("claudeAgent");
    mock.timers.tick(30 * SECOND);
    await asking.judge(shown(over(begins({ conversation: "another", began }))));
    assert.deepEqual(state(), ["holding", 0, null]);
  });

  test("shows its provider instance as not asking only when that is so, whatever is late and whatever the clocks say", async () => {
    let warnings = 0;
    for (let seed = 1; seed <= 300; seed++) warnings += await timeline(seed);
    assert.ok(warnings > 100, `${warnings}`);
  });
});

interface Turn {
  readonly id: string;
  readonly began: number;
  readonly ended: number;
  readonly thread: string;
  readonly asked: boolean;
}

/** Plays two threads whose hook is there or not, tells Broam of it late, and looks at every moment whether what it shows is so. Gives how often it warned. */
async function timeline(seed: number): Promise<number> {
  let random = seed;
  const upTo = (most: number): number => Math.floor(((random = (random * 48_271) % 2_147_483_647) / 2_147_483_647) * most);
  const ahead = [0, 3_600_000, -3_600_000, 700, -700][upTo(5)]!;
  /** Whether Broam reads the thread when its hook asks. It does not while no budget is set. */
  const isRead = upTo(2) === 0;
  const lateBy = [50, 2000, 20_000][upTo(3)]!;
  const store = new TurnStore(null);
  const turns: Turn[] = [];
  const readOf = ({ id, began, ended }: Turn): RunRead => ({ id, isOver: ended <= Date.now(), began: began + ahead, instance: "claudeAgent", conversation: id.split(" ")[0]!, isPrompt: true, hasWorked: true, limit: null }) as unknown as RunRead;
  const asking = new Asking({
    store,
    server: () => ({ agentOf: () => "claude-code", instances: [{ instance: "claudeAgent", name: "Claude", provider: "claude" }] }),
    read: async (_workspace, thread) => ({ runsAfter: (time: number) => turns.filter((one) => one.thread === thread && one.began <= Date.now()).map(readOf).filter(({ began }) => began > time) }) as unknown as ThreadRead,
  });
  const events: { readonly at: number; readonly does: () => unknown }[] = [];
  const start = Date.now();
  let isThere = true;
  /** The turns that asked and whose provider instance Broam knows. */
  const known = new Set<Turn>();
  /** When each thread's news arrive. None overtakes another. */
  const told = new Map<string, number>();
  const tells = (thread: string, at: number, does: () => unknown): void => {
    // The first news comes at once, and says how far the clocks are apart.
    const arrives = Math.max(at + 20 + (events.length === 0 ? 0 : upTo(lateBy)), (told.get(thread) ?? 0) + 1);
    told.set(thread, arrives);
    events.push({ at: arrives, does });
  };
  for (const thread of ["a", "b"]) {
    for (let count = 0, at = start + upTo(5000); count < 12; count++) {
      if (upTo(4) === 0) isThere = !isThere;
      const turn: Turn = { id: `${thread} ${count}`, thread, began: at, ended: at + 200 + upTo(8000), asked: isThere };
      turns.push(turn);
      const seen = (): ThreadSeen => ({ workspace: "box", id: thread, model: { instance: "claudeAgent", model: "m" }, active: readOf(turn).isOver ? null : turn.id, latest: readOf(turn) }) as unknown as ThreadSeen;
      const running = { ...seen(), active: turn.id, latest: { ...readOf(turn), isOver: false } } as ThreadSeen;
      tells(thread, at, () => asking.saw(running));
      if (turn.asked) {
        events.push({ at: at + 100, does: () => {
          const session = sessionDigest("claude-code", thread);
          const isKnown = upTo(3) > 0;
          asking.asked("box", session, isKnown ? "claudeAgent" : null, Date.now());
          if (isKnown) known.add(turn);
          if (isRead) asking.isFor("box", session, Date.now(), readOf(turn));
        } });
      }
      tells(thread, turn.ended, () => (turn.asked && known.add(turn), asking.judge(seen())));
      // The next message was in the queue, or comes later.
      at = turn.ended + [1, 1, 3000][upTo(3)]!;
    }
  }
  let warnings = 0;
  for (const { at, does } of events.toSorted((one, other) => one.at - other.at)) {
    mock.timers.setTime(at);
    await does();
    const { state } = asking.of("box")[0]!;
    if (state !== "not-asking") continue;
    warnings++;
    const lastAsked = Math.max(...[...known].map(({ began }) => began));
    assert.ok(turns.some((one) => !one.asked && one.began <= Date.now() && one.began >= lastAsked - 100), `seed ${seed}: at ${at - start} Broam warns, and the latest turn has asked (${ahead} ms ahead, ${lateBy} ms late, ${isRead ? "read" : "not read"})`);
  }
  store.close();
  return warnings;
}
