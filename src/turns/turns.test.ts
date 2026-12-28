import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { until } from "../../tests/until.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { CodingAgent, TurnAnswer, TurnRequest } from "../interface/http-api.generated.ts";
import type { HoldStatus } from "../sources/xolotl.ts";
import { TurnStore } from "../store/turn-store.ts";
import { Turns } from "./turns.ts";
import type { GoOn, Hold, Refusal, RunRead, ThreadRead, ThreadSeen } from "./types.ts";

const AGENTS: Record<string, CodingAgent> = { claudeAgent: "claude-code", codex: "codex", antigravity: "antigravity" };
const BLOCKED: Decision = { reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], reopens: { at: new Date(Date.now() + 3_600_000).toISOString(), about: false } };
const OPEN: Decision = { reasons: [], reopens: null };

suite("a turn", () => {
  let store: TurnStore;
  let turns: Turns;
  let isBlocked: boolean;
  let isLimited: boolean;
  let isCurrent: boolean;
  const threads = new Map<string, ThreadRead>();
  let reads: string[];
  /** How many threads are being read, and the most that ever were. */
  let reading: { now: number; most: number; takes: number };
  let holds: Hold[];
  let gateway: (set: readonly Hold[]) => Promise<HoldStatus>;
  /** Starts Broam's part of turns, also once more on the same store. */
  let make: () => Turns;
  /** What the gateway says that it refused. */
  let refusals: Refusal[];
  let sent: GoOn[];
  /** When the connection to T3 Code is there. */
  let connected: Promise<void>;
  /** Why T3 Code does not take one of them, or `null`. */
  let takes: (one: GoOn) => string | null | Promise<string | null>;
  /** The commands that had T3 Code let a queue go on. */
  let released: string[];
  let said: string[];

  beforeEach(() => {
    threads.clear();
    [store, isBlocked, isLimited, isCurrent, reads, reading, holds, refusals, sent, released, said] = [new TurnStore(null), true, true, true, [], { now: 0, most: 0, takes: 0 }, [], [], [], [], []];
    gateway = async () => "held";
    [takes, connected] = [() => null, Promise.resolve()];
    make = () => new Turns({
      store,
      known: { thread: () => undefined, threadOf: () => null, workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }] },
      meet: () => undefined,
      xolotl: {
        hold: async (set, after) => {
          holds.push(...set.filter(({ isUp }) => !isUp));
          const status = await gateway(set);
          return { settled: new Map(set.map(({ id }) => [id, status])), refusals: refusals.filter(({ id }) => id > after) };
        },
      },
      server: () => ({
        agentOf: (instance) => AGENTS[instance] ?? null,
        read: async (id) => {
          reads.push(id);
          reading.most = Math.max(reading.most, ++reading.now);
          await sleep(reading.takes);
          reading.now--;
          return threads.get(id) ?? null;
        },
        instances: [],
        connect: () => connected,
        goOn: async (one) => {
          sent.push(one);
          return { refused: await takes(one) };
        },
        resumeQueue: async (thread, command) => {
          released.push(command);
          const found = threads.get(thread);
          if (found !== undefined) threads.set(thread, { ...found, isQueueHeld: false });
          return { refused: null };
        },
      }),
      isLimited: () => isLimited,
      isCurrent: () => isCurrent,
      blockers: () => (_workspace, _thread, agent) => (isBlocked && agent !== null ? BLOCKED : OPEN),
      log: { good: () => undefined, bad: (_system, text) => void said.push(text), plain: () => undefined },
      now: () => Math.floor(Date.now() / 1000),
    });
    turns = make();
  });
  afterEach(async () => {
    await turns.stop();
    store.close();
  });

  const run = (id: string, rest: Partial<RunRead> = {}): RunRead => ({ id, isOver: false, askedAt: Date.now(), began: Date.now(), endedAt: null, limit: null, isFailed: rest.limit != null, isStopped: false, instance: "claudeAgent", model: "claude-opus-5-6", conversation: "c", message: `message of ${id}`, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true, ...rest });
  const over = (id: string, rest: Partial<RunRead> = {}): RunRead => run(id, { isOver: true, endedAt: Date.now(), ...rest });
  const has = (id: string, present: RunRead | null, last: RunRead | null = null): void => {
    const { instance, model } = present ?? last ?? run("none");
    threads.set(id, { thread: { workspace: "box", id, project: "shop", title: id, parent: null, group: null, latestRun: null, latestRunAt: null }, model: { instance, model }, present, last, conversations: [present, last].flatMap((one) => (one?.conversation ? [{ id: one.conversation, isOwn: true }] : [])), runsAfter: () => [], isQueueHeld: false, isGone: false });
  };
  const seen = (id: string): ThreadSeen => {
    const { thread: { latestRun: _, latestRunAt: __, ...thread }, model, present, last } = threads.get(id)!;
    return { ...thread, model, active: present?.id ?? null, latest: present ?? last, isGone: false };
  };
  const ask = (rest: Partial<TurnRequest> = {}): Promise<TurnAnswer> => turns.begin("box", { "coding-agent": "claude-code", conversation: "c", thread: "one", "waits-for": 800, ...rest });
  const decision = (id: string): string | undefined => store.decided("box", id)?.decision;

  test("is let through at once where nothing can be blocked, and for the trial of the setup", async () => {
    has("one", run("1"));
    assert.deepEqual(await ask({ trial: true }), { action: "begin" });
    isLimited = false;
    assert.deepEqual(await ask(), { action: "begin" });
    assert.deepEqual([reads, holds], [[], []]);
  });

  test("is let through while what Broam knows is far behind, and nothing is held or goes on until it is not", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    assert.equal(turns.held().length, 1);
    [isCurrent, isBlocked] = [false, false];
    const before = holds.length;
    let sets = 0;
    gateway = async () => (sets++, "held");
    turns.review();
    await turns.renew();
    await sleep(20);
    await turns.renew();
    assert.deepEqual([sets, sent], [0, []]);
    assert.equal(said.filter((text) => /too old to decide by/u.test(text)).length, 1, "it says so once");
    isBlocked = true;
    has("one", run("2"), over("1"));
    assert.deepEqual(await ask(), { action: "begin" });
    assert.equal(holds.length, before);
    [isCurrent, isBlocked] = [true, false];
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    await turns.renew();
    await until(() => sent.length === 1);
  });

  test("that nobody asked for is found when it has been going for a minute", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      turns.heard("box", [], true);
      has("one", run("1"));
      threads.set("one", { ...threads.get("one")!, runsAfter: () => [threads.get("one")!.present!] });
      turns.heard("box", [seen("one")]);
      await turns.renew();
      assert.deepEqual(store.turnsAsked("box"), []);
      const since = Math.floor(Date.now() / 1000);
      mock.timers.tick(60_000);
      await turns.renew();
      await sleep(20);
      assert.deepEqual({ ...store.turnsAsked("box")[0] }, { instance: "claudeAgent", unasked: 1, since });
      // What was in progress when Broam came can have begun while it was away.
      has("two", run("2"));
      threads.set("two", { ...threads.get("two")!, runsAfter: () => [threads.get("two")!.present!] });
      turns.heard("box", [seen("one"), seen("two")], true);
      mock.timers.tick(60_000);
      await turns.renew();
      await sleep(20);
      assert.equal(store.turnsAsked("box")[0]!.unasked, 1);
    } finally {
      mock.timers.reset();
    }
  });

  test("is held no later than half a second before its hook stops waiting, counted from when the question came", async () => {
    has("one", run("1"));
    const came = Date.now() - 100;
    await turns.begin("box", { "coding-agent": "claude-code", conversation: "c", thread: "one", "waits-for": 1900 }, came);
    assert.equal(holds[0]!.waitsUntil, came + 1400);
    assert.equal(decision("1"), "refused");
    // Nothing is asked of the gateway for a hook that is about to go.
    has("one", run("2"), over("1"));
    assert.deepEqual(await ask({ "waits-for": 400 }), { action: "begin" });
    await sleep(20);
    assert.deepEqual([holds.length, decision("2")], [1, "admitted"]);
  });

  test("of Codex is quiet since Broam saw its run, whatever its server's clock says", async () => {
    const ahead = 3_600_000;
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => holds.length === 1);
    assert.ok(Math.abs(holds[0]!.quietSince! - Date.now()) < 200);
    has("one", run("1", { instance: "codex", askedAt: Date.now() + ahead }), over("0", { instance: "codex", endedAt: Date.now() + ahead }));
    turns.heard("box", [seen("one")]);
    const saw = Date.now();
    await sleep(30);
    gateway = async () => "held";
    await turns.begin("box", { "coding-agent": "codex", conversation: "c", "waits-for": 1900 });
    assert.ok(Math.abs(holds.at(-1)!.quietSince! - saw) < 20, `${holds.at(-1)!.quietSince! - saw}`);
  });

  test("that had begun before its hook asked is let through, and so is what Broam sent to go on after the last one", async () => {
    has("one", run("1", { hasWorked: true }));
    await ask();
    assert.equal(decision("1"), "admitted");

    has("one", run("2"));
    await ask();
    has("one", run("3", { message: "broam:resume:2:message" }), over("2"));
    await ask();
    assert.deepEqual([decision("2"), decision("3")], ["refused", "admitted"]);
    // Something else ran first, so Broam's message is decided like any other.
    has("one", run("4", { message: "broam:message:2:message" }), over("3"));
    await ask();
    assert.equal(decision("4"), "refused");
    // Nobody else can pass by naming it so.
    has("one", run("6", { message: "broam:message:5:message" }), over("5"));
    await ask();
    assert.equal(decision("6"), "refused");
  });

  test("that began while nothing blocked it, or while Broam was away, goes on when its hook asks again", async () => {
    isBlocked = false;
    has("one", run("1"));
    has("two", run("2"));
    turns.heard("box", [seen("one")]);
    isBlocked = true;
    await ask();
    turns.heard("box", [seen("one"), seen("two")], true);
    await ask({ thread: "two", conversation: "c2" });
    assert.deepEqual([decision("1"), decision("2"), holds], ["admitted", "admitted", []]);
    // One that begins while something blocks it is its hook's to ask for.
    has("three", run("3"));
    turns.heard("box", [seen("three")]);
    assert.equal(decision("3"), undefined);
  });

  test("that background work begins gets its hook's answer for its run, once that is there", async () => {
    has("one", null, over("1"));
    isBlocked = false;
    await ask();
    isBlocked = true;
    has("one", run("2"), over("1"));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("2"), "admitted");
  });

  test("that the gateway did not refuse is no refusal, whatever Broam asked for", async () => {
    gateway = async () => "busy";
    has("one", run("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await ask({ "coding-agent": "codex" });
    assert.equal(decision("1"), "admitted");

    gateway = async () => "held";
    has("one", run("2"), over("1"));
    await ask();
    assert.equal(decision("2"), "refused");
    // It ran to its end, so the hold was for a conversation that its requests did not name.
    has("one", null, over("2"));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("2"), turns.held()], ["admitted", []]);
  });

  test("of Antigravity goes ahead when its refusal did not arrive, or would come too late", async () => {
    const antigravity = { "coding-agent": "antigravity", "root-conversation": "c" } as const;
    has("one", run("1", { instance: "antigravity" }));
    assert.equal((await ask(antigravity)).action, "refuse");
    assert.deepEqual(await ask(antigravity), { action: "begin" });
    assert.equal(decision("1"), "admitted");
    has("one", run("2", { instance: "antigravity" }), over("1"));
    // The answer of T3 Code comes just after the hook has stopped waiting.
    reading.takes = 320;
    assert.deepEqual(await ask(antigravity), { action: "begin" });
    await sleep(40);
    assert.equal(decision("2"), "admitted");
  });

  test("whose hold is settled long after its hook went lets no other turn through", async () => {
    has("one", null, over("1"));
    const late = Promise.withResolvers<HoldStatus>();
    gateway = () => late.promise;
    const began = Date.now();
    assert.deepEqual(await ask(), { action: "begin" });
    assert.ok(Date.now() - began < 1000, "the hook has its answer in time");
    // By now the run that it was for has come and gone.
    const { now } = Date;
    try {
      Date.now = () => now() + 60_000;
      late.resolve("late");
      await sleep(10);
      gateway = async () => "held";
      has("one", run("3"), over("2"));
      turns.heard("box", [seen("one")]);
      await ask();
      assert.equal(decision("3"), "refused");
    } finally {
      Date.now = now;
    }
  });

  test("of Codex can begin without a hook, so idle conversations are held, and a few are read at a time", async () => {
    for (let index = 0; index < 20; index++) has(`codex-${index}`, null, over(`run-${index}`, { instance: "codex", conversation: `conversation-${index}` }));
    // It was Claude Code's until now. Codex will begin a conversation there, and run its hook for that.
    has("moved", null, over("run-moved"));
    threads.set("moved", { ...threads.get("moved")!, model: { instance: "codex", model: "gpt-6.2-sol" } });
    reading.takes = 5;
    const all = [...threads.keys()].map(seen);
    turns.heard("box", all, true);
    await until(() => new Set(holds.map(({ thread }) => thread)).size === 20);
    assert.ok(reading.most <= 3, `${reading.most} were read at once`);
    assert.deepEqual([...new Set(holds.map(({ waitsUntil }) => waitsUntil))], [null]);
    await until(() => reads.includes("moved"));
    await sleep(20);
    reads.length = 0;
    turns.review();
    await sleep(50);
    assert.deepEqual(reads, [], "what is on hold, and what has nothing to hold, is not read again");
  });

  test("that began in an idle conversation leaves it alone until it has ended", async () => {
    gateway = async () => "busy";
    has("one", null, over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => holds.length === 1);
    await sleep(20);
    turns.review();
    await sleep(20);
    assert.equal(holds.length, 1);
    gateway = async () => "held";
    has("one", null, over("2", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => holds.length === 2);
    assert.notEqual(holds[0]!.id, holds[1]!.id);
  });

  test("that was held goes on once nothing blocks it and the gateway lets it through", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    reads.length = 0;
    await turns.renew();
    await sleep(20);
    assert.deepEqual([reads, sent], [[], []], "nobody looks at it while it is blocked");

    // Xolotl does not say that the hold has ended, and could still refuse what goes on.
    isBlocked = false;
    gateway = async () => Promise.reject(new Error("no answer"));
    turns.review();
    await turns.renew().catch(() => undefined);
    await sleep(20);
    assert.deepEqual(sent, []);
    // Something blocks it again while Broam reads it.
    gateway = async () => "held";
    reading.takes = 30;
    reads.length = 0;
    const renewed = turns.renew();
    await until(() => reads.length > 0);
    isBlocked = true;
    await renewed;
    await sleep(50);
    assert.deepEqual(sent, []);
    // Broam falls behind meanwhile, and cannot tell whether something does.
    isBlocked = false;
    reads.length = 0;
    await turns.renew();
    await until(() => reads.length > 0);
    isCurrent = false;
    await sleep(50);
    assert.deepEqual(sent, []);

    isCurrent = true;
    await turns.renew();
    await until(() => sent.length > 0);
    assert.deepEqual(sent.map(({ command, continues }) => [command, continues]), [["broam:resume:1", "1"]]);
  });

  test("that Broam sent and that is refused before Broam hears that it was taken keeps its thread waiting", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    const answer = Promise.withResolvers<null>();
    takes = () => answer.promise;
    await turns.renew();
    await until(() => sent.length === 1);
    // The run begins, and somebody closes the budget before the next one.
    isBlocked = true;
    await sleep(2);
    has("one", run("2"), over("1"));
    await ask();
    assert.equal(decision("2"), "refused");
    answer.resolve(null);
    await sleep(20);
    assert.deepEqual([store.wait("box", "one")?.run, store.wait("box", "one")?.state], ["2", "waiting"]);
  });

  test("that was held gets no message in the place of a continuation when something blocks it by then, or another run came", async () => {
    const held = async (id: string, before: RunRead | null = null): Promise<void> => {
      isBlocked = true;
      has("one", run(id), before);
      await ask();
      has("one", null, over(id, { limit: { message: "", resetsAt: null } }));
      turns.heard("box", [seen("one")]);
      isBlocked = false;
    };
    await held("1");
    takes = () => {
      isBlocked = true;
      return "no";
    };
    await turns.renew();
    await sleep(30);
    assert.deepEqual([sent.length, turns.held().length], [1, 1]);
    // Something blocks it while the connection to T3 Code is gone.
    const back = Promise.withResolvers<void>();
    [isBlocked, connected] = [false, back.promise];
    await turns.renew();
    await sleep(30);
    isBlocked = true;
    back.resolve();
    await sleep(30);
    assert.equal(sent.length, 1);

    // Somebody else goes on with it.
    isBlocked = false;
    takes = () => {
      has("one", run("2"), over("1", { limit: { message: "", resetsAt: null } }));
      return "This thread can no longer be resumed from that run.";
    };
    await turns.renew();
    await sleep(30);
    assert.deepEqual(sent.map(({ command }) => command), ["broam:resume:1", "broam:resume:1"]);

    // T3 Code takes neither of the two, and a person's run follows later.
    await held("3", over("2"));
    takes = () => "no";
    await turns.renew();
    await until(() => sent.length === 4);
    for (let round = 0; round < 2; round++) await turns.renew();
    await sleep(20);
    assert.deepEqual([sent.length, store.wait("box", "one")?.state], [4, "left"]);
    has("one", run("4"), over("3"));
    threads.set("one", { ...threads.get("one")!, isQueueHeld: true });
    turns.heard("box", [seen("one")]);
    await until(() => store.wait("box", "one") === null);
    assert.deepEqual(released, ["broam:queue:4"]);
  });

  test("that began or was let through while the gateway could still have a hold counts as Broam's refusal when it ends on that hold's time", async () => {
    // The budget opens while the hook waits for its hold, and T3 Code tells something of the thread.
    const slow = Promise.withResolvers<HoldStatus>();
    gateway = () => slow.promise;
    has("one", run("1"));
    turns.heard("box", [seen("one")]);
    const asked = ask({ "waits-for": 1500 });
    await sleep(20);
    isBlocked = false;
    threads.set("one", { ...threads.get("one")!, thread: { ...threads.get("one")!.thread, title: "Checkout" } });
    turns.heard("box", [seen("one")]);
    assert.equal(decision("1"), undefined, "its hook has not been answered");
    slow.resolve("held");
    await asked;
    assert.equal(decision("1"), "refused");

    // Nothing blocks the next one, but Xolotl does not say that the hold has ended.
    gateway = async () => Promise.reject(new Error("no answer"));
    has("one", run("2"), over("1", { limit: { message: "", resetsAt: null } }));
    await ask();
    assert.deepEqual([decision("2"), store.decided("box", "2")?.why === null], ["admitted", false]);
    has("one", null, over("2", { limit: { message: "", resetsAt: Math.ceil(Date.parse(BLOCKED.reopens!.at) / 1000) } }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("2"), store.wait("box", "one")?.run], ["refused", "2"]);

    // One that it did let go met its provider, also when that says the same time.
    gateway = async () => "held";
    await turns.renew();
    has("one", run("3"), over("2"));
    await ask();
    has("one", null, over("3", { limit: { message: "", resetsAt: Math.ceil(Date.parse(BLOCKED.reopens!.at) / 1000) } }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("3"), "admitted");
  });

  test("that the gateway refused is joined to that by its hold and its own time, whatever the clocks say, and only once", async () => {
    const limit = { message: "", resetsAt: null };
    // It is let through because its hold was late, and refused before that was off. Its server's clock is an hour ahead.
    const ahead = 3_600_000;
    gateway = async () => (await sleep(400), "held");
    const times = { askedAt: Date.now() + ahead, began: Date.now() + ahead };
    has("one", run("1", times));
    turns.heard("box", [seen("one")]);
    await ask({ "waits-for": 700 });
    await until(() => decision("1") === "admitted");
    refusals = [{ id: 1, hold: holds.at(-1)!.id, at: Date.now() }];
    has("one", null, over("1", { ...times, endedAt: Date.now() + ahead, limit }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("1"), "admitted", "nobody knows yet that it was refused");
    gateway = async () => "held";
    await turns.renew();
    assert.equal(decision("1"), "refused");

    // The next one meets its provider's limit a moment later.
    isBlocked = false;
    await turns.renew();
    has("one", run("2"), over("1"));
    await ask();
    has("one", null, over("2", { limit }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("2"), "admitted");

    // One waited in the queue while the gateway refused another. Broam was away, and hears of both when it is over.
    has("one", null, over("3", { askedAt: Date.now() - 20_000, began: Date.now() - 1000, limit }));
    store.addRefusals([{ id: 2, hold: holds.at(-1)!.id, at: Date.now() - 15_000 }]);
    turns.heard("box", [seen("one")]);
    assert.equal(decision("3"), undefined);
  });

  test("that nothing blocks is let through for sure only when the gateway has let its conversation go before its hook does", async () => {
    const limit = { message: "", resetsAt: null };
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    const { id: hold } = holds[0]!;
    isBlocked = false;
    // The gateway says that it is off hold when the hook has gone already, and in between it refused the turn.
    const slow = Promise.withResolvers<HoldStatus>();
    gateway = () => slow.promise;
    const question = { "coding-agent": "codex", thread: "one", "waits-for": 600 } as const;
    has("one", run("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await turns.begin("box", { ...question, conversation: "c" });
    refusals = [{ id: 1, hold, at: Date.now() + 1 }];
    await sleep(5);
    has("one", null, over("1", { instance: "codex", limit }));
    slow.resolve("held");
    await sleep(20);
    assert.equal(store.holds().length, 0);
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("1"), store.wait("box", "one")?.run], ["refused", "1"]);

    // T3 Code does not say in time which run it is, while a hold still stands.
    [gateway, isBlocked] = [async () => "held", true];
    turns.heard("box", [{ ...seen("one"), title: "Checkout" }]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    [isBlocked, reading.takes] = [false, 200];
    has("one", run("2", { instance: "codex" }), over("1", { instance: "codex" }));
    await turns.begin("box", { ...question, conversation: "c" });
    await sleep(20);
    turns.heard("box", [seen("one")]);
    assert.match(`${store.decided("box", "2")?.why}`, /off hold/u);
  });

  test("that began after the gateway refused another is not refused by that, and neither is one that was let through because nothing blocked it", async () => {
    const limit = { message: "", resetsAt: null };
    has("one", run("1"));
    await ask();
    const { id: hold } = holds[0]!;
    await sleep(5);
    const at = Date.now();
    await sleep(5);
    has("one", null, over("1", { began: at - 10, limit }));
    turns.heard("box", [seen("one")]);
    // The next one goes ahead in doubt, because the gateway does not answer, and meets its provider's own limit.
    gateway = async () => Promise.reject(new Error("no answer"));
    has("one", run("2"), over("1"));
    turns.heard("box", [seen("one")]);
    await ask();
    has("one", null, over("2", { limit }));
    turns.heard("box", [seen("one")]);
    [gateway, refusals] = [async () => "held", [{ id: 1, hold, at }]];
    await turns.renew();
    assert.equal(store.lastRefusal(), 1);
    assert.deepEqual([decision("2"), store.openRefusals("box", "one")], ["admitted", []]);

    // The gateway's clock is ahead, and says that it refused the next one.
    isBlocked = false;
    has("one", run("3"), over("2"));
    turns.heard("box", [seen("one")]);
    await ask();
    has("one", null, over("3", { limit, endedAt: Date.now() + 100 }));
    turns.heard("box", [seen("one")]);
    refusals = [{ id: 2, hold, at: Date.now() + 50 }];
    await turns.renew();
    assert.deepEqual([decision("3"), store.openRefusals("box", "one"), sent], ["admitted", [], []]);
  });

  test("that is asked for under a hold that stands is not refused by what that refused before", async () => {
    const limit = { message: "", resetsAt: null };
    has("one", run("1"));
    await ask();
    const at = Date.now();
    await sleep(5);
    has("one", null, over("1", { limit }));
    turns.heard("box", [seen("one")]);
    // Xolotl does not answer for the next one in time, which goes ahead and meets its provider's own limit.
    gateway = async () => Promise.reject(new Error("no answer"));
    has("one", run("2"), over("1"));
    turns.heard("box", [seen("one")]);
    await ask();
    const { hold } = store.holds().find(({ hold: { run: of } }) => of?.id === "2")!;
    assert.equal(hold.id, holds[0]!.id);
    has("one", null, over("2", { limit }));
    turns.heard("box", [seen("one")]);
    [gateway, refusals] = [async () => "held", [{ id: 1, hold: hold.id, at }]];
    await turns.renew();
    assert.deepEqual([store.openRefusals("box", "one"), decision("2")], [[], "admitted"]);
  });

  test("that the gateway refused is found by that after a restart, also when Broam had only kept what it said", async () => {
    gateway = () => new Promise(() => undefined);
    const began = Date.now();
    for (const [id, conversation] of [["one", "c"], ["two", "c2"], ["three", "c3"]] as const) {
      has(id, run(`${id}-1`, { conversation, began }));
      void ask({ thread: id, conversation, "waits-for": 1500 });
    }
    await until(() => holds.length > 0 && store.holds().length === 3);
    await turns.stop();
    await sleep(2);
    store.addRefusals(store.holds().map(({ hold: { id } }, index) => ({ id: index + 1, hold: id, at: Date.now() })));
    await sleep(2);
    gateway = async () => "held";
    turns = make();
    // The first is over by now, the second is still shown, and after the third T3 Code has resumed by itself.
    const limit = { message: "", resetsAt: null };
    has("one", null, over("one-1", { began, limit }));
    has("two", run("two-1", { began }));
    has("three", null, over("three-2", { continues: "three-1" }));
    turns.heard("box", ["one", "two", "three"].map(seen), true);
    has("two", null, over("two-1", { began, limit }));
    turns.heard("box", [seen("two")]);
    assert.deepEqual(["one-1", "two-1", "three-1", "three-2"].map(decision), ["refused", "refused", "refused", undefined]);
    assert.deepEqual(["one", "two", "three"].map((id) => [store.wait("box", id)?.state, store.openRefusals("box", id).length]), [["waiting", 0], ["waiting", 0], ["passed", 0]]);
  });

  test("of Codex that the gateway refused before T3 Code says so is not let through for sure when nothing blocks it any more", async () => {
    has("one", null, over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    has("one", run("2", { instance: "codex" }), over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await sleep(5);
    refusals = [{ id: 1, hold: holds[0]!.id, at: Date.now() }];
    isBlocked = false;
    await turns.renew();
    await until(() => store.holds().length === 0);
    has("one", run("2", { instance: "codex", hasWorked: true }), over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("2"), undefined);
    await sleep(2);
    has("one", null, over("2", { instance: "codex", limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("2"), "refused");
  });

  test("that the gateway refused is found by that when T3 Code shows it only afterwards, or as one that was in progress already", async () => {
    const codex = { instance: "codex" };
    const limit = { message: "", resetsAt: null };
    has("one", null, over("1", codex));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    for (const [id, isShown] of [["2", false], ["3", true]] as const) {
      await sleep(2);
      const began = Date.now();
      if (isShown) {
        // The connection to T3 Code was gone when this one began.
        await sleep(10);
        refusals = [{ id: 2, hold: holds[0]!.id, at: began + 5 }];
        has("one", run(id, { ...codex, began }), over("2", codex));
        turns.heard("box", [seen("one")], true);
      } else refusals = [{ id: 1, hold: holds[0]!.id, at: began + 1 }];
      await turns.renew();
      assert.equal(store.openRefusals("box", "one").length, 1);
      await sleep(2);
      has("one", null, over(id, { ...codex, began, limit }));
      turns.heard("box", [seen("one")]);
      assert.deepEqual([decision(id), store.wait("box", "one")?.run], ["refused", id]);
    }
  });

  test("that ends while Broam still waits for the gateway counts as what T3 Code or the gateway said of it", async () => {
    // It got through before its hold was up.
    let answer = Promise.withResolvers<HoldStatus>();
    gateway = () => answer.promise;
    has("one", run("1"));
    turns.heard("box", [seen("one")]);
    let asked = ask({ "waits-for": 1500 });
    await until(() => holds.length === 1);
    has("one", null, over("1", { hasWorked: true }));
    turns.heard("box", [seen("one")]);
    answer.resolve("held");
    await asked;
    assert.deepEqual([decision("1"), store.wait("box", "one")], ["admitted", null]);

    // Its hook went before its hold was up, and that refused it all the same.
    answer = Promise.withResolvers<HoldStatus>();
    has("two", run("2", { conversation: "c2" }));
    turns.heard("box", [seen("two")]);
    asked = ask({ thread: "two", conversation: "c2", "waits-for": 600 });
    await until(() => holds.length === 2);
    await asked;
    await sleep(2);
    refusals = [{ id: 1, hold: holds[1]!.id, at: Date.now() }];
    await sleep(2);
    has("two", null, over("2", { conversation: "c2", limit: { message: "", resetsAt: null }, began: Date.now() - 100 }));
    turns.heard("box", [seen("two")]);
    assert.equal(decision("2"), undefined);
    answer.resolve("held");
    await until(() => store.wait("box", "two") !== null);
    await sleep(20);
    assert.deepEqual([decision("2"), store.wait("box", "two")?.run], ["refused", "2"]);
  });

  test("that was refused before Broam heard from T3 Code that it is in progress is judged once it is over", async () => {
    gateway = () => new Promise(() => undefined);
    has("one", run("1"));
    void ask({ "waits-for": 1500 });
    await until(() => holds.length === 1);
    await turns.stop();
    await sleep(2);
    store.addRefusals([{ id: 1, hold: holds[0]!.id, at: Date.now() }]);
    await sleep(2);
    [gateway, turns] = [async () => "held", make()];
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("1"), store.openRefusals("box", "one").length], [undefined, 1]);
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("1"), store.openRefusals("box", "one").length], ["refused", 0]);
  });

  test("that began while Broam read its idle conversation is not put on hold", async () => {
    has("one", null, over("1", { instance: "codex" }));
    reading.takes = 30;
    turns.heard("box", [seen("one")]);
    await until(() => reads.length === 1);
    isBlocked = false;
    turns.heard("box", [{ ...seen("one"), active: "2", latest: run("2") }]);
    isBlocked = true;
    await sleep(60);
    assert.deepEqual([decision("2"), holds], ["admitted", []]);
  });

  test("that a hold refused which Broam did not know to stand is found by it, also when another run followed", async () => {
    // Broam ended while it asked for the hold. Somebody went on with the thread, and T3 Code started again, before it was back.
    gateway = () => new Promise(() => undefined);
    has("one", run("1"));
    void ask({ "waits-for": 1500 });
    await until(() => holds.length === 1);
    await turns.stop();
    await sleep(2);
    refusals = [{ id: 1, hold: holds[0]!.id, at: Date.now() }];
    [gateway, isBlocked] = [async () => "held", false];
    turns = make();
    has("one", null, over("2", { continues: "1" }));
    threads.set("one", { ...threads.get("one")!, isQueueHeld: true });
    turns.heard("box", [seen("one")], true);
    assert.equal(decision("1"), undefined);
    await turns.renew();
    await until(() => released.length === 1);
    assert.deepEqual([decision("1"), released, store.wait("box", "one")], ["refused", ["broam:queue:2"], null]);
  });

  test("that followed a held one has its queue follow only when nothing blocks the thread right then", async () => {
    has("one", run("1"));
    await ask();
    await sleep(2);
    has("one", null, over("2", { continues: "1" }));
    threads.set("one", { ...threads.get("one")!, isQueueHeld: true });
    turns.heard("box", [seen("one")], true);
    await until(() => turns.held().length === 1);
    assert.deepEqual([store.wait("box", "one")?.state, released], ["passed", []]);
    // It is blocked again, or nobody can tell any more, while Broam reads the thread.
    reading.takes = 30;
    const [close, fallBehind] = [() => (isBlocked = true), () => (isCurrent = false)];
    for (const happens of [close, fallBehind]) {
      [isBlocked, isCurrent, reads.length] = [false, true, 0];
      await turns.renew();
      await until(() => reads.length > 0);
      happens();
      await sleep(50);
      assert.deepEqual([released, turns.held().length], [[], 1]);
    }
    [isCurrent, isBlocked] = [true, true];
    turns.review();
    // It does not wait for the next round.
    isBlocked = false;
    turns.review();
    await until(() => store.wait("box", "one") === null);
    assert.deepEqual([released, turns.held()], [["broam:queue:2"], []]);
  });

  test("that failed after a held one leaves the queue to a person, and nothing waits any more once that is empty", async () => {
    has("one", run("1"));
    await ask();
    isBlocked = false;
    await sleep(2);
    has("one", null, over("2", { isFailed: true, hasWorked: true }));
    threads.set("one", { ...threads.get("one")!, isQueueHeld: true });
    turns.heard("box", [seen("one")]);
    await sleep(20);
    turns.forget();
    await turns.renew();
    await sleep(20);
    assert.equal(store.wait("box", "one")?.state, "passed");
    // T3 Code does not say that a person took the last message out.
    threads.set("one", { ...threads.get("one")!, isQueueHeld: false });
    turns.forget();
    await turns.renew();
    await until(() => store.wait("box", "one") === null);
    assert.deepEqual([released, sent], [[], []]);
  });

  test("that is refused after another keeps its thread waiting since the first", async () => {
    has("one", run("1"));
    await ask();
    store.keepWait({ ...store.wait("box", "one")!, since: 1000 });
    has("one", run("2"), over("1", { limit: { message: "", resetsAt: null } }));
    await ask();
    assert.deepEqual([store.wait("box", "one")?.run, store.wait("box", "one")?.since], ["2", 1000]);
  });

  test("that follows a refused one leaves the queue to whoever stopped it, and to the next one when it failed", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    isCurrent = false;
    const follows = async (rest: Partial<RunRead>): Promise<void> => {
      await sleep(2);
      has("one", null, over(`${Math.random()}`, rest));
      threads.set("one", { ...threads.get("one")!, isQueueHeld: true });
      turns.heard("box", [seen("one")]);
      isCurrent = true;
      await turns.renew();
      await sleep(20);
    };
    await follows({ isFailed: true });
    assert.deepEqual([released, store.wait("box", "one")?.state], [[], "passed"]);
    await follows({});
    assert.deepEqual([released.length, store.wait("box", "one")], [1, null]);

    isBlocked = true;
    has("one", run("5"));
    await ask();
    has("one", null, over("5", { limit: { message: "", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    await follows({ isStopped: true });
    assert.deepEqual([released.length, store.wait("box", "one")], [1, null]);
  });

  test("that was held goes on once, and a paused one that nothing blocks any more counts as let through", async () => {
    has("one", run("1", { instance: "antigravity", isWake: true }));
    const antigravity = { "coding-agent": "antigravity", "root-conversation": "c" } as const;
    assert.match(JSON.stringify(await ask(antigravity)), /Start nothing/u);
    assert.equal(decision("1"), "paused");
    isBlocked = false;
    assert.deepEqual(await ask(antigravity), { action: "begin" });
    assert.equal(decision("1"), "admitted");

    isBlocked = true;
    has("one", run("2", { instance: "antigravity" }), over("1"));
    assert.match(JSON.stringify(await ask(antigravity)), /RESOURCE_EXHAUSTED/u);
    has("one", null, over("2", { instance: "antigravity", canResume: false, limit: { message: "Checkout has used its 40% of Claude's week. Resets in 1h0m0s", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual(turns.held().map(({ after: { run: id } }) => id), ["2"]);
    isBlocked = false;
    for (let round = 0; round < 3; round++) await turns.renew();
    await until(() => sent.length > 0);
    await turns.renew();
    assert.deepEqual(sent.map(({ command, continues }) => [command, continues]), [["broam:message:2", null]]);
  });
});
