import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";

import type { CodingAgent } from "../interface/v0-2/http-api.generated.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Asking } from "./asking.ts";
import type { RunRead, ThreadRead, ThreadSeen } from "./types.ts";

const NOW = Date.UTC(2027, 2, 1, 9);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const AGENTS: Record<string, CodingAgent> = { claudeAgent: "claude-code", claude_work: "claude-code", codex: "codex" };
const INSTANCES = Object.keys(AGENTS).map((instance) => ({ instance, name: instance, provider: "claude" as const }));

suite("a provider instance", () => {
  let store: TurnStore;
  let asking: Asking;
  /** What T3 Code has of each run. */
  let runs: Map<string, Partial<RunRead>>;
  let reads: string[];
  /** What happens while T3 Code's answer is on its way. */
  let whileRead: () => void;
  const make = (): Asking => new Asking({
    store,
    server: () => ({ agentOf: (instance) => AGENTS[instance] ?? null, instances: INSTANCES }),
    read: async (_workspace, thread) => {
      reads.push(thread);
      whileRead();
      return { run: (id: string) => runs.get(id) ?? null } as unknown as ThreadRead;
    },
  });

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    [store, runs, reads, whileRead] = [new TurnStore(null), new Map(), [], () => undefined];
    asking = make();
  });
  afterEach(() => {
    mock.timers.reset();
    store.close();
  });

  const shown = (thread: string, active: string | null, rest: Partial<ThreadSeen> = {}): ThreadSeen => ({ workspace: "box", id: thread, model: { instance: "claudeAgent", model: "m" }, active, isGone: false, ...rest }) as unknown as ThreadSeen;
  const begins = async (run: string, rest: Partial<RunRead> = {}, thread = "one"): Promise<void> => {
    runs.set(run, { id: run, hasBegun: true, isOver: false, instance: "claudeAgent", isPrompt: true, hasWorked: true, limit: null, ...rest });
    await asking.heard(shown(thread, run), false);
  };
  const ends = async (run: string, thread = "one"): Promise<void> => {
    runs.set(run, { ...runs.get(run), isOver: true });
    await asking.heard(shown(thread, null), false);
  };
  const asks = (instance: string | null = "claudeAgent", agent: CodingAgent = "claude-code"): void => asking.asked("box", agent, instance, Date.now());
  const states = (): string[] => asking.of("box").map(({ state, unasked }) => (unasked === 0 ? state : `${state} ${unasked}`));

  test("holds as soon as a hook asks, and for as long as one asked within a minute before a run", async () => {
    assert.deepEqual(states(), ["waiting", "waiting", "waiting"]);
    asks();
    assert.deepEqual(states(), ["holding", "waiting", "waiting"]);
    mock.timers.tick(MINUTE);
    await begins("1");
    mock.timers.tick(SECOND);
    await ends("1");
    assert.deepEqual([states()[0], reads], ["holding", []], "nothing is read for it");
    mock.timers.tick(SECOND);
    await begins("2");
    await ends("2");
    assert.deepEqual([states()[0], reads], ["not-asking 1", ["one"]]);
    const [{ since }] = asking.of("box") as [{ since: number }, ...unknown[]];
    assert.equal(since, (NOW + MINUTE + 2 * SECOND) / 1000);
    mock.timers.tick(SECOND);
    await begins("3");
    await ends("3");
    assert.deepEqual([states()[0], asking.of("box")[0]!.since], ["not-asking 2", since], "since the first of them");
    // One that began earlier can be over later.
    asks();
    assert.equal(states()[0], "holding");
    mock.timers.tick(2 * MINUTE);
    const first = Date.now() / 1000;
    await begins("4");
    mock.timers.tick(SECOND);
    await begins("5", {}, "two");
    await ends("5", "two");
    await ends("4");
    assert.deepEqual([states()[0], asking.of("box")[0]!.since], ["not-asking 2", first]);
  });

  test("shows a run that did not ask once that is over or has been going for a minute, and once only", async () => {
    await begins("1");
    mock.timers.tick(MINUTE - 1);
    await asking.tick();
    assert.equal(states()[0], "waiting");
    mock.timers.tick(1);
    await asking.tick();
    assert.equal(states()[0], "not-asking 1");
    mock.timers.tick(MINUTE);
    await asking.tick();
    await asking.heard(shown("one", "1", { title: "Renamed" }), false);
    await ends("1");
    assert.deepEqual([states()[0], reads.length], ["not-asking 1", 1]);
    // The next one begins right as the one before it ends, and T3 Code tells only of that.
    await begins("2");
    runs.set("2", { ...runs.get("2"), isOver: true });
    await begins("3");
    assert.equal(states()[0], "not-asking 2");
  });

  test("counts a run from when it begins, however long T3 Code prepares it, also while Broam was away", async () => {
    const prepares = async (run: string, isWhole: boolean): Promise<void> => {
      await begins(run, { hasBegun: false, hasWorked: false }, "none");
      await asking.heard(shown("one", run, { latest: { id: run, hasBegun: false } as ThreadSeen["latest"] }), isWhole);
    };
    await prepares("1", true);
    asks();
    mock.timers.tick(2 * MINUTE);
    await asking.tick();
    assert.equal(states()[0], "holding");
    await begins("1");
    // T3 Code starts its coding agent once more.
    await asking.heard(shown("one", "1", { latest: { id: "1", hasBegun: false } as ThreadSeen["latest"] }), false);
    mock.timers.tick(MINUTE - 1);
    await asking.tick();
    assert.equal(states()[0], "holding");
    mock.timers.tick(1);
    await asking.tick();
    assert.equal(states()[0], "not-asking 1");
    // It begins as Broam comes back, so its hook can have asked while Broam was away.
    await prepares("2", false);
    asks();
    mock.timers.tick(2 * MINUTE);
    runs.set("2", { ...runs.get("2"), hasBegun: true, hasWorked: true });
    await asking.heard(shown("one", "2"), true);
    await ends("2");
    assert.equal(states()[0], "holding");
    // A message that waits behind one that is prepared hides that.
    await prepares("3", false);
    await asking.heard(shown("one", "3", { latest: null }), false);
    mock.timers.tick(MINUTE);
    await asking.tick();
    assert.equal(states()[0], "holding");
  });

  test("holds when a hook asks at any time until the run is over, whichever thread's it is", async () => {
    await begins("1");
    mock.timers.tick(30 * SECOND);
    asks();
    await ends("1");
    assert.equal(states()[0], "holding");
    // T3 Code tells of a run only after the question of another thread that began later.
    mock.timers.tick(2 * MINUTE);
    asks();
    mock.timers.tick(3 * SECOND);
    await begins("late");
    await ends("late");
    assert.deepEqual([states()[0], reads], ["holding", []]);
    // It asks while Broam reads the thread.
    mock.timers.tick(2 * MINUTE);
    await begins("2");
    whileRead = () => asks();
    await ends("2");
    assert.deepEqual([states()[0], reads.length], ["holding", 1]);
  });

  test("counts a question whose thread is not known for every one of its coding agent", async () => {
    asks(null);
    assert.deepEqual(states(), ["holding", "holding", "waiting"]);
    mock.timers.tick(2 * MINUTE);
    asks(null, "codex");
    // The run was another instance's than the one that its thread was set to.
    await begins("1", { instance: "codex" });
    await ends("1");
    assert.deepEqual([states(), reads.length], [["holding", "holding", "holding"], 1]);
    await begins("2", { instance: "claude_work" });
    await ends("2");
    assert.deepEqual(states(), ["holding", "not-asking 1", "holding"]);
  });

  test("changes nothing for a run that asks nothing, did nothing, or can have begun while Broam was away", async () => {
    for (const [index, rest] of [{ isPrompt: false }, { hasWorked: false }].entries()) {
      await begins(`${index}`, rest);
      await ends(`${index}`);
    }
    // Its thread is archived before the hook can have asked.
    await begins("archived");
    await asking.heard(shown("one", "archived", { isGone: true }), false);
    // T3 Code has it no more.
    await begins("gone");
    runs.clear();
    await asking.heard(shown("one", "gone", { isGone: true }), false);
    // It was there when Broam began to follow the server, and T3 Code tells of it once more.
    runs.set("before", { id: "before", hasBegun: true, isOver: false, instance: "claudeAgent", isPrompt: true, hasWorked: true, limit: null });
    await asking.heard(shown("one", "before"), true);
    await asking.heard(shown("one", "before", { title: "Renamed" }), false);
    mock.timers.tick(2 * MINUTE);
    await asking.tick();
    await ends("before");
    // Broam does not know its coding agent.
    await asking.heard(shown("one", "other", { model: { instance: "cursor", model: "m" } }), false);
    await asking.heard(shown("one", null, { model: { instance: "cursor", model: "m" } }), false);
    assert.deepEqual([states()[0], reads.length], ["waiting", 4]);
    // One that its provider refused has begun.
    await begins("limited", { hasWorked: false, limit: { message: "", resetsAt: null } });
    await ends("limited");
    assert.equal(states()[0], "not-asking 1");
    // Broam hears of the end only as the thread is archived.
    await begins("last");
    runs.set("last", { ...runs.get("last"), isOver: true });
    await asking.heard(shown("one", "last", { isGone: true }), false);
    assert.equal(states()[0], "not-asking 2");
  });

  test("never counts a queued or unknown-status run as over or unasked", async () => {
    await begins("queued-run", { hasBegun: false, isOver: false, isQueued: true, hasWorked: true, limit: { message: "limit", resetsAt: null } });
    await asking.heard(shown("one", null), false);
    assert.equal(states()[0], "waiting", "queued run is not over and does not count as unasked");

    await begins("unknown-run", { hasBegun: false, isOver: false, isQueued: false, hasWorked: true, limit: { message: "limit", resetsAt: null } });
    await asking.heard(shown("one", null), false);
    assert.equal(states()[0], "waiting", "unknown-status run is not over and does not count as unasked");
  });

  test("waits again after the setup command until a hook asks or a run a minute later does not, also after a restart", async () => {
    asks();
    await begins("1");
    mock.timers.tick(2 * MINUTE);
    asking.setUp("box");
    await ends("1");
    assert.deepEqual(states(), ["waiting", "waiting", "waiting"]);
    asking = make();
    mock.timers.tick(MINUTE);
    await begins("2");
    await ends("2");
    assert.equal(states()[0], "waiting");
    mock.timers.tick(1);
    await begins("3");
    await ends("3");
    assert.equal(states()[0], "not-asking 1");
    asking = make();
    assert.equal(states()[0], "not-asking 1");
  });

  test("shows as not asking when that is so and only then, whatever is late and whatever the server's clock says", async () => {
    const warned = { rightly: 0, atOnce: 0 };
    for (let seed = 1; seed <= 300; seed++) await timeline(seed, warned);
    assert.ok(warned.rightly > 300 && warned.atOnce > 300, JSON.stringify(warned));
  });
});

/** What really happens in a turn. */
interface Turn {
  readonly id: string;
  readonly thread: string;
  /** When T3 Code made it, and began to prepare it. */
  readonly made: number;
  readonly began: number;
  readonly ended: number;
  /** Whether a hook runs before it, when there is one. */
  readonly isPrompt: boolean;
}

/** Plays two threads while their hook comes and goes, the setup command runs and Broam starts again. T3 Code tells of everything late, by less than a minute. After each event, what Broam shows is compared with what really happened. */
async function timeline(seed: number, warned: { rightly: number; atOnce: number }): Promise<void> {
  let random = seed;
  const upTo = (most: number): number => Math.floor(((random = (random * 48_271) % 2_147_483_647) / 2_147_483_647) * most);
  const ahead = [0, 60 * MINUTE, -60 * MINUTE, 700, -700][upTo(5)]!;
  const lateBy = [50, 2 * SECOND, MINUTE - 100][upTo(3)]!;
  const start = Date.now();
  const store = new TurnStore(null);
  const turns: Turn[] = [];
  const runOf = ({ id, began, ended, isPrompt }: Turn): RunRead => ({ id, hasBegun: began <= Date.now(), isOver: ended <= Date.now(), began: began + ahead, instance: "claudeAgent", isPrompt, hasWorked: began <= Date.now(), limit: null }) as unknown as RunRead;
  const make = (): Asking => new Asking({
    store,
    server: () => ({ agentOf: () => "claude-code", instances: INSTANCES.slice(0, 1) }),
    read: async () => ({ run: (id: string) => turns.filter((one) => one.id === id && one.made <= Date.now()).map(runOf)[0] ?? null }) as unknown as ThreadRead,
  });
  let asking = make();
  const events: { readonly at: number; readonly does: () => unknown }[] = [];
  const seen = (thread: string, active: string | null, hasBegun = true): ThreadSeen => ({ workspace: "box", id: thread, model: { instance: "claudeAgent", model: "m" }, active, latest: { id: active, hasBegun }, isGone: false }) as unknown as ThreadSeen;

  // The hook is there or not. While it is, each ordinary turn asks right after it began.
  const changes = Array.from({ length: 4 }, () => start + upTo(12 * MINUTE)).toSorted((one, other) => one - other);
  const isThere = (at: number): boolean => changes.filter((change) => change <= at).length % 2 === 0;
  /** When a hook asked or the setup command ran. */
  const signs: number[] = [];
  /** When Broam last began to follow the server. What T3 Code told before that is in its list. */
  let follows = start;
  /** The ordinary turns of which Broam has heard that they are over, or which it has seen for a minute. */
  const known = new Set<Turn>();
  /** When Broam saw the turns begin that are in progress. */
  const saw = new Map<Turn, number>();
  for (const thread of ["a", "b"]) {
    let tells = 0;
    /** T3 Code's news of one thread come in their order. */
    const tell = (at: number, does: () => unknown): void => {
      const arrives = Math.max(at + 20 + upTo(lateBy), tells + 1);
      tells = arrives;
      events.push({ at: arrives, does: () => (at >= follows ? does() : undefined) });
    };
    for (let count = 0, at = start + upTo(MINUTE); count < 14; count++) {
      const began = at + 1 + upTo([300, 300, 2 * MINUTE][upTo(3)]!);
      const turn: Turn = { id: `${thread} ${count}`, thread, made: at, began, ended: began + 200 + upTo([5 * SECOND, 30 * SECOND, 3 * MINUTE][upTo(3)]!), isPrompt: upTo(5) > 0 };
      turns.push(turn);
      tell(at, () => asking.heard(seen(thread, turn.id, false), false));
      tell(began, () => (saw.set(turn, Date.now()), asking.heard(seen(thread, turn.id), false)));
      if (turn.isPrompt && isThere(began)) events.push({ at: began + 1 + upTo(100), does: () => (signs.push(Date.now()), asking.asked("box", "claude-code", upTo(3) === 0 ? null : "claudeAgent", Date.now())) });
      tell(turn.ended, async () => {
        await asking.heard(seen(thread, null), false);
        if (saw.delete(turn) && turn.isPrompt && turn.began >= follows) known.add(turn);
      });
      // The next message was in the queue, or comes later.
      at = turn.ended + [1, 1, 20 * SECOND, 2 * MINUTE][upTo(4)]!;
    }
  }
  if (upTo(2) === 0) events.push({ at: start + upTo(10 * MINUTE), does: () => (signs.push(Date.now()), asking.setUp("box")) });
  if (upTo(2) === 0) events.push({ at: start + upTo(10 * MINUTE), does: async () => {
    [asking, follows] = [make(), Date.now()];
    for (const thread of ["a", "b"]) {
      const present = turns.find(({ thread: its, made, ended }) => its === thread && made <= Date.now() && ended > Date.now());
      await asking.heard(seen(thread, present?.id ?? null, present === undefined || present.began <= Date.now()), true);
    }
  } });
  const end = Math.max(...events.map(({ at }) => at));
  for (let at = start; at < end; at += 10 * SECOND) {
    events.push({ at, does: async () => {
      await asking.tick();
      for (const [turn, since] of saw) if (turn.isPrompt && turn.began >= follows && Date.now() - since >= MINUTE) known.add(turn);
    } });
  }

  for (const { at, does } of events.toSorted((one, other) => one.at - other.at)) {
    mock.timers.setTime(at);
    await does();
    const { state, unasked } = asking.of("box")[0]!;
    const isWarning = state === "not-asking";
    const last = Math.max(-Infinity, ...signs);
    const says = `seed ${seed}, after ${(at - start) / SECOND} s, with a clock that is ${ahead / SECOND} s ahead and news up to ${lateBy / SECOND} s late`;
    // It counts only turns that really began after the last question.
    const since = turns.filter(({ began, isPrompt }) => isPrompt && began <= at && began > last).length;
    assert.ok(unasked <= since, `${says}: it counts ${unasked} turns, and ${since} began after the last question`);
    // It does warn after the first ordinary turn that began more than a minute after the last question.
    const isDue = [...known].some(({ began }) => began > last + MINUTE);
    if (isDue) assert.ok(isWarning, `${says}: it does not warn, and the hook has been silent for longer than a minute`);
    warned.rightly += Number(isWarning);
    warned.atOnce += Number(isDue);
  }
  store.close();
}
