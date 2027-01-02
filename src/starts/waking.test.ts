import assert from "node:assert/strict";
import { beforeEach, afterEach, suite, test } from "node:test";

import { divided, poolOf, standing } from "../../tests/standing.ts";
import { until } from "../../tests/until.ts";
import { DAY, HOUR, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { TurnStore } from "../store/turn-store.ts";
import type { ThreadRead } from "../turns/types.ts";
import { Starts, type Answered, type Request } from "./starts.ts";
import type { StartRefusal, StoredStart } from "./types.ts";
import type { Reach } from "./waking.ts";

const MONDAY = Date.UTC(2027, 2, 1, 9) / 1000;
const CLAUDE = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const;

/** Starts that an agent asked for in thread `lead`, with a T3 Code of which a test says how that thread stands. */
class Waking {
  store = new TurnStore(null);
  now: Seconds = MONDAY;
  share = 0;
  reach: Reach = "open";
  /** What T3 Code says when it is asked for the thread, and when it is given a message. */
  isBusy = false;
  isGone = false;
  refuses: string | null = null;
  isSilent = false;
  readonly sent: { readonly command: string; readonly message: string; readonly text: string; readonly thread: string }[] = [];
  readonly said: string[] = [];
  starts = this.#make();

  #make(): Starts {
    return new Starts({
      store: this.store,
      known: { workspaces: () => [{ id: "box", name: "box", address: "", clients: [], held: true, session: "{}", joinedAt: 0 }], workflows: () => [], saidOf: () => undefined, latestSaidAt: () => null } as unknown as ConstructorParameters<typeof Starts>[0]["known"],
      server: () => ({
        isConnected: !this.isSilent, hasCatalog: true, enabledInstances: ["claudeAgent"], drivers: {}, agentOf: () => "claude-code",
        read: async () => (this.isGone ? null : ({ isGone: false, present: this.isBusy ? {} : null, runs: [] } as unknown as ThreadRead)),
        goOn: async (sent) => {
          this.sent.push(sent);
          return { refused: this.refuses };
        },
      }),
      standing: () => {
        const built = standing(divided({ a: this.share }, {}, ["a", "unassigned"]), [poolOf(CLAUDE, {})]);
        const { starts } = this;
        return { ...built, at: this.now, get claims() { return starts.claims(); } };
      },
      through: () => this.now,
      corrections: [],
      place: () => undefined,
      labelOf: () => ({ owner: { value: null, from: null }, "work-type": { value: null, from: null }, operator: { value: null, from: null } }),
      placeOf: (_, { owner, workType }) => ({ budget: owner ?? UNASSIGNED_BUDGET, slice: null, "work-type": workType }),
      reach: () => this.reach,
      isHeld: () => true,
      isRunning: () => false,
      labelThread: async () => undefined,
      recordWorkflow: async () => undefined,
      log: { good: () => undefined, plain: () => undefined, bad: (_, text) => void this.said.push(text) },
      now: () => this.now,
    });
  }
  /** Broam stops and starts again on the same file. */
  async restart(): Promise<void> {
    await this.starts.stop();
    this.starts = this.#make();
  }

  ask = (id: string, rest: Partial<Request> = {}): Promise<Answered | StartRefusal> =>
    this.starts.request("box", { "request-id": id, owner: "a", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }], "for-thread": "lead", delegated: true, wake: true, ...rest });
  of = (id: string): StoredStart => this.store.startByRequest("box", id)!;
  /** Looks again after some seconds, as Broam does by itself, and lets what is sent arrive. */
  async look(seconds = 0): Promise<void> {
    this.now += seconds;
    this.starts.review();
    await until(() => this.store.wokenStarts().every(({ toldAt }) => toldAt !== null));
  }
  /** The child that the agent delegated to begins its run. */
  begins(id: string): void {
    this.starts.matchRun("box", { id: `thread:delegated-task:command%3Amcp%3Ans%3Adelegate-task%3A${id}`, parent: "lead" }, { id: `run-${id}`, message: `message-${id}` });
  }
}
const statusOf = (answer: Answered | StartRefusal): unknown => ("status" in answer ? answer.status : answer);

suite("an agent is woken for its start", () => {
  let all: Waking;
  beforeEach(() => void (all = new Waking()));
  afterEach(() => all.starts.stop());

  test("once its budget opens, with what it is to do, and the start holds its room until the delegate's run is over", async () => {
    const answer = await all.ask("one");
    assert.equal(statusOf(answer), "queued");
    assert.equal("queued-at" in answer && answer["queued-at"], "2027-03-01T09:00:00Z");
    // Nobody asks for hours, and it keeps its place.
    await all.look(5 * HOUR);
    assert.deepEqual([all.of("one").status, all.sent.length], ["queued", 0]);

    all.share = 10;
    await all.look();
    const { id, status, isReserved, expectedUsd, wokenAt, wakeAttempt } = all.of("one");
    assert.deepEqual([status, isReserved, expectedUsd, wokenAt, wakeAttempt], ["admitted", true, 0.5, all.now, 1]);
    assert.deepEqual(all.sent.map(({ command, message, thread }) => [command, message, thread]), [[`broam:start:${id}:1`, `broam:start:${id}:1:message`, "lead"]]);
    assert.match(all.sent[0]!.text, /^The work that had to wait as one can begin now, with provider instance claudeAgent and model claude-opus-5-6\. Call request_start once more with the request ID one/u);
    assert.equal(statusOf(await all.ask("one")), "admitted");

    // The turn of the message is the agent's own, and begins nothing.
    all.starts.matchRun("box", { id: "lead", parent: null }, { id: "run-lead", message: all.sent[0]!.message });
    assert.equal(all.of("one").runId, null);
    all.begins("one");
    await all.look(HOUR);
    assert.deepEqual([all.of("one").runId, all.of("one").isReserved, all.sent.length, all.starts.claims().length], ["run-one", true, 1, 1], "its run goes on, and nobody is woken again");
  });

  test("not while it works, its own turn would be held or its server is away, and those behind it are not held up", async () => {
    await all.ask("one");
    await all.ask("two", { wake: false });
    all.share = 10;
    for (const reach of ["busy", "away"] as const) {
      all.reach = reach;
      await all.look(1);
      assert.equal(all.of("one").status, "queued");
    }
    assert.equal(all.of("two").status, "admitted", "one that somebody asks for goes ahead");
    all.reach = "open";
    await all.look(1);
    assert.deepEqual([all.of("one").status, all.sent.length], ["admitted", 1]);
  });

  test("again in its old place when the message could not be sent, later each time, and never counted as in vain", async () => {
    await all.ask("one");
    await all.ask("two");
    all.share = 10;
    all.isBusy = true;
    const tries: number[] = [];
    let attempts = 0;
    for (let seconds = 0; seconds < 20 * MINUTE; seconds += 5) {
      all.now = MONDAY + seconds;
      all.starts.review();
      await until(() => all.store.wokenStarts().length === 0);
      const { wakeAttempt, nextTryAt } = all.of("one");
      if (wakeAttempt > attempts) tries.push(nextTryAt! - all.now);
      attempts = wakeAttempt;
    }
    assert.deepEqual(tries, [5, 10, 20, 40, 80, 160, 300, 300, 300].slice(0, tries.length));
    assert.ok(tries.length >= 8, `it was tried ${tries.length} times`);
    const { status, unusedAttempts, createdAt, isReserved } = all.of("one");
    assert.deepEqual([status, unusedAttempts, createdAt, isReserved, all.sent.length], ["queued", 0, MONDAY, false, 0]);

    [all.isBusy, all.refuses] = [false, "the thread is locked"];
    await all.restart();
    all.now += 5 * MINUTE;
    all.starts.review();
    await until(() => all.sent.length === 2 && all.store.wokenStarts().length === 0);
    assert.match(all.said.at(-1)!, /is not woken yet for two: the thread is locked/u);
    all.refuses = null;
    await all.look(5 * MINUTE);
    assert.deepEqual([...new Set(all.sent.map(({ command }) => command))].length, all.sent.length, "each attempt has IDs of its own");
    assert.equal(all.of("one").status, "admitted");
  });

  test("three times at most when nothing begins, each time for ten minutes, and then only when it asks anew", async () => {
    await all.ask("one");
    all.share = 10;
    await all.look();
    for (const unused of [1, 2]) {
      await all.look(10 * MINUTE - 1);
      assert.equal(all.of("one").unusedAttempts, unused - 1);
      await all.look(1);
      assert.deepEqual([all.of("one").unusedAttempts, all.of("one").status, all.sent.length, all.of("one").createdAt], [unused, "admitted", unused + 1, MONDAY], "it is queued in its old place, and there is room at once");
    }
    await all.look(10 * MINUTE);
    assert.deepEqual([all.of("one").status, all.of("one").isReserved], ["expired", false]);
    await all.look(DAY);
    assert.equal(all.sent.length, 3);
    const ended = await all.starts.read("box", all.of("one").id, 0);
    assert.deepEqual(["text" in ended && ended.text, statusOf(ended)], ["Broam woke this thread three times for it and nothing began, so it wakes it no more", "expired"]);

    all.share = 0;
    const again = await all.ask("one");
    assert.deepEqual([statusOf(again), all.of("one").createdAt, all.of("one").unusedAttempts], ["queued", all.now, 0]);
  });

  test("never once its thread is gone, or it was withdrawn", async () => {
    await all.ask("one");
    await all.ask("two");
    assert.equal(all.starts.withdraw("box", all.of("two").id), null);
    all.reach = "gone";
    all.share = 10;
    await all.look();
    assert.deepEqual([all.of("one").status, all.of("two").status, all.sent.length], ["withdrawn", "withdrawn", 0]);
    // T3 Code can say so only when it is asked for the thread, and after the message went out.
    all.reach = "open";
    all.isGone = true;
    await all.ask("three", { wake: false });
    all.share = 0;
    await all.ask("four");
    all.share = 10;
    await all.look();
    assert.equal(all.of("four").status, "withdrawn");
    all.isGone = false;
    all.share = 0;
    await all.ask("five");
    all.share = 10;
    await all.look();
    all.reach = "gone";
    await all.look(1);
    assert.deepEqual([all.of("five").status, all.of("five").isReserved], ["withdrawn", false]);
  });

  test("with the same IDs after a restart that came before T3 Code had answered", async () => {
    await all.ask("one");
    all.share = 10;
    await all.look();
    // As it was written down before the message was sent.
    all.store.putStart({ ...all.of("one"), toldAt: null });
    await all.restart();
    await all.look(MINUTE);
    assert.deepEqual([all.sent.length, all.sent[0], all.of("one").wakeAttempt], [2, all.sent[1], 1]);
  });

  test("while it asks itself it gets the start at once, without a message", async () => {
    await all.ask("one");
    all.reach = "busy";
    all.share = 10;
    assert.deepEqual([statusOf(await all.ask("one")), all.of("one").wokenAt, all.sent.length], ["admitted", null, 0]);
  });

  test("needs to be named, and a caller without a thread goes on asking", async () => {
    const { "for-thread": _, ...request } = { "request-id": "x", owner: "a", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }], wake: true, "for-thread": "lead" };
    assert.equal(statusOf(await all.starts.request("box", request)), 400);
    await all.ask("poll", { wake: false });
    all.share = 10;
    const waiting = all.starts.read("box", all.of("poll").id, 20);
    await all.look();
    assert.deepEqual([statusOf(await waiting), all.sent.length], ["admitted", 0]);
  });
});
