import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { until } from "../../tests/until.ts";
import type { ActiveOverride } from "../allowances/overrides.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { CodingAgent, TurnAnswer, TurnRequest } from "../interface/http-api.generated.ts";
import { WEEK } from "../pools/types.ts";
import { sessionDigest } from "../sources/sessions.ts";
import type { HoldStatus } from "../sources/xolotl.ts";
import type { StoredMove, StoredNeed } from "../store/store.ts";
import { TurnStore } from "../store/turn-store.ts";
import { continuationOf, idsAfter, idsOfAutoMove, idsOfMove, idsOfOverride, isAutomationRun, planGoOn } from "./going-on.ts";
import { AFTER_ASK_CARRY_ON, ASK_END_REASON, idsOfNeed, OVERRIDE_AFTER_ASK_CARRY_ON } from "./need.ts";
import { dueQuestionOf, holdOf, idsOfAsked, isCarryOnHeldBack, isQuestionSatisfied } from "./question.ts";
import { Turns, unseen, type Parts } from "./turns.ts";
import type { GoOn, Hold, RunRead, ThreadRead, ThreadSeen } from "./types.ts";
import { CARRY_ON, OVERRIDE_CARRY_ON, RESUME } from "./words.ts";

const AGENTS: Record<string, CodingAgent> = { claudeAgent: "claude-code", claude_work: "claude-code", codex: "codex", antigravity: "antigravity" };
const BLOCKED: Decision = { reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week", pool: "claude/7d" }], reopens: { at: new Date(Date.now() + 3_600_000).toISOString(), about: false }, budget: "checkout", loans: {}, overrides: [] };
const OPEN: Decision = { reasons: [], reopens: null, budget: "checkout", loans: {}, overrides: [] };

suite("a turn", () => {
  let store: TurnStore;
  let turns: Turns;
  let isBlocked: boolean;
  /** What can be borrowed when the budget is on a loan, before what runs have claimed. Each is expected to use 0.75. */
  let room: number | null;
  /** What is said of a turn that something blocks, and open overrides on an admitted turn. */
  let blocked: Decision;
  let overrides: readonly ActiveOverride[];
  let through: number;
  let isLimited: boolean;
  let isCurrent: boolean;
  /** Whether T3 Code does not answer when it is asked for a thread. */
  let isSilent: boolean;
  /** The threads for which T3 Code's answer takes longer than Broam waits. */
  const long = new Set<string>();
  const threads = new Map<string, ThreadRead>();
  let reads: string[];
  /** How many threads are being read, and the most that ever were. */
  let reading: { now: number; most: number; takes: number };
  let holds: Hold[];
  let gateway: (set: readonly Hold[]) => Promise<HoldStatus>;
  /** Starts Broam's part of turns, also once more on the same store. */
  let make: (extra?: Partial<Parts>) => Turns;
  let sent: GoOn[];
  /** The workspaces whose server is gone. */
  const gone = new Set<string>();
  /** Why T3 Code does not take one of them, or `null`. */
  let takes: (one: GoOn) => string | null | Promise<string | null>;
  /** The commands that had T3 Code let a queue go on. */
  let released: string[];
  let said: string[];

  beforeEach(() => {
    threads.clear();
    isSilent = false;
    long.clear();
    [store, isBlocked, isLimited, isCurrent, reads, reading, holds, sent, released, said] = [new TurnStore(null), true, true, true, [], { now: 0, most: 0, takes: 0 }, [], [], [], []];
    gateway = async () => "held";
    [room, through, blocked, overrides] = [null, 0, BLOCKED, []];
    takes = () => null;
    gone.clear();
    make = (extra = {}) => new Turns({
      store,
      known: { thread: () => undefined, threadOf: () => null, workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }] },
      meet: () => undefined,
      xolotl: {
        hold: async (set) => {
          holds.push(...set.filter(({ isUp }) => !isUp));
          const status = await gateway(set);
          return new Map(set.map(({ id }) => [id, status]));
        },
      },
      server: (workspace) => ({
        get isConnected() {
          return !gone.has(workspace);
        },
        agentOf: (instance) => AGENTS[instance] ?? null,
        read: async (id, signal) => {
          reads.push(id);
          if (long.has(id)) await sleep(60_000, undefined, { signal });
          if (isSilent) throw new Error("no answer");
          reading.most = Math.max(reading.most, ++reading.now);
          await sleep(reading.takes);
          reading.now--;
          return threads.get(id) ?? null;
        },
        instances: Object.keys(AGENTS).map((instance) => ({ instance, name: instance, provider: (instance === "codex" ? "codex" : instance === "antigravity" ? "antigravity" : "claude") as "claude" | "codex" | "antigravity", isAvailable: true, models: [], defaultModel: null })),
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
      through: () => through,
      blockers: () => (workspace, thread, agent) => {
        if (room === null || agent === null) return isBlocked && agent !== null ? blocked : { ...OPEN, overrides };
        const others = turns.claims().filter((claim) => claim.endedAt !== null || claim.workspace !== workspace || claim.thread !== thread);
        return others.reduce((left, { parts }) => left - parts["claude/7d"]!, room) > 0 ? { ...OPEN, loans: { "claude/7d": 0.75 }, overrides } : BLOCKED;
      },
      log: { good: () => undefined, bad: (_system, text) => void said.push(text), plain: () => undefined },
      now: () => Math.floor(Date.now() / 1000),
      ...extra,
    });
    turns = make();
  });
  afterEach(async () => {
    await turns.stop();
    store.close();
  });

  const run = (id: string, rest: Partial<RunRead> = {}): RunRead => ({ id, hasBegun: true, isOver: false, askedAt: Date.now(), began: Date.now(), endedAt: null, limit: null, isFailed: rest.limit != null, isStopped: false, instance: "claudeAgent", model: "claude-opus-5-6", conversation: "c", message: `message of ${id}`, createdBy: "user", scheduledTaskId: null, isWake: false, isPrompt: true, continues: null, hasWorked: false, canResume: true, ...rest });
  const over = (id: string, rest: Partial<RunRead> = {}): RunRead => run(id, { isOver: true, endedAt: Date.now(), ...rest });
  const has = (id: string, present: RunRead | null, last: RunRead | null = null, workspace = "box"): void => {
    const { instance, model } = present ?? last ?? run("none");
    const runs = [last, present].filter((one): one is RunRead => one !== null && one !== last ? true : one === last && last !== null);
    threads.set(id, { thread: { workspace, id, project: "shop", title: id, parent: null, group: null, latestRun: null, latestRunAt: null }, model: { instance, model }, present, last, runs, conversations: [present, last].flatMap((one) => (one?.conversation ? [{ id: one.conversation, isOwn: true }] : [])), run: (one) => [present, last].find((there) => there?.id === one) ?? null, limited: [last].filter((one) => one?.limit != null) as RunRead[], isQueueHeld: false, isGone: false });
  };
  const seen = (id: string): ThreadSeen => {
    const { thread: { latestRun: _, latestRunAt: __, ...thread }, model, present, last, isQueueHeld } = threads.get(id)!;
    return { ...thread, model, active: present?.id ?? null, latest: present ?? last, isQueueWaiting: isQueueHeld && present === null, isGone: false };
  };
  const ask = (rest: Partial<TurnRequest> = {}): Promise<TurnAnswer> => turns.begin("box", { "coding-agent": "claude-code", conversation: "c", thread: "one", "waits-for": 800, ...rest });
  const LIMIT = { message: "", resetsAt: null };
  /** Has T3 Code hold messages in the queue of a thread. */
  const holdsQueue = (id: string, rest: Partial<ThreadRead> = {}): void => void threads.set(id, { ...threads.get(id)!, isQueueHeld: true, ...rest });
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
    has("one", null, over("1", { limit: LIMIT }));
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
    has("one", null, over("1", { limit: LIMIT }));
    await turns.renew();
    await until(() => sent.length === 1);
  });

  test("that nobody asked for is found when it has been going for a minute", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      turns.heard("box", [], true);
      has("one", run("1"));
      turns.heard("box", [seen("one")]);
      await turns.renew();
      assert.deepEqual(store.asking("box"), []);
      const since = Math.floor(Date.now() / 1000);
      mock.timers.tick(60_000);
      await turns.renew();
      await sleep(20);
      assert.deepEqual({ ...store.asking("box")[0] }, { instance: "claudeAgent", at: 0, unasked: 1, since, latest: since });
      // What was in progress when Broam came can have begun while it was away.
      has("two", run("2"));
      turns.heard("box", [seen("one"), seen("two")], true);
      mock.timers.tick(60_000);
      await turns.renew();
      await sleep(20);
      assert.equal(store.asking("box")[0]!.unasked, 1);
      // It is over, and T3 Code says only that its thread is there no more.
      has("three", run("3"));
      turns.heard("box", [seen("three")]);
      has("three", null, over("3", { hasWorked: true }));
      turns.heard("box", [], false, ["three"]);
      await sleep(20);
      assert.equal(store.asking("box")[0]!.unasked, 2);
    } finally {
      mock.timers.reset();
    }
  });

  test("asks for the provider instance of its thread, also in a subagent, and for all of its coding agent while that is not known", async () => {
    const holding = (): string[] => turns.instancesOf("box").filter(({ state }) => state === "holding").map(({ instance }) => instance);
    isLimited = false;
    has("one", run("1"));
    turns.heard("box", [seen("one")]);
    await ask({ conversation: "subagent", "root-conversation": "c" });
    assert.deepEqual(holding(), ["claudeAgent"]);
    // The thread was set to another provider since.
    await ask({ "coding-agent": "codex" });
    assert.deepEqual(holding(), ["claudeAgent", "codex"]);
    await ask({ trial: true });
    assert.deepEqual(holding(), []);
    await ask({ thread: "new" });
    assert.deepEqual(holding(), ["claudeAgent", "claude_work"]);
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

  test("of Codex is quiet since it began, however late Broam hears of that, and whether or not its server's clock is ahead", async () => {
    const ahead = 3_600_000;
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => holds.length === 1);
    assert.ok(Math.abs(holds[0]!.quietSince! - Date.now()) < 200);
    const question = { "coding-agent": "codex", conversation: "c", "waits-for": 1900 } as const;
    has("one", run("1", { instance: "codex", askedAt: Date.now() + ahead, began: Date.now() + ahead }), over("0", { instance: "codex", endedAt: Date.now() + ahead }));
    turns.heard("box", [seen("one")]);
    const saw = Date.now();
    await sleep(30);
    await turns.begin("box", question);
    assert.ok(Math.abs(holds.at(-1)!.quietSince! - saw) < 20, `${holds.at(-1)!.quietSince! - saw}`);
    // It can have sent something of its own since it began, as when it compacts its conversation.
    const began = Date.now() - 5000;
    has("one", run("2", { instance: "codex", began }), over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await turns.begin("box", question);
    assert.equal(holds.at(-1)!.quietSince, began);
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
    // One that its hook refused, and that ended on another limit, had gone ahead as well.
    reading.takes = 0;
    has("one", run("3", { instance: "antigravity" }), over("2"));
    assert.equal((await ask(antigravity)).action, "refuse");
    has("one", null, over("3", { instance: "antigravity", limit: { message: "Individual quota reached", resetsAt: null } }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("3"), store.wait("box", "one")], ["admitted", null]);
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
    has("one", null, over("1", { limit: LIMIT }));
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

  /** Has threads that are held in this order, each in a workspace, and opens the budget without telling anybody. */
  let since = 0;
  const held = async (...ids: readonly (readonly [string, string])[]): Promise<void> => {
    for (const [id, workspace] of ids) {
      has(id, null, over(`${id}-1`, { limit: LIMIT }), workspace);
      store.decide({ workspace, thread: id, run: `${id}-1`, decision: "refused", at: 0, why: null, clearSince: null }, { workspace, thread: id, run: `${id}-1`, began: 0, state: "waiting", since: since++, pool: "claude/7d", reasons: [], reopens: null, model: null });
      turns.heard(workspace, [seen(id)]);
    }
    [isBlocked, reads.length] = [false, 0];
  };
  /** Has twenty seconds of patience go by in one. */
  const hurry = (): (() => void) => {
    const { timeout } = AbortSignal;
    const { mock: hurried } = mock.method(AbortSignal, "timeout", (milliseconds: number) => timeout.call(AbortSignal, milliseconds / 20));
    return () => hurried.restore();
  };

  test("that was held goes on by an answer that comes at once, and one that takes long keeps the next ones waiting for three looks", async () => {
    const calm = hurry();
    try {
      long.add("one");
      await held(["one", "box"], ["two", "box"], ["three", "box"]);
      turns.review();
      await until(() => sent.length === 2);
      const round = ["one", "one", "one", "two", "two", "three", "three"];
      assert.deepEqual([reads, sent.map(({ thread }) => thread)], [round, ["two", "three"]]);
      assert.ok(said.some((text) => /takes too long to say how the thread one stands/u.test(text)));
      turns.review();
      await sleep(20);
      assert.deepEqual(reads, round, "it has another turn only in the next round");
      // Another round is due long before this one is done, and does not begin in the middle of it.
      isBlocked = true;
      await held(["four", "box"], ["five", "box"]);
      const due = setInterval(() => void turns.renew(), 20);
      await until(() => sent.length === 4);
      clearInterval(due);
      assert.deepEqual(reads.slice(0, 7), ["one", "one", "one", "four", "four", "five", "five"]);
      long.clear();
      await turns.renew();
      await until(() => sent.length === 5);
    } finally {
      calm();
    }
  });

  test("that was held goes on at once although an older one waits for a server that is gone or slow", async () => {
    long.add("slow");
    gone.add("laptop");
    await held(["away", "laptop"], ["slow", "tower"], ["two", "box"]);
    turns.review();
    await until(() => sent.length === 1, 1500);
    assert.deepEqual([sent[0]!.thread, reads.filter((id) => id !== "slow")], ["two", ["two", "two"]], "nobody asks a server that is gone");
    // Its threads have not had their turn, so they need not wait for the next round.
    gone.clear();
    turns.review();
    await until(() => sent.length === 2, 1500);
    assert.equal(sent[1]!.thread, "away");
  });

  test("of Codex that is idle is put on hold although those of another workspace take long", async () => {
    const codex = { instance: "codex" };
    gone.add("laptop");
    for (let index = 0; index < 5; index++) {
      long.add(`slow-${index}`);
      has(`slow-${index}`, null, over(`${index}`, codex), "tower");
      has(`away-${index}`, null, over(`a${index}`, codex), "laptop");
    }
    has("two", null, over("2", codex));
    turns.heard("tower", ["slow-0", "slow-1", "slow-2", "slow-3", "slow-4"].map(seen));
    turns.heard("laptop", ["away-0", "away-1"].map(seen));
    turns.heard("box", [seen("two")]);
    await until(() => holds.length === 1, 1500);
    assert.deepEqual([holds[0]!.thread, reads], ["two", ["slow-0", "slow-1", "slow-2", "two"]]);
  });

  test("of Codex whose conversation is new is found although another thread takes long", async () => {
    const codex = { instance: "codex" };
    long.add("one");
    has("one", run("1", { ...codex, conversation: "c1" }));
    has("two", run("2", { ...codex, conversation: "c2" }));
    turns.heard("box", [seen("one"), seen("two")]);
    await turns.begin("box", { "coding-agent": "codex", conversation: "c2", "waits-for": 1500 });
    assert.equal(decision("2"), "refused");
  });

  test("that Broam sent and that is refused before Broam hears that it was taken keeps its thread waiting", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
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
    const isHeld = async (id: string, before: RunRead | null = null): Promise<void> => {
      isBlocked = true;
      has("one", run(id), before);
      await ask();
      has("one", null, over(id, { limit: LIMIT }));
      turns.heard("box", [seen("one")]);
      isBlocked = false;
    };
    await isHeld("1");
    takes = () => {
      isBlocked = true;
      return "no";
    };
    await turns.renew();
    await sleep(30);
    assert.deepEqual([sent.length, turns.held().length], [1, 1]);
    // The connection to T3 Code goes while Broam reads the thread, and what is sent then goes out when it is back.
    [isBlocked, reading.takes, reads.length] = [false, 30, 0];
    await turns.renew();
    await until(() => reads.length === 2);
    gone.add("box");
    await sleep(50);
    assert.equal(sent.length, 1);
    gone.clear();
    reading.takes = 0;

    // Somebody else goes on with it, and is done before T3 Code refuses what Broam sends.
    isBlocked = false;
    takes = () => {
      has("one", null, over("2"));
      return "This thread can no longer be resumed from that run.";
    };
    await turns.renew();
    await sleep(30);
    assert.deepEqual(sent.map(({ command }) => command), ["broam:resume:1", "broam:resume:1"]);

    // T3 Code takes neither of the two, and a person's run follows later.
    await isHeld("3", over("2"));
    takes = () => "no";
    await turns.renew();
    await until(() => sent.length === 4);
    for (let round = 0; round < 2; round++) await turns.renew();
    await sleep(20);
    assert.deepEqual([sent.length, store.wait("box", "one")?.state], [4, "left"]);
    has("one", run("4"), over("3"));
    turns.heard("box", [seen("one")]);
    await sleep(20);
    assert.deepEqual([released, store.wait("box", "one")?.state], [[], "passed"], "nobody knows yet whether it gets through");
    has("one", null, over("4"));
    holdsQueue("one");
    turns.heard("box", [seen("one")]);
    await until(() => store.wait("box", "one") === null);
    assert.deepEqual(released, ["broam:queue:4"]);
  });

  test("that ended on a limit counts as refused when a hold can have refused it, whatever that limit says", async () => {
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
    has("one", run("2"), over("1", { limit: LIMIT }));
    await ask();
    assert.match(`${decision("2")} ${store.decided("box", "2")?.why}`, /^admitted .*off hold/u);
    has("one", null, over("2", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("2"), store.wait("box", "one")?.run], ["refused", "2"]);

  });

  test("that the gateway let go before its hook did met its provider, also when a hold still stood as it began", async () => {
    const codex = { instance: "codex" };
    has("one", null, over("0", codex));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    isBlocked = false;
    has("one", run("1", codex), over("0", codex));
    turns.heard("box", [seen("one")]);
    await sleep(2);
    await turns.begin("box", { "coding-agent": "codex", conversation: "c", thread: "one", "waits-for": 1500 });
    assert.equal(store.holds().length, 0);
    has("one", null, over("1", { ...codex, began: threads.get("one")!.present!.began, limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("1"), store.wait("box", "one")], ["admitted", null]);
  });

  test("is judged by when T3 Code says that it began and ended, and not by when Broam hears of it", async () => {
    const codex = { instance: "codex" };
    const at = Date.now();
    /** Puts an idle conversation of Codex on hold, ends that, and gives a time in between. */
    const stood = async (id: string): Promise<number> => {
      isBlocked = true;
      has(id, null, over(`${id}-0`, { ...codex, conversation: id, began: at - 10, endedAt: at - 5 }));
      turns.heard("box", [seen(id)]);
      await until(() => store.holds().some(({ hold: { thread }, state }) => thread === id && state === "up"));
      const during = Date.now();
      await sleep(5);
      isBlocked = false;
      await turns.renew();
      assert.equal(store.holds().length, 0);
      await sleep(2);
      return during;
    };
    // Codex begins one without its hook, and Xolotl refuses it. Broam hears of both when the budget is open and the hold is gone.
    const during = await stood("late");
    has("late", run("late-1", { ...codex, began: during }), over("late-0", codex));
    turns.heard("box", [seen("late")]);
    assert.equal(decision("late-1"), undefined, "that nothing blocks it now says nothing");
    turns.heard("box", [{ ...seen("late"), latest: null }]);
    assert.equal(decision("late-1"), undefined, "when a message waits behind it, the list does not say when it began");
    has("late", null, over("late-1", { ...codex, began: during, endedAt: during + 1, limit: LIMIT }));
    turns.heard("box", [seen("late")]);
    assert.deepEqual([decision("late-1"), store.wait("box", "late")?.run], ["refused", "late-1"]);

    // One that began after the hold was gone, or was over before it was asked for, met its provider.
    await stood("after");
    await sleep(2);
    has("after", null, over("after-1", { ...codex, began: Date.now(), limit: LIMIT }));
    turns.heard("box", [seen("after")]);
    await stood("before");
    has("before", null, over("before-1", { ...codex, began: at - 4, endedAt: at - 3, limit: LIMIT }));
    turns.heard("box", [seen("before")]);
    assert.deepEqual([decision("after-1"), decision("before-1"), store.wait("box", "after"), store.wait("box", "before")], [undefined, undefined, null, null]);

    // Its server's clock is an hour ahead. It cannot have begun after Broam saw it.
    has("ahead", null, over("ahead-0", { ...codex, conversation: "ahead" }));
    isBlocked = true;
    turns.heard("box", [seen("ahead")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    const ahead = Date.now() + 3_600_000;
    has("ahead", run("ahead-1", { ...codex, askedAt: ahead, began: ahead }), over("ahead-0", codex));
    turns.heard("box", [seen("ahead")]);
    isBlocked = false;
    await turns.renew();
    has("ahead", null, over("ahead-1", { ...codex, askedAt: ahead, began: ahead, endedAt: ahead + 5, limit: LIMIT }));
    turns.heard("box", [seen("ahead")]);
    assert.equal(decision("ahead-1"), "refused");
  });

  test("that was let through can still be refused by a hold that its hook did not wait for, or that was asked for since", async () => {
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    isBlocked = false;
    // The gateway says that it is off hold when the hook has gone already.
    const slow = Promise.withResolvers<HoldStatus>();
    gateway = () => slow.promise;
    const question = { "coding-agent": "codex", thread: "one", "waits-for": 600 } as const;
    has("one", run("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await turns.begin("box", { ...question, conversation: "c" });
    await sleep(5);
    has("one", null, over("1", { instance: "codex", limit: LIMIT }));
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

    // One begins, and is let through, while Broam reads the idle thread to put it on hold.
    has("two", null, over("3", { instance: "codex", conversation: "c2" }));
    [isBlocked, reading.takes, reads.length] = [true, 30, 0];
    turns.heard("box", [seen("two")]);
    await until(() => reads.includes("two"));
    isBlocked = false;
    const began = run("4", { instance: "codex", conversation: "c2" });
    turns.heard("box", [{ ...seen("two"), active: "4", latest: began }]);
    assert.equal(decision("4"), "admitted");
    isBlocked = true;
    await until(() => store.holds().some(({ hold: { thread }, state }) => thread === "two" && state === "up"));
    has("two", null, over("4", { instance: "codex", conversation: "c2", began: began.began, limit: LIMIT }));
    turns.heard("box", [seen("two")]);
    assert.equal(decision("4"), "refused");
  });

  test("that Broam sent and that its provider refused is not tried again, whatever its server's clock says", async () => {
    const behind = 200;
    const at = (): Partial<RunRead> => ({ instance: "codex", askedAt: Date.now() - behind, began: Date.now() - behind, endedAt: Date.now() - behind });
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    // By its clock, whatever begins in the next moment began while the hold still stood.
    await sleep(300);
    store.decide({ workspace: "box", thread: "one", run: "1", decision: "refused", at: 0, why: null, clearSince: null }, { workspace: "box", thread: "one", run: "1", began: 0, state: "waiting", since: 0, pool: "codex/7d", reasons: [], reopens: null, model: null });
    has("one", null, over("1", { ...at(), limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    await turns.renew();
    await until(() => sent.length === 1);
    has("one", null, over("2", { ...at(), limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    for (let round = 0; round < 3; round++) await turns.renew();
    await sleep(20);
    assert.deepEqual([sent.map(({ command }) => command), decision("2"), store.wait("box", "one")], [["broam:resume:1"], undefined, null]);
  });

  test("that a person began while Broam was about to go on is refused by the hold that stood then", async () => {
    has("one", null, over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    has("one", run("1", { instance: "codex" }), over("0", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await sleep(2);
    has("one", null, over("1", { instance: "codex", limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("1"), "refused");
    // Codex begins the person's without a hook. T3 Code has it at once, and its list is late.
    const began = Date.now();
    await sleep(5);
    const refused = over("2", { instance: "codex", began, endedAt: began + 2, limit: LIMIT });
    isBlocked = false;
    reads.length = 0;
    const freed = Promise.withResolvers<HoldStatus>();
    gateway = () => freed.promise;
    turns.review();
    await sleep(20);
    assert.equal(reads.length, 1);
    has("one", null, refused);
    freed.resolve("held");
    await until(() => reads.length === 2);
    await sleep(20);
    assert.deepEqual([sent, store.holds().length], [[], 0]);
    turns.heard("box", [seen("one")]);
    await until(() => sent.length === 1);
    assert.deepEqual([decision("2"), sent[0]!.command], ["refused", "broam:resume:2"]);
  });

  test("that was over before a hook asked is not what that hook asked for, however late T3 Code tells of it", async () => {
    has("one", null, over("1", { limit: LIMIT }));
    await sleep(2);
    // Background work wakes Claude Code, whose hook asks before there is a run.
    await ask();
    turns.heard("box", [seen("one")]);
    assert.equal(decision("1"), undefined);
    has("one", run("2"), over("1"));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("2"), "refused");
  });

  test("that background work began keeps its hook's answer, however late T3 Code tells of it", async () => {
    has("one", null, over("1"));
    await sleep(2);
    await ask();
    // It begins, is refused and ends, and a person's follows once the budget is open. T3 Code's list has told of neither.
    await sleep(2);
    has("one", run("3"), over("2", { limit: LIMIT }));
    isBlocked = false;
    await ask();
    assert.deepEqual([decision("2"), decision("3")], ["refused", "admitted"]);
  });

  test("that was refused is found after a restart, also behind another one when a queue waits", async () => {
    gateway = () => new Promise(() => undefined);
    const began = Date.now();
    const all = [["over", "c"], ["shown", "c2"], ["queue", "c3"], ["done", "c4"]] as const;
    for (const [id, conversation] of all) {
      has(id, run(`${id}-1`, { conversation, began }));
      void ask({ thread: id, conversation, "waits-for": 1500 });
    }
    await until(() => store.holds().length === all.length);
    await turns.stop();
    await sleep(2);
    const endedAt = Date.now();
    await sleep(2);
    [gateway, turns] = [async () => "held", make()];
    // The first is over by now, the second is still shown, and after the others T3 Code has resumed by itself. It holds the queue of one of them.
    has("over", null, over("over-1", { began, endedAt, limit: LIMIT }));
    has("shown", run("shown-1", { began }));
    has("queue", null, over("queue-2", { continues: "queue-1" }));
    holdsQueue("queue", { limited: [over("queue-1", { began, endedAt, limit: LIMIT })] });
    has("done", null, over("done-2", { continues: "done-1" }));
    reads.length = 0;
    isSilent = true;
    turns.heard("box", all.map(([id]) => seen(id)), true);
    await sleep(20);
    isSilent = false;
    turns.review();
    has("shown", null, over("shown-1", { began, limit: LIMIT }));
    turns.heard("box", [seen("shown")]);
    await until(() => turns.held().length === 3);
    assert.deepEqual(["over-1", "shown-1", "queue-1", "queue-2", "done-1"].map(decision), ["refused", "refused", "refused", undefined, undefined]);
    assert.deepEqual(["over", "shown", "queue", "done"].map((id) => store.wait("box", id)?.state), ["waiting", "waiting", "passed", undefined]);
    // "shown" is read once on reconnect because its run is still in progress; "over" and "done" are never read.
    assert.deepEqual([reads, released], [["shown", "queue", "queue"], []], "nobody asks where nothing waits");
    isBlocked = false;
    await turns.renew();
    await until(() => released.length === 1 && store.wait("box", "queue") === null);
    assert.deepEqual(released, ["broam:queue:queue-2"]);
  });

  test("that ends while Broam still waits for the gateway counts as what T3 Code said of it", async () => {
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
    has("two", null, over("2", { conversation: "c2", limit: LIMIT, began: Date.now() - 100 }));
    turns.heard("box", [seen("two")]);
    assert.equal(decision("2"), "refused");
    store.keepWait({ ...store.wait("box", "two")!, since: 1000 });
    answer.resolve("held");
    await until(() => store.wait("box", "two") !== null);
    await sleep(20);
    assert.deepEqual([decision("2"), store.wait("box", "two")?.run, store.wait("box", "two")?.since], ["refused", "2", 1000]);
  });

  test("that followed a held one has its queue follow only when nothing blocks the thread right then", async () => {
    has("one", run("1"));
    await ask();
    await sleep(2);
    has("one", null, over("2", { continues: "1" }));
    holdsQueue("one");
    turns.heard("box", [seen("one")], true);
    reads.length = 0;
    await turns.renew();
    await sleep(20);
    assert.deepEqual([store.wait("box", "one")?.state, turns.held().length, reads, released], ["passed", 1, [], []], "nobody looks at it while it is blocked");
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
    [isCurrent, isBlocked] = [true, false];
    await turns.renew();
    await until(() => store.wait("box", "one") === null);
    assert.deepEqual([released, turns.held()], [["broam:queue:2"], []]);
  });

  test("that failed after a held one leaves the queue to a person, and nothing waits any more once that is empty", async () => {
    has("one", run("1"));
    await ask();
    isBlocked = false;
    await sleep(2);
    has("one", null, over("2", { isFailed: true, hasWorked: true }));
    holdsQueue("one");
    turns.heard("box", [seen("one")]);
    for (let round = 0; round < 3; round++) await turns.renew();
    await sleep(20);
    assert.deepEqual([store.wait("box", "one")?.state, turns.held(), reads.length], ["passed", [], 2], "it is looked at once");
    // A person takes the last message out.
    threads.set("one", { ...threads.get("one")!, isQueueHeld: false });
    turns.heard("box", [seen("one")]);
    assert.deepEqual([store.wait("box", "one"), released, sent], [null, [], []]);
  });

  test("that ended in the millisecond in which a refused one began does not count as following it", async () => {
    const began = Date.now();
    has("one", run("2", { began }));
    await ask();
    has("one", null, over("1", { began, endedAt: began, isFailed: true }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([store.wait("box", "one")?.run, store.wait("box", "one")?.state], ["2", "waiting"]);
  });

  test("of one coding agent is not refused by a hold of another's conversation in the same thread", async () => {
    has("one", null, over("1", { instance: "codex" }));
    turns.heard("box", [seen("one")]);
    await until(() => store.holds().some(({ state }) => state === "up"));
    await sleep(2);
    has("one", null, over("2", { conversation: "c2", limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.deepEqual([decision("2"), store.holds().length], [undefined, 1]);
  });

  test("that is refused after another keeps its thread waiting since the first", async () => {
    has("one", run("1"));
    await ask();
    store.keepWait({ ...store.wait("box", "one")!, since: 1000 });
    has("one", run("2"), over("1", { limit: LIMIT }));
    await ask();
    assert.deepEqual([store.wait("box", "one")?.run, store.wait("box", "one")?.since], ["2", 1000]);
  });

  test("that follows a refused one leaves the queue to whoever stopped it, and to the next one when it failed", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    isCurrent = false;
    const follows = async (rest: Partial<RunRead>): Promise<void> => {
      await sleep(2);
      has("one", null, over(`${Math.random()}`, rest));
      holdsQueue("one");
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
    has("one", null, over("5", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    await follows({ isStopped: true });
    assert.deepEqual([released.length, store.wait("box", "one")], [1, null]);
  });

  test("on a loan sets aside its room before anything else is decided: the last point is for two of 0.75 that are asked for at once, and a third waits", async () => {
    has("one", run("1"));
    has("two", run("2", { conversation: "c2" }));
    has("three", run("3", { conversation: "c3" }));
    // The first conversation is still on hold, and the gateway takes its time to let it go.
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    has("one", run("4"), over("1", { limit: LIMIT }));
    room = 1;
    gateway = async () => (await sleep(100), "held");
    await Promise.all([ask(), ask({ thread: "two", conversation: "c2" }), ask({ thread: "three", conversation: "c3" })]);
    assert.deepEqual([decision("4"), decision("2"), decision("3")], ["admitted", "admitted", "refused"]);
    assert.deepEqual(turns.claims().map(({ thread, run: of, isRunning }) => [thread, of, isRunning]), [["one", "4", false], ["two", "2", false]], "T3 Code has not shown their runs yet");
    turns.heard("box", [seen("one"), seen("two")]);
    assert.deepEqual(turns.claims().map(({ isRunning }) => isRunning), [true, true]);
    gone.add("box");
    assert.deepEqual(turns.claims().map(({ isRunning }) => isRunning), [false, false], "nobody can say what a server does that is gone");
    gone.clear();

    // What it was expected to use is free again once that is measured, and a restart changes nothing about it.
    has("two", null, over("2", { conversation: "c2" }));
    turns.heard("box", [seen("two")]);
    await turns.stop();
    turns = make();
    assert.deepEqual(turns.claims().map(({ isRunning }) => isRunning), [false, false], "their server has not shown anything since the restart");
    through = Math.floor(Date.now() / 1000) + 600;
    assert.deepEqual(turns.claims().map(({ thread }) => thread), ["one"]);
    // An archived thread omitted from a full snapshot keeps its active claim after inspection; once deleted, inspection ends it.
    turns.heard("box", [], true);
    await sleep(40);
    assert.deepEqual(turns.claims().map(({ thread }) => thread), ["one"], "archived/unlisted thread with active run keeps its loan claim after detail read");
    threads.delete("one");
    turns.heard("box", [], true);
    await until(() => turns.claims().length === 0);
    assert.deepEqual(turns.claims(), []);
  });

  test("that goes on after it was held takes its room as well, in whichever workspace, and gives it back when T3 Code does not take it", async () => {
    for (const [id, workspace] of [["one", "box"], ["two", "tower"], ["three", "laptop"]] as const) {
      has(id, run(id, { conversation: id }), null, workspace);
      await turns.begin(workspace, { "coding-agent": "claude-code", conversation: id, thread: id, "waits-for": 800 });
      has(id, null, over(id, { conversation: id, limit: LIMIT }), workspace);
      turns.heard(workspace, [seen(id)]);
    }
    assert.equal(turns.held().length, 3);
    room = 1;
    await turns.renew();
    await until(() => sent.length === 2);
    await sleep(50);
    assert.deepEqual([sent.length, turns.held().length, turns.claims().map(({ run: of, isRunning }) => [of, isRunning])], [2, 1, [[null, false], [null, false]]], "their room is set aside, and nobody has seen their runs");
    // Their runs begin, and end without having used anything.
    const left = turns.held()[0]!.seen;
    for (const { thread } of [...sent]) {
      const { workspace } = threads.get(thread)!.thread;
      has(thread, null, over(`${thread}-2`, { conversation: thread }), workspace);
      turns.heard(workspace, [seen(thread)]);
    }
    assert.deepEqual(turns.claims().map(({ endedAt }) => endedAt !== null), [true, true]);
    takes = () => "This thread can no longer be resumed from that run.";
    through = Math.floor(Date.now() / 1000) + 600;
    await turns.renew();
    await until(() => store.wait(left.workspace, left.id)?.state === "left");
    assert.deepEqual(turns.claims(), []);
    assert.equal(turns.held()[0]!.goesOn, false, "a person has to go on with it");
  });

  test("that is held shows when it can go on by what is known now, also while the reason stays the same", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    const reopens = (): unknown => turns.held()[0]!.after.reopens;
    assert.deepEqual(reopens(), BLOCKED.reopens);
    const later = { at: new Date(Date.now() + 7_200_000).toISOString(), about: false };
    blocked = { ...BLOCKED, reopens: later };
    turns.review();
    assert.deepEqual(reopens(), later);
    blocked = { ...BLOCKED, reopens: { ...later, about: true } };
    turns.review();
    assert.deepEqual([reopens(), turns.held()[0]!.after.since], [{ ...later, about: true }, store.wait("box", "one")!.since]);
  });

  test("that waits for a time that is an estimate says so in every text, and leaves the times that others read as they are", async () => {
    const at = Math.floor(Date.now() / 1000) + 7200;
    const time = `${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const says = async (about: boolean): Promise<string[]> => {
      blocked = { ...BLOCKED, reopens: { at: new Date(at * 1000).toISOString(), about } };
      const id = String(about);
      has("claude", run(`claude-${id}`));
      await ask({ thread: "claude" });
      const codex = { instance: "codex", conversation: `idle-${id}` };
      has(`idle-${id}`, null, over(`codex-${id}`, codex));
      turns.heard("box", [seen(`idle-${id}`)]);
      await until(() => holds.some(({ session }) => session === sessionDigest("codex", codex.conversation)));
      const antigravity = (rest: Partial<RunRead>): void => has("anti", run(`${JSON.stringify(rest)}-${id}`, { instance: "antigravity", ...rest }));
      antigravity({});
      const refused = await ask({ "coding-agent": "antigravity", thread: "anti", conversation: id });
      antigravity({ isWake: true });
      const paused = await ask({ "coding-agent": "antigravity", thread: "anti", conversation: `${id}-wake` });
      const texts = [...holds.slice(-2).map(({ reason }) => reason), (refused as { refusal: string }).refusal, (paused as { note: string }).note];
      assert.deepEqual(holds.slice(-2).map(({ reopensAt }) => reopensAt), [at, at]);
      assert.match(texts[2]!, /^Error 429, Message: .+\. Resets in [12]h\d+m\d+s, Status: RESOURCE_EXHAUSTED$/u);
      turns.review();
      return texts;
    };
    for (const text of await says(true)) assert.ok(text.includes(`about ${time}`), text);
    for (const text of await says(false)) assert.ok(!text.includes("about"), text);
    // What the gateway shows of a hold that is up follows, and so does the way back.
    const up = (): string => store.holds().find(({ hold }) => hold.session === sessionDigest("claude-code", "c"))!.hold.reason;
    blocked = { ...BLOCKED, reopens: { at: new Date(at * 1000).toISOString(), about: true } };
    turns.review();
    assert.equal(up(), `Checkout has used its 40% of Claude's week. Opens about ${time}`);
    blocked = BLOCKED;
    turns.review();
    assert.equal(up(), "Checkout has used its 40% of Claude's week");
  });

  test("that is held counts for what is lent also after a restart, before its server has shown it", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    const one = { workspace: "box", thread: "one", provider: "claude", model: "claude-opus-5-6" };
    assert.deepEqual(turns.going().held, [{ ...one, goesOn: true }]);
    await turns.stop();
    turns = make();
    assert.deepEqual([turns.held(), turns.going().held, unseen(store.waits())], [[], [{ ...one, goesOn: false }], [{ ...one, goesOn: false }]]);
    turns.heard("box", [seen("one")], true);
    assert.deepEqual(turns.going().held, [{ ...one, goesOn: true }]);
    // One that Broam has gone on with waits for nothing.
    store.moveWait(store.wait("box", "one")!, { ...store.wait("box", "one")!, state: "sent" });
    assert.deepEqual(unseen(store.waits()), []);
    store.moveWait(store.wait("box", "one")!, { ...store.wait("box", "one")!, state: "waiting" });
    // One that was archived meanwhile is not in the list.
    await turns.stop();
    turns = make();
    turns.heard("box", [], true);
    assert.deepEqual(turns.going().held, []);
  });

  test("that does not go on although nothing blocks it is not counted on for a while", async () => {
    has("one", run("1"));
    await ask();
    has("one", null, over("1", { limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.equal(turns.held()[0]!.goesOn, true);
    gone.add("box");
    assert.equal(turns.held()[0]!.goesOn, false, "its server is gone");
    gone.clear();
    assert.equal(turns.held()[0]!.goesOn, true);
    isBlocked = false;
    isSilent = true;
    await turns.renew();
    await until(() => !turns.held()[0]!.goesOn);
    gone.add("box");
    isSilent = false;
    await turns.renew();
    assert.equal(turns.held()[0]!.goesOn, false);
    gone.clear();
    await turns.renew();
    await until(() => sent.length === 1);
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

  test("tells the agent what active overrides allow and about how much is left on every hooked turn, and nothing once none is in force", async () => {
    const claude7d = { provider: "claude" as const, account: "claude-1", window: "7d", length: WEEK };
    const claudeOpus = { provider: "claude" as const, account: "claude-1", window: "7d-opus", length: WEEK };
    let nextNumber = 0;
    const grant = (id: string, amount: ActiveOverride["amount"], left = amount === "no-limit" ? Infinity : amount, changeId = `press-${id}`, thread = "one"): ActiveOverride => ({
      number: ++nextNumber, id, changeId, workspace: "box", thread, amount, at: 100,
      pools: new Map([["claude/7d", { limit: claude7d, left, until: 100 + WEEK }]]),
    });
    isBlocked = false;
    overrides = [grant("override-1", 3)];
    has("one", run("1"));
    // T3 Code reports the run before the hook arrives: #takeRunning admits it, and the hook still gets the note.
    turns.heard("box", [seen("one")]);
    assert.equal(decision("1"), "admitted");
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough." });

    // Second turn reflects what is left now; a top-up (including from a parent thread) adds to the total and remaining.
    overrides = [grant("override-1", 3, 1.5)];
    has("one", run("2"), over("1"));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 1.5% of that is left. Stop at a good point if it is not enough." });
    overrides = [grant("override-1", 3, 1.5), grant("override-2", 5, 5, "press-2", "parent")];
    has("one", run("3"), over("2"));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 8% of Claude's week in all, beyond its budget. About 6.5% of that is left. Stop at a good point if it is not enough." });

    // Differing per-pool totals and remaining amounts name each pool separately.
    overrides = [
      { number: 1, id: "ov-a", changeId: "p-a", workspace: "box", thread: "one", amount: 2, at: 100, pools: new Map([["claude/7d", { limit: claude7d, left: 1.5, until: 100 + WEEK }]]) },
      { number: 2, id: "ov-b", changeId: "p-b", workspace: "box", thread: "one", amount: 3, at: 101, pools: new Map([["claude/7d", { limit: claude7d, left: 2.5, until: 100 + WEEK }], ["claude/7d-opus", { limit: claudeOpus, left: 2.5, until: 100 + WEEK }]]) },
    ];
    has("one", run("4"), over("3"));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 5% of Claude's week and 3% of Claude Opus's week in all, beyond its budget. About 4% of Claude's week and 2.5% of Claude Opus's week is left. Stop at a good point if it is not enough." });

    // No limit states no remaining amount or stop warning; once no override is in force there is no note.
    overrides = [grant("override-nl", "no-limit")];
    has("one", run("5"), over("4"));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use Claude's week without a limit until the reset." });
    overrides = [];
    has("one", run("6"), over("5"));
    assert.deepEqual(await ask(), { action: "begin" });
  });

  test("continues a held thread with an amount-free press-and-run message, gets new IDs on later holds or grants, and #isOwn matches by the same rule", async () => {
    const grant = (id: string, amount: number, changeId: string, at: number, number = at): ActiveOverride => ({
      number, id, changeId, workspace: "box", thread: "one", amount, at,
      pools: new Map([["claude/7d", { limit: { provider: "claude", account: "claude-1", window: "7d", length: WEEK }, left: amount, until: 100 + WEEK }]]),
    });
    has("one", run("1", { canResume: true }));
    await ask();
    has("one", null, over("1", { canResume: true, limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.equal(turns.held().length, 1);

    isBlocked = false;
    overrides = [grant("override-9", 3, "press-9", 100)];
    turns.review();
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0], {
      thread: "one",
      command: "broam:override:press-9:1",
      message: "broam:override:press-9:1:message",
      text: "This thread had to wait for its budget, and a person lets it go on. Carry on with what you were asked to do.",
      continues: null,
    });
    // A 5% top-up arrives in the same second before Broam's queued message begins (listed first so only `number`, not `at` or order, picks it).
    overrides = [grant("override-10", 5, "press-10", 100, 10), grant("override-9", 3, "press-9", 100, 9)];
    has("one", run("2", { message: "broam:override:press-9:1:message" }), over("1", { limit: LIMIT }));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 8% of Claude's week in all, beyond its budget. About 8% of that is left. Stop at a good point if it is not enough." });
    assert.equal(decision("2"), "admitted");

    // If someone took press-9's message out of the queue and granted press-10 for the same held run, press-10 gets fresh IDs.
    has("one", null, over("1", { canResume: true, limit: LIMIT }));
    store.keepWait({ workspace: "box", thread: "one", run: "1", began: Date.now(), state: "waiting", since: 100, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    await turns.renew();
    await until(() => sent.length === 2);
    assert.equal(sent[1]!.command, "broam:override:press-10:1");

    // A second hold (run 3) while press-9 is still open gets new IDs keyed by press-9 and run 3.
    isBlocked = true;
    overrides = [grant("override-9", 3, "press-9", 100)];
    blocked = { ...BLOCKED, overrides };
    has("one", run("3", { canResume: true }), over("2"));
    await ask();
    has("one", null, over("3", { canResume: true, limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    isBlocked = false;
    turns.review();
    await until(() => sent.length === 3);
    assert.equal(sent[2]!.command, "broam:override:press-9:3");
    assert.equal(sent[2]!.message, "broam:override:press-9:3:message");

    // After a restart (#sent empty), #isOwn matches broam:override:press-9:3:message after run 3, and rejects stale press-9:1:message.
    await turns.stop();
    turns = make();
    isBlocked = true;
    has("one", run("4", { message: "broam:override:press-9:3:message" }), over("3", { limit: LIMIT }));
    assert.deepEqual(await ask(), { action: "begin", note: "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough." });
    assert.equal(decision("4"), "admitted");
    has("one", run("5", { message: "broam:override:press-9:1:message" }), over("3", { limit: LIMIT }));
    assert.deepEqual(await ask(), { action: "begin" });
    assert.equal(decision("5"), "refused", "message ID from an earlier held run is not treated as own after run 3");

    // If the override ended before Broam's own message arrived and the budget closed again, Broam's message is still admitted with no override note.
    blocked = BLOCKED;
    overrides = [];
    has("one", null, over("6", { canResume: true, limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    store.decide({ workspace: "box", thread: "one", run: "6", decision: "refused", at: 100, why: null, clearSince: null }, { workspace: "box", thread: "one", run: "6", began: Date.now(), state: "waiting", since: 100, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    isBlocked = false;
    overrides = [grant("override-9", 3, "press-9", 100)];
    turns.review();
    await until(() => sent.length === 4);
    assert.equal(sent[3]!.message, "broam:override:press-9:6:message");
    isBlocked = true;
    overrides = [];
    has("one", run("7", { message: "broam:override:press-9:6:message" }), over("6", { limit: LIMIT }));
    assert.deepEqual(await ask(), { action: "begin" });
    assert.equal(decision("7"), "admitted");
  });

  test("every way out of #decide includes the override note when a turn is admitted, except a paused wake", async () => {
    const ov: ActiveOverride = {
      number: 1, id: "ov-all", changeId: "press-all", workspace: "box", thread: "one", amount: 3, at: 100,
      pools: new Map([["claude/7d", { limit: { provider: "claude", account: "claude-1", window: "7d", length: WEEK }, left: 3, until: 100 + WEEK }]]),
    };
    const note = "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough.";
    overrides = [ov];
    blocked = { ...BLOCKED, overrides: [ov] };

    // 1. Clean admission (reasons.length === 0) and 2. already-admitted repeat (before.decision === "admitted").
    isBlocked = false;
    has("one", run("a1"));
    assert.deepEqual(await ask(), { action: "begin", note }, "clean admission");
    assert.deepEqual(await ask(), { action: "begin", note }, "already admitted");

    // 3. Began unseen (run.hasWorked === true while blocked).
    isBlocked = true;
    has("one", run("a2", { hasWorked: true }), over("a1"));
    assert.deepEqual(await ask(), { action: "begin", note }, "hasWorked admission");

    // 4. Gateway returns "busy" while blocked (e.g. Codex compacted before hook).
    gateway = async () => "busy";
    has("one", run("a3"), over("a2"));
    assert.deepEqual(await ask(), { action: "begin", note }, "gateway busy admission");

    // 5. Gateway returns "late" while blocked.
    gateway = async () => "late";
    has("one", run("a4"), over("a3"));
    assert.deepEqual(await ask(), { action: "begin", note }, "gateway late admission");

    // 6. #find error while thread is known.
    isSilent = true;
    assert.deepEqual(await ask({ conversation: "c-silent" }), { action: "begin", note }, "#find error admission");
    isSilent = false;

    // 7. Gateway returns "held" -> refused (no override note), and repeat on refused non-Antigravity -> no note; then budget opens while hold is still up -> admit clears hold and gives note.
    gateway = async () => "held";
    has("one", run("r1"), over("a4"));
    assert.deepEqual(await ask(), { action: "begin" }, "gateway held is refused, no override note");
    assert.equal(decision("r1"), "refused");
    assert.deepEqual(await ask(), { action: "begin" }, "already refused non-Antigravity gets no override note");
    isBlocked = false;
    has("one", run("a5"), over("r1"));
    assert.deepEqual(await ask(), { action: "begin", note }, "admit clearing an active hold still gives note");

    // 8. #isOwn while blocked (Broam's own override message behind refused r1).
    isBlocked = true;
    has("one", run("a6", { message: "broam:override:press-all:r1:message" }), over("r1", { limit: LIMIT }));
    assert.deepEqual(await ask(), { action: "begin", note }, "#isOwn admission");

    // 9. Antigravity non-wake refused -> refusal (no override note); repeat on same run -> admitted with override note.
    const anti: Partial<TurnRequest> = { "coding-agent": "antigravity", conversation: "ca", thread: "one", "waits-for": 800 };
    has("one", run("ag1", { instance: "antigravity", conversation: "ca" }), over("a6"));
    const refused = await ask(anti);
    assert.equal(refused.action, "refuse");
    assert.deepEqual(await ask(anti), { action: "begin", note }, "Antigravity lost-refusal admission");

    // 10. Antigravity wake -> paused (the one exception: pause note, never override note), and repeat while paused.
    has("one", run("ag2", { instance: "antigravity", conversation: "ca", isWake: true }), over("ag1"));
    const paused = await ask(anti);
    assert.equal(paused.action, "begin");
    assert.match(paused.note ?? "", /^This thread has to wait/u, "paused wake keeps pause note");
    assert.deepEqual(await ask(anti), paused, "already paused wake keeps pause note");
  });

  test("of a removed workspace leaves no run in progress, no held thread, no claim and no hold behind", async () => {
    // One held thread on hold, and one running thread on a loan.
    has("held", run("1", { conversation: "c-held" }));
    await ask({ thread: "held", conversation: "c-held" });
    has("held", null, over("1", { conversation: "c-held", limit: LIMIT }));
    turns.heard("box", [seen("held")]);
    assert.deepEqual([turns.held().length, holds.length], [1, 1]);

    room = 1;
    has("busy", run("2", { conversation: "c-busy" }));
    turns.heard("box", [seen("held"), seen("busy")]);
    await ask({ thread: "busy", conversation: "c-busy" });
    assert.deepEqual([turns.runningOf("box"), turns.claims().map(({ thread }) => thread)], [["2"], ["busy"]]);

    gone.add("box");
    turns.remove("box");
    assert.deepEqual([turns.runningOf("box"), turns.held(), turns.claims()], [[], [], []]);
    await until(() => store.holds().length === 0);
  });

  test("identifies automation-begun runs across start message IDs, agent authorship, scheduled tasks, wakes, and continuations, and keys move IDs by press and run", () => {
    const startRun = over("r1", { message: "start-msg-1" });
    const wakeAfterStart = over("r2", { isWake: true });
    const moveAfterWake = over("r3", { message: idsOfAutoMove("r2", "resume").message, continues: "r2" });
    const personMsg = over("r4", { createdBy: "user", message: "human-msg" });
    const wakeAfterPerson = over("r5", { isWake: true });
    const agentMsg = over("r6", { createdBy: "agent", message: "agent-msg" });
    const scheduledMsg = over("r7", { scheduledTaskId: "sched-1", message: "sched-msg" });
    const runs = [startRun, wakeAfterStart, moveAfterWake, personMsg, wakeAfterPerson, agentMsg, scheduledMsg];
    assert.equal(isAutomationRun(runs, "r1", ["start-msg-1"]), true);
    assert.equal(isAutomationRun(runs, "r2", ["start-msg-1"]), true);
    assert.equal(isAutomationRun(runs, "r3", ["start-msg-1"]), true);
    assert.equal(isAutomationRun(runs, "r4", ["start-msg-1"]), false);
    assert.equal(isAutomationRun(runs, "r5", ["start-msg-1"]), false);
    assert.equal(isAutomationRun(runs, "r6", []), true);
    assert.equal(isAutomationRun(runs, "r7", []), true);

    assert.notEqual(idsOfMove("p1", "r1", "resume").command, idsOfMove("p1", "r2", "resume").command);
    assert.notEqual(idsOfMove("p1", "r1", "resume").command, idsOfMove("p2", "r1", "resume").command);
    assert.notEqual(idsOfMove("p1", "r1", "resume").command, idsOfMove("p1", "r1", "message").command);
    assert.notEqual(idsOfAutoMove("r1", "resume").command, idsOfAutoMove("r1", "message").command);
  });

  test("logs that a turn went ahead too late when a hook arrives with no time left and reading T3 Code aborts, also for an unknown Codex conversation", async () => {
    isBlocked = true;
    long.add("one");
    // Unknown first Codex conversation: no thread ID, waits-for <= ON_THE_WAY (500ms).
    assert.deepEqual(await turns.begin("box", { "coding-agent": "codex", conversation: "codex-late-1", "waits-for": 400 }), { action: "begin" });
    await until(() => said.some((text) => text.includes("went ahead: the decision came too late")));
    // Named Claude thread: logs "the decision came too late" instead of blaming T3 Code.
    said.length = 0;
    assert.deepEqual(await turns.begin("box", { "coding-agent": "claude-code", conversation: "claude-late-1", thread: "one", "waits-for": 400 }), { action: "begin" });
    await until(() => said.some((text) => text.includes("went ahead: the decision came too late")));
    assert.equal(said.some((text) => text.includes("T3 Code did not say")), false);
  });

  test("logs why an unidentified Codex turn went ahead when T3 Code fails fast before the hook deadline", async () => {
    isBlocked = true;
    has("codex-unid", run("r-codex-unid", { instance: "codex" }));
    turns.heard("box", [seen("codex-unid")]);
    isSilent = true;
    said.length = 0;
    assert.deepEqual(await turns.begin("box", { "coding-agent": "codex", conversation: "codex-unknown-conv", "waits-for": 1500 }), { action: "begin" });
    assert.ok(said.some((text) => text === "A turn went ahead: T3 Code did not say which run it was (no answer)"), said.join("\n"));
  });

  test("never waits for move-history writes on the hook path, even when markMoveRan stalls or rejects", async () => {
    const move: StoredMove = {
      number: 7, workspace: "box", thread: "one", kind: "auto", changeId: null, heldRun: "r1",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: 0, until: 1000 },
      to: { provider: "antigravity", account: "a1", window: "gemini-weekly", instance: "antigravity", model: "gemini-3.8-flash" },
      at: 100, text: "Storefront closed on Claude", by: null, ranAt: null, endedAt: null,
    };
    const pendingMark = Promise.withResolvers<boolean>();
    const marked: [number, number][] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => (ws === "box" && th === "one" && heldRun === "r1" ? move : null),
      },
      markMoveRan: (number, ranAt) => {
        marked.push([number, ranAt]);
        return pendingMark.promise;
      },
    });

    isBlocked = true;
    const movedRun = run("r2", { instance: "antigravity", model: "gemini-3.8-flash", conversation: "ca", message: idsOfAutoMove("r1", "resume").message });
    has("one", movedRun, over("r1", { limit: LIMIT }));
    const refused = await turns.begin("box", { "coding-agent": "antigravity", conversation: "ca", thread: "one", "waits-for": 700 });
    assert.equal(refused.action, "refuse", "closed target refuses immediately without waiting for markMoveRan");
    assert.equal(marked.length, 1, "markMoveRan was queued asynchronously off the hook path");
    assert.equal(marked[0]![0], 7);
    pendingMark.reject(new Error("store worker failed"));
    await until(() => said.some((text) => text.includes("An automatic move is not recorded")));
  });

  test("looks up moves strictly from live waits: completed person moves need no settling or scanning on reconnect/archive", async () => {
    const personMove: StoredMove = {
      number: 9, workspace: "box", thread: "done", kind: "person", changeId: "p1", heldRun: "r1",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: 0, until: 1000 },
      to: { provider: "codex", account: "x1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: 100, text: "Moved to Codex", by: { issuer: "i", subject: "s", name: "Ana" }, ranAt: null, endedAt: null,
    };
    const activeLookups: string[] = [];
    const retired: string[] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => {
          activeLookups.push(`${ws}:${th}:${heldRun}`);
          return ws === "box" && th === "done" && heldRun === "r1" ? personMove : null;
        },
      },
      endMovesOf: async (_ws, th) => (retired.push(th), 0),
    });

    // Completed person move: wait already cleared (no wait in TurnStore), even though personMove has ranAt === null and endedAt === null.
    has("done", null, over("r2", { instance: "codex", model: "gpt-6.2-sol", began: Date.now() + 1000 }));
    turns.heard("box", [seen("done")], true);
    turns.heard("box", [], true);
    turns.heard("box", [], false, ["done"]);
    await sleep(50);
    assert.deepEqual(activeLookups, [], "no move lookup occurs for a thread without a wait");
    assert.deepEqual(retired, [], "archiving or reconnecting does not touch completed person moves with no wait");

    // Automatic move on a live wait is confirmed once from #follow when a later run appears without a hook call.
    const autoMove: StoredMove = { ...personMove, number: 10, thread: "auto", kind: "auto", changeId: null, by: null };
    const markedAuto: number[] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => (ws === "box" && th === "auto" && heldRun === "r1" ? autoMove : null),
      },
      markMoveRan: async (number) => (markedAuto.push(number), true),
    });
    const r1 = over("r1", { began: Date.now() - 2000, limit: LIMIT });
    store.keepWait({ workspace: "box", thread: "auto", run: "r1", began: r1.began, state: "waiting", since: 0, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    const r2 = over("r2", { began: Date.now(), instance: "codex", model: "gpt-6.2-sol", message: idsOfAutoMove("r1", "resume").message });
    has("auto", null, r2);
    threads.set("auto", { ...threads.get("auto")!, runs: [r1, r2] });
    turns.heard("box", [seen("auto")]);
    await until(() => markedAuto.length === 1);
    assert.deepEqual(markedAuto, [10], "auto-move run is confirmed once from live wait on follow");
    assert.equal(store.wait("box", "auto"), null, "wait clears after later run finishes");

    // Reused-thread start running after a pending auto move retires the move instead of calling #recordAutoMoveRan.
    const autoMove2: StoredMove = { ...autoMove, number: 12, thread: "reused" };
    const retiredReused: string[] = [];
    const markedReused: number[] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => (ws === "box" && th === "reused" && heldRun === "r1" ? autoMove2 : null),
        movesOf: (ws, th) => (ws === "box" && th === "reused" ? [autoMove2] : []),
      },
      startContext: (ws, th, run) => (ws === "box" && th === "reused" && run === "r-start" ? {} : null),
      endMovesOf: async (_ws, th) => (retiredReused.push(th), 1),
      markMoveRan: async (number) => (markedReused.push(number), true),
    });
    store.keepWait({ workspace: "box", thread: "reused", run: "r1", began: r1.began, state: "sent", since: 0, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    const rStart = over("r-start", { began: Date.now(), instance: "codex", model: "gpt-6.2-sol", message: "broam-reuse-message" });
    has("reused", null, rStart);
    threads.set("reused", { ...threads.get("reused")!, runs: [r1, rStart] });
    turns.heard("box", [seen("reused")]);
    await until(() => retiredReused.length === 1);
    assert.deepEqual(retiredReused, ["reused"], "reused-thread start retires pending auto move on #follow");
    assert.deepEqual(markedReused, [], "reused-thread start does not mark auto move as run");
  });

  test("need.ask hook path never waits for store worker writes, admits only the exact message ID, and end() acts once per asked run", async () => {
    const need: StoredNeed = {
      number: 11, changeId: "ask-p1", workspace: "box", thread: "one", heldRun: null, messageId: "draft-msg-1",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: 100,
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    const stallMark = Promise.withResolvers<boolean>();
    const marked: [number, string][] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        latestNeed: (ws, th) => (ws === "box" && th === "one" ? need : null),
        childCount: () => 0,
        workTypes: () => [],
      },
      markNeedRun: (number, askRun) => {
        marked.push([number, askRun]);
        return stallMark.promise;
      },
    });

    // A different message while blocked is refused as usual and keeps the draft need intact.
    isBlocked = true;
    has("one", run("r-other", { message: "other-msg" }));
    const otherRes = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c1", thread: "one", "waits-for": 1000 });
    assert.deepEqual(otherRes, { action: "begin" });
    assert.equal(decision("r-other"), "refused");
    assert.equal(store.question("box", "one"), null, "refused other message does not retire the draft need");

    // The exact draft message is admitted as "asked" immediately without waiting for markNeedRun.
    has("one", run("r-ask", { message: "draft-msg-1" }), over("r-other", { limit: LIMIT }));
    const askRes = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c1", thread: "one", "waits-for": 1000 });
    assert.equal(askRes.action, "begin");
    assert.match(askRes.note ?? "", /requests/u);
    assert.equal(decision("r-ask"), "asked");
    assert.equal(store.question("box", "one")?.state, "asked");
    assert.equal(store.question("box", "one")?.run, "r-ask");
    assert.deepEqual(marked, [[11, "r-ask"]]);

    // POST /v1/turn-ends places a quietSince: null hold on Claude/Codex and returns go-on once; a second call returns end.
    turns.heard("box", [seen("one")]);
    const end1 = await turns.end("box", { "coding-agent": "claude-code", conversation: "c1", thread: "one", "waits-for": 1000 });
    assert.deepEqual(end1, { action: "go-on", reason: ASK_END_REASON });
    assert.equal(holds.at(-1)?.quietSince, null);
    const end2 = await turns.end("box", { "coding-agent": "claude-code", conversation: "c1", thread: "one", "waits-for": 1000 });
    assert.deepEqual(end2, { action: "end" }, "endActed prevents a second go-on for the same asked run");

    // Subagent end always returns end.
    const subEnd = await turns.end("box", { "coding-agent": "claude-code", conversation: "sub-1", "root-conversation": "c1", thread: "one", "waits-for": 1000 });
    assert.deepEqual(subEnd, { action: "end" });

    // Refused ending of an asked run keeps decision: "asked" and transitions the TurnStore question row to "owed".
    has("one", null, over("r-ask", { message: "draft-msg-1", limit: LIMIT }));
    turns.heard("box", [seen("one")]);
    assert.equal(decision("r-ask"), "asked");
    assert.equal(store.question("box", "one")?.state, "owed");

    // Rejecting stalled markNeedRun logs asynchronously without ever having blocked the hook.
    stallMark.reject(new Error("worker slow"));
    await until(() => said.some((text) => text.includes("A question run is not recorded")));
  });

  test("holdOf, dueMoveOf, and dueQuestionOf share one hold decision across views, API, chooser, and last look", () => {
    const r1 = over("r1", { limit: LIMIT });
    const r2Failed = over("r2", { isFailed: true });
    const wait = { workspace: "box", thread: "one", run: "r1", began: r1.began, state: "waiting" as const, since: 0, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" };
    const need: StoredNeed = {
      number: 5, changeId: "p1", workspace: "box", thread: "one", heldRun: "r1", messageId: idsOfNeed("p1", "r1").message,
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: 100,
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    has("one", null, r1);
    const s = seen("one");
    const found = threads.get("one")!;
    const hold = holdOf(wait, null, s);
    assert.equal(hold.kind, "after-run");
    assert.equal(dueQuestionOf(need, null, hold, [], found)?.press.number, 5);
    assert.equal(
      dueQuestionOf(need, { workspace: "box", thread: "one", number: 5, heldRun: "r1", message: need.messageId, run: null, began: null, agent: null, session: null, model: null, boundFrom: null, state: "gone" }, hold, [], found),
      null,
      "TurnStore question row >= press.number suppresses stale press locally",
    );
    // Later worker history fields (answeredAt) never decide whether a press is due.
    assert.equal(dueQuestionOf({ ...need, answeredAt: 105 }, null, hold, [], found)?.press.number, 5);
    assert.equal(dueQuestionOf(need, null, hold, [], { ...found, runs: [r1, over("r2", { message: need.messageId })] }), null, "already-dispatched messageId in T3 Code suppresses duplicate dispatch");

    // Round 6: an owed question comes first even when a stored passed wait names a failed queued run.
    const owed = { workspace: "box", thread: "one", number: 6, heldRun: "r1", message: "m", run: "ask1", began: 1000, agent: "claude-code" as const, session: "s", model: "claude-opus-5-6", boundFrom: null, state: "owed" as const };
    const passedWait = { ...wait, run: "r2", state: "passed" as const };
    has("one", null, r2Failed);
    const sFailed = { ...seen("one"), isQueueWaiting: true };
    const holdOwed = holdOf(passedWait, owed, sFailed);
    assert.equal(holdOwed.kind, "after-run");
    assert.equal(holdOwed.run, "r2");
    assert.equal(holdOwed.owed, true);
    assert.equal(holdOf(passedWait, null, sFailed).kind, "none", "without owed, a passed wait on a failed run is not held");
  });

  test("planGoOn, continuationOf, and isQuestionSatisfied enforce unified dispatch and broam:asked IDs", () => {
    // One function plans release, override grant, post-ask carry-on, and move; never resumes an estimate or skips owed carry-on.
    assert.deepEqual(planGoOn({ targetRun: "r1", canResume: true, askedNumber: null, overridePressId: null }).map((c) => [c.kind, c.text, c.continues]), [
      ["resume", RESUME, "r1"],
      ["message", CARRY_ON, null],
    ]);
    assert.deepEqual(planGoOn({ targetRun: "r1", canResume: true, askedNumber: null, overridePressId: "p1" }).map((c) => [c.kind, c.text, c.continues, c.ids.message]), [
      ["message", OVERRIDE_CARRY_ON, null, idsOfOverride("p1", "r1").message],
    ]);
    assert.deepEqual(planGoOn({ targetRun: "r1", canResume: true, askedNumber: 5, overridePressId: null }).map((c) => [c.kind, c.text, c.continues, c.ids.message]), [
      ["message", AFTER_ASK_CARRY_ON, null, idsOfAsked(5).message],
    ]);
    assert.deepEqual(planGoOn({ targetRun: "r1", canResume: true, askedNumber: 5, overridePressId: "p1" }).map((c) => [c.kind, c.text, c.continues, c.ids.message]), [
      ["message", OVERRIDE_AFTER_ASK_CARRY_ON, null, idsOfAsked(5).message],
    ]);
    assert.deepEqual(planGoOn({ targetRun: "r-ask", canResume: true, askedNumber: 5, overridePressId: null, move: { kind: "person", changeId: "m1" } }).map((c) => [c.kind, c.text, c.continues, c.ids.message]), [
      ["message", AFTER_ASK_CARRY_ON, null, idsOfAsked(5).message],
    ]);
    assert.deepEqual(planGoOn({ targetRun: "r1", canResume: true, askedNumber: null, overridePressId: null, move: { kind: "auto" } }).map((c) => [c.kind, c.text, c.continues, c.ids.message]), [
      ["resume", RESUME, "r1", idsOfAutoMove("r1", "resume").message],
      ["message", CARRY_ON, null, idsOfAutoMove("r1", "message").message],
    ]);

    // continuationOf recognizes Broam's own continuation IDs and rejects moves, need asks, and person messages.
    assert.equal(continuationOf(idsAfter("r1", "resume").message, "r1"), "open");
    assert.equal(continuationOf(idsAfter("r1", "message").message, "r1"), "open");
    assert.equal(continuationOf(idsOfOverride("p1", "r1").message, "r1"), "override");
    assert.equal(continuationOf(idsOfMove("m1", "r1", "resume").message, "r1"), null);
    assert.equal(continuationOf(idsOfAutoMove("r1", "message").message, "r1"), null);
    assert.equal(continuationOf(idsOfNeed("n1", "r1").message, "r1"), null);
    assert.equal(continuationOf("user-msg-1", "r1"), null);

    // isQuestionSatisfied (debt over -> gone) vs isCarryOnHeldBack (queued newer person message only holds back dispatch, never writes gone).
    const ask = over("r-ask", { message: idsOfNeed("n1", "r1").message, askedAt: 2000, began: 2000, endedAt: 2100 });
    const queuedRefused = over("r-q", { message: "q-msg", askedAt: 1500, began: 2200, endedAt: 2300, limit: LIMIT });
    const row = { workspace: "box", thread: "one", number: 5, heldRun: "r1", message: ask.message, run: "r-ask", began: 2000, agent: "claude-code" as const, session: "s1", model: "claude-opus-5-6", boundFrom: 2000, state: "owed" as const };
    assert.equal(isQuestionSatisfied(row, [ask, queuedRefused]), false);
    assert.equal(isCarryOnHeldBack(row, [ask, queuedRefused]), false);
    const carryQueued = run("r-carry-q", { message: idsOfAsked(5).message, askedAt: 2400, hasBegun: false, isOver: false, isStopped: false });
    assert.equal(isQuestionSatisfied(row, [ask, carryQueued]), false, "carry-on still requires evidence (begun or over)");
    const carryRun = over("r-carry", { message: idsOfAsked(5).message, askedAt: 2400, began: 2400, endedAt: 2500 });
    assert.equal(isQuestionSatisfied(row, [ask, queuedRefused, carryRun]), true);
    const personNewRefused = over("r-user", { message: "new-user-msg", createdBy: "user", askedAt: 2400, began: 2400, endedAt: 2500, limit: LIMIT });
    assert.equal(isQuestionSatisfied(row, [ask, personNewRefused]), true);
    assert.equal(isCarryOnHeldBack(row, [ask, personNewRefused]), true);
    const personNewQueued = run("r-user-q", { message: "new-queued-msg", createdBy: "user", askedAt: 2400, hasBegun: false, isOver: false, isStopped: false });
    assert.equal(isQuestionSatisfied(row, [ask, personNewQueued]), false, "queued newer person message must NOT end the debt permanently");
    assert.equal(isCarryOnHeldBack(row, [ask, personNewQueued]), true, "queued newer person message holds back carry-on dispatch while waiting");
    const personTakenOut = run("r-user-cancelled", { message: "new-cancelled-msg", createdBy: "user", askedAt: 2400, hasBegun: false, isOver: true, isStopped: true });
    assert.equal(isQuestionSatisfied(row, [ask, personTakenOut]), false, "person message taken out of the queue without running preserves owed");
    assert.equal(isCarryOnHeldBack(row, [ask, personTakenOut]), false, "taking the newer message out of the queue releases carry-on dispatch");
  });

  test("archive keeps draft retired across restart via TurnStore question row, and askHoldAfter polls with immediate quietSince hold", async () => {
    const draftNeed: StoredNeed = {
      number: 21, changeId: "draft-arch", workspace: "box", thread: "draft-t", heldRun: null, messageId: "draft-msg-arch",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: 100,
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    await turns.stop();
    const knownWithDraft: Parts["known"] = {
      thread: () => undefined,
      threadOf: () => null,
      workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
      latestNeed: (ws, th) => (ws === "box" && th === "draft-t" ? draftNeed : null),
      needs: () => [draftNeed],
      childCount: () => 0,
      workTypes: () => [],
    };
    turns = make({
      known: knownWithDraft,
      askHoldAfter: 15,
    });

    // Archive idle draft thread with no wait row; TurnStore synchronously records question(number: 21, state: "gone").
    has("draft-t", null, over("r0"));
    turns.heard("box", [seen("draft-t")]);
    turns.heard("box", [], false, ["draft-t"]);
    assert.equal(store.wait("box", "draft-t"), null);
    assert.deepEqual(store.question("box", "draft-t")?.state, "gone");
    assert.equal(store.question("box", "draft-t")?.number, 21);

    // Restart Turns on the same TurnStore (worker store still holds press #21).
    await turns.stop();
    turns = make({ known: knownWithDraft, askHoldAfter: 15 });
    isBlocked = true;
    has("draft-t", run("r-after-arch", { message: "draft-msg-arch" }), over("r0"));
    turns.heard("box", [seen("draft-t")]);
    const res = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c1", thread: "draft-t", "waits-for": 1000 });
    assert.deepEqual(res, { action: "begin" }, "retired draft must NOT receive estimate note after restart");
    assert.equal(decision("r-after-arch"), "refused");

    // Verify askHoldAfter polls with an immediate quietSince hold (waitsUntil: null, quietSince !== null) after 15ms.
    const liveNeed: StoredNeed = { ...draftNeed, number: 25, thread: "bound-t", messageId: "bound-msg" };
    await turns.stop();
    turns = make({
      known: {
        ...knownWithDraft,
        latestNeed: (ws, th) => (ws === "box" && th === "bound-t" ? liveNeed : null),
        needs: () => [liveNeed],
      },
      askHoldAfter: 15,
    });
    holds.length = 0;
    has("bound-t", run("r-bound", { message: "bound-msg" }), over("r0"));
    turns.heard("box", [seen("bound-t")]);
    const askAns = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-bound", thread: "bound-t", "waits-for": 1000 });
    assert.equal(askAns.action, "begin");
    assert.equal(decision("r-bound"), "asked");
    await until(() => holds.some((h) => h.thread === "bound-t" && h.quietSince !== null && h.waitsUntil === null), 2000);
    assert.equal(holds.at(-1)?.waitsUntil, null);
    assert.ok(holds.at(-1)?.quietSince !== null);
  });

  test("round 2 r5091026620 + r5091035735: repeated begin hook touches neither standing hold nor timer, and rejecting worker history writes never erases owed", async () => {
    const press: StoredNeed = {
      number: 31, changeId: "p-rep", workspace: "box", thread: "rep-t", heldRun: "h0", messageId: "broam:need:p-rep:h0:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: 100,
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    await turns.stop();
    let holdCalls = 0;
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        latestNeed: (ws, th) => (ws === "box" && th === "rep-t" ? press : null),
        needs: () => [press],
        childCount: () => 0,
        workTypes: () => [],
      },
      xolotl: {
        hold: async (list) => {
          holdCalls++;
          holds.push(...list);
          return new Map(list.map(({ id }) => [id, "held" as HoldStatus]));
        },
      },
      markNeedRun: async () => Promise.reject(new Error("markNeedRun rejected")),
      recordNeedAnswer: async () => Promise.reject(new Error("recordNeedAnswer rejected")),
      askHoldAfter: 15,
    });

    isBlocked = true;
    has("rep-t", run("r-ask-rep", { message: press.messageId }), over("h0", { limit: LIMIT }));
    turns.heard("box", [seen("rep-t")]);
    const first = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-rep", thread: "rep-t", "waits-for": 1000 });
    assert.equal(first.action, "begin");
    assert.match(first.note ?? "", /requests/u);
    assert.equal(store.question("box", "rep-t")?.state, "asked");

    // Wait for the polling hold to stand.
    await until(() => holds.some((h) => h.thread === "rep-t" && h.quietSince !== null && h.waitsUntil === null), 2000);
    const callsBeforeRepeat = holdCalls;

    // Second begin hook for the SAME running ask run gets the exact same note and touches NEITHER the standing hold NOR the timer.
    const second = await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-rep", thread: "rep-t", "waits-for": 1000 });
    assert.deepEqual(second, first);
    assert.equal(holdCalls, callsBeforeRepeat, "repeated begin hook must not drop or re-send the standing hold");

    // Ask run ends and a pre-existing queued run is refused while BOTH markNeedRun and recordNeedAnswer rejected: TurnStore question MUST stay `owed`!
    const tAsk = Date.now();
    has("rep-t", null, over("r-ask-rep", { message: press.messageId, askedAt: tAsk, began: tAsk, endedAt: tAsk + 100 }));
    turns.heard("box", [seen("rep-t")]);
    assert.equal(store.question("box", "rep-t")?.state, "owed");
    await until(() => said.some((text) => text.includes("markNeedRun rejected")) && said.some((text) => text.includes("recordNeedAnswer rejected")));

    has("rep-t", run("r-q-old", { message: "queued-old", askedAt: tAsk - 500, began: tAsk + 200 }), over("r-ask-rep", { message: press.messageId, askedAt: tAsk, began: tAsk, endedAt: tAsk + 100 }));
    await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-rep", thread: "rep-t", "waits-for": 1000 });
    assert.equal(decision("r-q-old"), "refused");
    assert.equal(store.question("box", "rep-t")?.state, "owed", "pre-existing queued refusal with failed worker writes must NOT erase owed");

    // Opening the budget while worker history is still permanently NULL must STILL dispatch `broam:asked:31` carry-on (never reading worker history for decisions).
    has("rep-t", null, over("r-q-old", { message: "queued-old", canResume: true, limit: LIMIT, askedAt: tAsk - 500, began: tAsk + 200, endedAt: tAsk + 250 }));
    turns.heard("box", [seen("rep-t")]);
    isBlocked = false;
    turns.review();
    await until(() => sent.some((s) => s.thread === "rep-t"), 2000);
    assert.equal(sent.find((s) => s.thread === "rep-t")?.command, "broam:asked:31");
  });

  test("queued, unknown-status, and cancelled-before-start runs never trigger #goOnAfterAsk or confirm an auto-move as ran", async () => {
    // 1. Turns.#follow: a later run cancelled before starting (hasBegun: false, isOver: true, isStopped: true) must NOT mark an auto-move as ran.
    const autoMove: StoredMove = {
      number: 21, workspace: "box", thread: "auto-canc", kind: "auto", changeId: null, heldRun: "r1",
      from: { provider: "claude", account: "c1", window: "7d", periodStart: 0, until: 1000 },
      to: { provider: "codex", account: "x1", window: "7d", instance: "codex", model: "gpt-6.2-sol" },
      at: 100, text: "Auto move", by: null, ranAt: null, endedAt: null,
    };
    const markedAuto: number[] = [];
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => (ws === "box" && th === "auto-canc" && heldRun === "r1" ? autoMove : null),
      },
      markMoveRan: async (number) => (markedAuto.push(number), true),
    });
    const r1 = over("r1", { began: Date.now() - 2000, limit: LIMIT });
    store.keepWait({ workspace: "box", thread: "auto-canc", run: "r1", began: r1.began, state: "waiting", since: 0, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    const rCanc = over("r-canc", { hasBegun: false, isStopped: true, began: Date.now(), instance: "codex", model: "gpt-6.2-sol", message: "cancelled-msg" });
    has("auto-canc", null, rCanc);
    threads.set("auto-canc", { ...threads.get("auto-canc")!, runs: [r1, rCanc] });
    turns.heard("box", [seen("auto-canc")]);
    await sleep(30);
    assert.deepEqual(markedAuto, [], "cancelled-before-start run must not confirm an auto-move as ran");
    assert.notEqual(store.wait("box", "auto-canc"), null, "cancelled-before-start run must not clear pending auto-move wait");

    // Once a real begun run appears, the auto-move IS confirmed.
    const rBegun = run("r-begun", { hasBegun: true, began: Date.now() + 10, instance: "codex", model: "gpt-6.2-sol", message: idsOfAutoMove("r1", "resume").message });
    has("auto-canc", rBegun, rCanc);
    threads.set("auto-canc", { ...threads.get("auto-canc")!, runs: [r1, rCanc, rBegun] });
    turns.heard("box", [seen("auto-canc")]);
    await until(() => markedAuto.length === 1);
    assert.deepEqual(markedAuto, [21], "begun run confirms the auto-move");

    // 2. Question row `asked` -> `owed` and carry-on dispatch: must not transition or send carry-on while the ask run is queued or in an unknown non-final state (isOver: false); transitions and sends `broam:asked:1` once final.
    isBlocked = false;
    const tryAfterAsk = async (threadId: string, askRun: RunRead, expectSent: boolean): Promise<void> => {
      store.saveQuestion({
        workspace: "box",
        thread: threadId,
        number: 1,
        heldRun: `held-${threadId}`,
        message: `broam:need:p1:held-${threadId}:message`,
        run: askRun.id,
        began: askRun.began,
        agent: "claude-code",
        session: `sess-${threadId}`,
        model: "claude-opus-5-6",
        boundFrom: askRun.began,
        state: "asked",
      });
      has(threadId, null, askRun);
      const list = [askRun];
      threads.set(threadId, { ...threads.get(threadId)!, runs: list, run: (id) => list.find((one) => one.id === id) ?? null });
      const before = sent.length;
      turns.heard("box", [seen(threadId)]);
      if (expectSent) {
        await until(() => sent.length > before);
        assert.equal(sent.at(-1)?.thread, threadId);
        assert.equal(sent.at(-1)?.command, "broam:asked:1");
        assert.equal(store.question("box", threadId)?.state, "owed");
      } else {
        await sleep(60);
        assert.equal(sent.length, before, `carry-on must not fire on ${threadId} while ask run is not final`);
        assert.equal(store.question("box", threadId)?.state, "asked");
      }
    };
    await tryAfterAsk("ask-queued", run("r-ask-q", { hasBegun: false, isOver: false, isQueued: true, began: Date.now() - 1000 }), false);
    await tryAfterAsk("ask-unknown", run("r-ask-u", { hasBegun: false, isOver: false, isQueued: false, began: Date.now() - 1000 }), false);
    await tryAfterAsk("ask-done", over("r-ask-d", { hasBegun: true, began: Date.now() - 1000 }), true);
  });

  test("unseen counts owed questions without a wait row, startModelsForRun crosses need asks and cancelled runs, and carry-on on a start thread gets no reservation", async () => {
    const store = new TurnStore(null);
    // 1. unseen(waits, questions) includes owed questions that have no wait row (e.g. on first pass after restart).
    store.saveQuestion({
      workspace: "box",
      thread: "owed-only",
      number: 2,
      heldRun: "r1",
      message: "broam:need:p2:r1:message",
      run: "r-ask",
      began: Date.now() - 5000,
      agent: "claude-code",
      session: "sess-owed",
      model: "claude-opus-5-6",
      boundFrom: Date.now() - 5000,
      state: "owed",
    });
    assert.deepEqual(unseen(store.waits(), store.questions()), [
      { workspace: "box", thread: "owed-only", provider: "claude", model: "claude-opus-5-6", goesOn: false },
    ]);

    // 2. startModelsForRun follows broam:need:<press>:<heldRun> and broam:asked:<n> back to the originating start even across a cancelled queued run.
    const { startModelsForRun } = await import("./going-on.ts");
    const models = [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ];
    const startRun = over("r-start", { message: "broam-abc-message", began: 1000, limit: LIMIT });
    const cancelledQueued = over("r-canc", { hasBegun: false, isStopped: true, message: "user-cancelled", began: 2000 });
    const askRun = over("r-ask", { message: "broam:need:p1:r-start:message", began: 3000 });
    const carryRun = over("r-carry", { message: "broam:asked:1:message", began: 4000, limit: LIMIT });
    const starts = [{ models, messageId: "broam-abc-message", runId: "r-start", at: 1 }];
    assert.deepEqual(startModelsForRun([startRun, cancelledQueued, askRun], "r-ask", starts), models);
    assert.deepEqual(startModelsForRun([startRun, cancelledQueued, askRun, carryRun], "r-carry", starts, (n) => (n === 1 ? "r-start" : null)), models);
    assert.equal(startModelsForRun([startRun, cancelledQueued, askRun, carryRun], "r-carry", starts), null, "carry-on without matching question heldRun never falls back to adjacent run");

    // 3. An owed question on a multi-provider start-begun thread auto-moves through holdOf + planGoOn using broam:asked:<n>, and its carry-on gets no start reservation.
    const { AFTER_ASK_CARRY_ON } = await import("./need.ts");
    const { idsOfAsked } = await import("./question.ts");
    const { Starts, startIdOf } = await import("../starts/starts.ts");
    const startModels = [
      { instance: "claudeAgent", model: "claude-opus-5-6" },
      { instance: "codex", model: "gpt-6.2-sol" },
    ];
    const delId = startIdOf("box", "del-carry");
    store.putStart({
      id: delId,
      workspace: "box",
      requestId: "del-carry",
      owner: "shop",
      isNamed: true,
      project: null,
      workType: "building",
      models: startModels,
      requestedThread: null,
      forThread: "orch-1",
      delegated: true,
      launchId: null,
      workflow: null,
      status: "admitted",
      createdAt: 100,
      lastAskedAt: 100,
      admittedAt: 100,
      chosen: startModels[0]!,
      threadId: null,
      commandId: null,
      messageId: null,
      reserved: { "claude/7d": 1.0 }, releases: {},
      runId: null,
      runBeganAt: null,
      runEndedAt: null,
      labelledAt: null,
      withdrawnAt: null,
    });
    const startsSvc = new Starts({
      store,
      known: { workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }], workflows: () => [], saidOf: () => undefined, latestSaidAt: () => null },
      server: () => undefined,
      standing: () => ({ at: 100, through: 100, isLimited: true, unread: [], division: { budgets: new Map(), caps: new Map(), reserve: { share: 10, only: new Map() }, keeps: new Set(), finished: new Set() }, pools: new Map(), claims: [], borrowers: new Map(), overrides: [], releases: [], released: new Map() }),
      through: () => 100,
      corrections: [],
      place: () => undefined,
      labelOf: () => ({ owner: { value: null, from: null }, "work-type": { value: null, from: null }, operator: { value: null, from: null } }),
      isHeld: () => true,
      isRunning: () => false,
      labelThread: async () => undefined,
      recordWorkflow: async () => undefined,
      log: { good: () => undefined, bad: () => undefined, plain: () => undefined },
      now: () => 105,
    });
    const delThread = `thread:delegated-task:${encodeURIComponent("command:mcp:ns1:delegate-task:del-carry")}`;
    assert.equal(
      startsSvc.matchRun("box", { id: delThread, parent: "orch-1" }, { id: "r-carry-1", message: idsOfAsked(1).message }),
      null,
      "post-question carry-on must never claim a start reservation",
    );
    assert.equal(
      startsSvc.matchRun("box", { id: delThread, parent: "orch-1" }, { id: "r-need-1", message: "broam:need:p1:r0:message" }),
      null,
      "question turn must never claim a start reservation",
    );
    assert.equal(store.start(delId)?.runId, null, "unbegun delegated start remains untouched by broam: messages");

    // Auto-move of an owed question on a start-begun thread sends broam:asked:<n> with AFTER_ASK_CARRY_ON and target model.
    const sentMoves: GoOn[] = [];
    const recordedMoves: import("../store/store.ts").StoredMove[] = [];
    const threads = new Map<string, ThreadRead>();
    const currentSeen = new Map<string, ThreadSeen>();
    const tId = "owed-auto-move";
    const r0 = over("r0", { message: "broam-start0-message", askedAt: 1000, began: 1000, limit: LIMIT });
    const rAsk = over("r-ask-0", { message: "broam:need:p1:r0:message", askedAt: 2000, began: 2000 });
    store.saveStart({ workspace: "box", thread: tId, models: startModels, messageIds: ["broam-start0-message"], at: 1 });
    store.keepWait({ workspace: "box", thread: tId, run: "r-ask-0", began: 2000, state: "waiting", since: 1, pool: "claude/7d", reasons: BLOCKED.reasons, reopens: BLOCKED.reopens, model: "claude-opus-5-6" });
    store.saveQuestion({ workspace: "box", thread: tId, number: 9, heldRun: "r0", message: "broam:need:p1:r0:message", run: "r-ask-0", began: 2000, agent: "claude-code", session: "s-auto", model: "claude-opus-5-6", boundFrom: 2000, state: "owed" });
    threads.set(tId, {
      thread: { workspace: "box", id: tId, project: "shop", title: tId, parent: null, group: null, latestRun: "r-ask-0", latestRunAt: 2 },
      model: startModels[0]!,
      present: null,
      last: rAsk,
      run: (id) => [r0, rAsk].find((one) => one.id === id) ?? null,
      runs: [r0, rAsk],
      limited: [r0],
      isQueueHeld: false,
      conversations: [{ id: "conv-auto", isOwn: true }],
      isGone: false,
    });
    currentSeen.set(tId, {
      workspace: "box", id: tId, project: "shop", title: tId, parent: null, group: null,
      model: startModels[0]!, active: null, latest: rAsk, isQueueWaiting: false, isGone: false,
    });
    const codexPool = { id: "codex/7d", limit: { provider: "codex", account: "codex-1", window: "7d", length: 604_800 }, kind: "weekly", used: 10, beganAt: 1, resetsAt: 604_801, expectedReset: null, planUntil: 604_801, reserve: 10, reserveLeft: 10, narrowed: new Set<string>(), slices: new Map(), types: new Map(), forecast: null, lending: null, expected: new Map(), charged: new Map(), shown: { outside: 0, before: 0, notDivided: 0 }, promotion: null, isNew: false } as const;
    const turns = new Turns({
      store,
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        activeMove: (ws, th, heldRun) => recordedMoves.find((m) => m.workspace === ws && m.thread === th && m.heldRun === heldRun && m.endedAt === null) ?? null,
      },
      meet: () => undefined,
      xolotl: { hold: async (list) => new Map(list.map(({ id }) => [id, "held" as const])) },
      server: () => ({
        isConnected: true,
        hasCatalog: true,
        instances: [
          { instance: "claudeAgent", name: "Claude", provider: "claude", isAvailable: true, models: [{ slug: "claude-opus-5-6", name: "Opus", isDefault: true, isLegacy: false }], defaultModel: { slug: "claude-opus-5-6", name: "Opus", isDefault: true, isLegacy: false } },
          { instance: "codex", name: "Codex", provider: "codex", isAvailable: true, models: [{ slug: "gpt-6.2-sol", name: "Sol", isDefault: true, isLegacy: false }], defaultModel: { slug: "gpt-6.2-sol", name: "Sol", isDefault: true, isLegacy: false } },
        ],
        agentOf: (inst) => (inst === "codex" ? "codex" : "claude-code"),
        read: async (id) => threads.get(id) ?? null,
        goOn: async (cmd) => (sentMoves.push(cmd), { refused: null }),
        resumeQueue: async () => ({ refused: null }),
      }),
      isLimited: () => true,
      isCurrent: () => true,
      through: () => 100,
      blockers: () => (_ws, _th, agent) => (agent === "codex" ? OPEN : BLOCKED),
      room: () => (_ws, _th, provider) => (provider === "codex" ? { pool: codexPool, left: 20, decision: OPEN } : null),
      autoTarget: () => (_ws, _th, _cur, cands) => {
        const pick = cands.find((c) => c.provider === "codex");
        return pick === undefined ? null : { ...pick, pool: codexPool, left: 20, decision: OPEN };
      },
      recordAutoMove: async (plan) => {
        const row: import("../store/store.ts").StoredMove = {
          number: recordedMoves.length + 1,
          workspace: plan.workspace,
          thread: plan.thread,
          kind: "auto",
          changeId: null,
          heldRun: plan.heldRun,
          from: { provider: "claude", account: "c1", window: "7d", periodStart: 1, until: 604_801 },
          to: { provider: "codex", account: "codex-1", window: "7d", instance: plan.toInstance, model: plan.toModel },
          at: plan.at,
          text: "moved",
          by: null,
          ranAt: null,
          endedAt: null,
        };
        recordedMoves.push(row);
        return row;
      },
      log: { good: () => undefined, bad: () => undefined, plain: () => undefined },
      now: () => 105,
    });
    turns.heard("box", [currentSeen.get(tId)!]);
    await until(() => sentMoves.length === 1);
    assert.equal(sentMoves[0]!.command, idsOfAsked(9).command);
    assert.equal(sentMoves[0]!.message, idsOfAsked(9).message);
    assert.equal(sentMoves[0]!.text, AFTER_ASK_CARRY_ON);
    assert.deepEqual(sentMoves[0]!.model, { instance: "codex", model: "gpt-6.2-sol" });
    await turns.stop();
  });

  test("whole snapshot (#takeRunning with isWhole) does not set BEGAN_UNSEEN or log on an open budget, but still logs when blocked", async () => {
    // 1. Open budget: reconnect snapshot sees an active run before its hook -> why stays null and hook logs nothing.
    isBlocked = false;
    const openRun = run("r-open-whole", { hasBegun: true, isOver: false, hasWorked: false, conversation: "conv-open-whole" });
    has("open-whole", openRun);
    turns.heard("box", [seen("open-whole")], true);
    assert.equal(store.decided("box", "r-open-whole")?.decision, "admitted");
    assert.equal(store.decided("box", "r-open-whole")?.why, null, "unblocked run in initial snapshot must not record BEGAN_UNSEEN");
    assert.deepEqual(await turns.begin("box", { "coding-agent": "claude-code", conversation: "conv-open-whole", thread: "open-whole", "waits-for": 2000 }), { action: "begin" });
    assert.equal(said.length, 0, "hook for unblocked run seen in initial snapshot must emit no extra admission log line");

    // 2. Closed budget: reconnect snapshot sees an active run while blocked -> keeps BEGAN_UNSEEN and logs once at hook.
    isBlocked = true;
    const blockedRun = run("r-blocked-whole", { hasBegun: true, isOver: false, hasWorked: false, conversation: "conv-blocked-whole" });
    has("blocked-whole", blockedRun);
    turns.heard("box", [seen("blocked-whole")], true);
    assert.equal(store.decided("box", "r-blocked-whole")?.decision, "admitted");
    assert.equal(store.decided("box", "r-blocked-whole")?.why, "it had begun before Broam saw it");
    assert.deepEqual(await turns.begin("box", { "coding-agent": "claude-code", conversation: "conv-blocked-whole", thread: "blocked-whole", "waits-for": 2000 }), { action: "begin" });
    assert.equal(said.some((text) => text.includes("blocked-whole") && text.includes("it had begun before Broam saw it")), true);
  });

  test("PR 52 Round 8 r5093968099: thread reads date begins, ends, admissions, and spans when the answer arrives, never when asked", async () => {
    let clock = 599;
    const readGates = new Map<string, PromiseWithResolvers<void>>();
    const readEntered = new Map<string, PromiseWithResolvers<void>>();
    const recordedAnswers: { readonly number: number; readonly answeredAt: number }[] = [];
    const presses: StoredNeed[] = [];
    await turns.stop();
    turns = make({
      now: () => clock,
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        latestNeed: (ws, th) => presses.findLast((p) => p.workspace === ws && p.thread === th) ?? null,
        needsOf: (ws, th) => presses.filter((p) => p.workspace === ws && p.thread === th),
      },
      recordNeedAnswer: async (number, _run, _began, answeredAt) => (recordedAnswers.push({ number, answeredAt }), true),
      server: () => ({
        isConnected: true,
        hasCatalog: true,
        agentOf: (instance) => AGENTS[instance] ?? null,
        instances: [{ instance: "claudeAgent", name: "Claude", provider: "claude", isAvailable: true, models: [], defaultModel: null }],
        read: async (id) => {
          readEntered.get(id)?.resolve();
          const gate = readGates.get(id);
          if (gate !== undefined) await gate.promise;
          return threads.get(id) ?? null;
        },
        goOn: async () => ({ refused: null }),
        resumeQueue: async () => ({ refused: null }),
      }),
    });

    // 1. Direct #inspectRunSpan reproduction: read begins at 599 (before interval 600), S1 begins at 601 and completes at 610, read resolves at 610.
    store.putStart({
      id: "start-r8-1", workspace: "box", requestId: "r8-1", owner: "alpha", isNamed: true, project: null, workType: "building",
      models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }], requestedThread: "t-delay", forThread: null,
      delegated: false, launchId: null, workflow: null, status: "admitted", createdAt: 590, lastAskedAt: 590, admittedAt: 590,
      chosen: { instance: "claudeAgent", model: "claude-opus-5-6" }, threadId: "t-delay", commandId: "cmd-r8-1", messageId: "msg-r8-1",
      reserved: { "claude/7d": 0.5 }, releases: {}, runId: null, runBeganAt: null, runEndedAt: null, labelledAt: null, withdrawnAt: null,
    });
    const rPrev = over("r-prev", { began: 580_000, endedAt: 599_000, message: "msg-prev" });
    has("t-delay", null, rPrev);
    const entered1 = Promise.withResolvers<void>();
    const gate1 = Promise.withResolvers<void>();
    readEntered.set("t-delay", entered1);
    readGates.set("t-delay", gate1);
    // Triggers #takeOver -> #recordShellRunSpan -> #inspectRunSpan while clock === 599 (unbegun start exists on t-delay).
    turns.heard("box", [seen("t-delay")]);
    await entered1.promise;

    // Cross the 5-minute boundary (600): S1 begins at 601 and completes at 610 before the delayed read returns!
    clock = 601;
    store.markStartBegun("start-r8-1", "t-delay", "r-s1", 601, "msg-r8-1", false);
    store.recordRunBegan("box", "t-delay", "r-s1", 601, { provider: "claude", kind: "start", beganMs: 601_000 });
    clock = 610;
    const rS1Done = over("r-s1", { began: 601_000, endedAt: 610_000, message: "msg-r8-1" });
    has("t-delay", null, rS1Done);
    threads.set("t-delay", { ...threads.get("t-delay")!, runs: [rPrev, rS1Done], run: (id) => [rPrev, rS1Done].find((x) => x.id === id) ?? null });
    gate1.resolve();
    await until(() => store.start("start-r8-1")?.runEndedAt !== null);

    assert.equal(store.start("start-r8-1")?.runEndedAt, 610, "start.runEndedAt must be dated when the read answer arrived (610), never when asked (599)");
    assert.equal(store.runSpans().find((s) => s.run === "r-s1")?.endedAt, 610, "run_span.endedAt for r-s1 must be 610");
    assert.equal(store.runSpans().find((s) => s.run === "r-prev")?.beganAt, 610, "run_span.beganAt from delayed read must be 610");
    assert.equal(store.runSpans().find((s) => s.run === "r-prev")?.endedAt, 610, "run_span.endedAt from delayed read must be 610");

    // 2. Slow hook #find in #decide: hook asks at 899, #find resolves at 902 (after interval 900) -> admission, span, and earlier start's end all get 902!
    clock = 899;
    isBlocked = false;
    store.putStart({
      id: "start-r8-2", workspace: "box", requestId: "r8-2", owner: "alpha", isNamed: true, project: null, workType: "building",
      models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }], requestedThread: "t-hook", forThread: null,
      delegated: false, launchId: null, workflow: null, status: "admitted", createdAt: 850, lastAskedAt: 850, admittedAt: 850,
      chosen: { instance: "claudeAgent", model: "claude-opus-5-6" }, threadId: "t-hook", commandId: "cmd-r8-2", messageId: "msg-r8-2",
      reserved: { "claude/7d": 0.5 }, releases: {}, runId: "r-old-s2", runBeganAt: 860, runEndedAt: null, labelledAt: null, withdrawnAt: null,
    });
    store.recordRunBegan("box", "t-hook", "r-old-s2", 860, { provider: "claude", kind: "start", beganMs: 860_000 });
    const rOldS2Done = over("r-old-s2", { began: 860_000, endedAt: 901_000, message: "msg-r8-2" });
    const rHookNow = run("r-hook-now", { began: 902_000, message: "msg-user-hook", conversation: "c-hook" });
    has("t-hook", rHookNow, rOldS2Done);
    threads.set("t-hook", { ...threads.get("t-hook")!, runs: [rOldS2Done, rHookNow], run: (id) => [rOldS2Done, rHookNow].find((x) => x.id === id) ?? null });
    const entered2 = Promise.withResolvers<void>();
    const gate2 = Promise.withResolvers<void>();
    readEntered.set("t-hook", entered2);
    readGates.set("t-hook", gate2);
    const hookPromise = turns.begin("box", { "coding-agent": "claude-code", conversation: "c-hook", thread: "t-hook", "waits-for": 2000 });
    await entered2.promise;
    clock = 902;
    gate2.resolve();
    assert.deepEqual(await hookPromise, { action: "begin" });
    assert.equal(store.start("start-r8-2")?.runEndedAt, 902, "hook #find dates ended start at post-answer time (902)");
    assert.equal(store.decided("box", "r-hook-now")?.at, 902, "hook #decide dates admission at post-answer time (902)");
    assert.equal(store.runSpans().find((s) => s.run === "r-hook-now")?.beganAt, 902, "hook #decide dates span begin at post-answer time (902)");

    // 3. Slow #readNeedAnswer read: triggered at 1199, a start run r-s3 begins at 1201 and finishes at 1204 before the read resolves at 1205 -> both answeredAt and r-s3's end get 1205!
    clock = 1199;
    presses.push({
      number: 7, changeId: "p-r8", workspace: "box", thread: "t-need", heldRun: "r-held-n",
      messageId: "broam:need:p-r8:r-held-n:message", provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6",
      at: 1180, by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    });
    store.saveQuestion({
      workspace: "box", thread: "t-need", number: 7, heldRun: "r-held-n",
      message: "broam:need:p-r8:r-held-n:message", run: "r-ask-7", began: 1185_000,
      agent: "claude-code", session: "s-need", model: "claude-opus-5-6", boundFrom: 1185_000, state: "asked",
    });
    store.putStart({
      id: "start-r8-3", workspace: "box", requestId: "r8-3", owner: "alpha", isNamed: true, project: null, workType: "building",
      models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }], requestedThread: "t-need", forThread: null,
      delegated: false, launchId: null, workflow: null, status: "admitted", createdAt: 1180, lastAskedAt: 1180, admittedAt: 1180,
      chosen: { instance: "claudeAgent", model: "claude-opus-5-6" }, threadId: "t-need", commandId: "cmd-r8-3", messageId: "msg-r8-3",
      reserved: { "claude/7d": 0.5 }, releases: {}, runId: null, runBeganAt: null, runEndedAt: null, labelledAt: null, withdrawnAt: null,
    });
    const rAskDone = over("r-ask-7", { began: 1185_000, endedAt: 1199_000, message: "broam:need:p-r8:r-held-n:message", reply: "2-3 requests: finish" });
    has("t-need", null, rAskDone);
    const entered3 = Promise.withResolvers<void>();
    const gate3 = Promise.withResolvers<void>();
    readEntered.set("t-need", entered3);
    readGates.set("t-need", gate3);
    turns.heard("box", [seen("t-need")]);
    await entered3.promise;
    clock = 1201;
    store.markStartBegun("start-r8-3", "t-need", "r-s3", 1201, "msg-r8-3", false);
    store.recordRunBegan("box", "t-need", "r-s3", 1201, { provider: "claude", kind: "start", beganMs: 1201_000 });
    clock = 1205;
    const rS3Done = over("r-s3", { began: 1201_000, endedAt: 1204_000, message: "msg-r8-3" });
    has("t-need", null, rS3Done);
    threads.set("t-need", { ...threads.get("t-need")!, runs: [rAskDone, rS3Done], run: (id) => [rAskDone, rS3Done].find((x) => x.id === id) ?? null });
    gate3.resolve();
    await until(() => recordedAnswers.length === 1);
    assert.equal(recordedAnswers[0]!.answeredAt, 1205, "#readNeedAnswer dates recorded answer at post-answer time (1205)");
    assert.equal(store.start("start-r8-3")?.runEndedAt, 1205, "#readNeedAnswer dates ended start at post-answer time (1205)");
    assert.equal(store.runSpans().find((s) => s.run === "r-s3")?.endedAt, 1205, "#readNeedAnswer dates span end at post-answer time (1205)");
  });

  test("hook holds derive asked_at_ms from waits-for and need.ask polling translates quietSince onto Xolotl's clock", async () => {
    const skew = 25_000;
    const captured: Hold[] = [];
    const mono = (): number => performance.now();
    const anchorWall = Date.now();
    const anchorMono = mono();
    const offset = (): number => anchorWall + skew - anchorMono;
    const press: StoredNeed = {
      number: 41, changeId: "p-clk", workspace: "box", thread: "ask-clock", heldRun: "h0", messageId: "broam:need:p-clk:h0:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: Math.floor(Date.now() / 1000),
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    await turns.stop();
    turns = make({
      known: {
        thread: () => undefined,
        threadOf: () => null,
        workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        latestNeed: (_ws, id) => (id === "ask-clock" ? press : null),
      },
      xolotl: {
        nowMonotonic: mono,
        clock: async () => offset(),
        offset: async () => offset(),
        hold: async (list) => {
          captured.push(...list.map((one) => ({ ...one })));
          return new Map(list.map(({ id }) => [id, "held" as HoldStatus]));
        },
      },
      askHoldAfter: 15,
    });

    // 1. Begin hook with waits-for = 1700 sends asked_at_ms = arrival + 1700 - 1500 = arrival + 200 on Xolotl's clock.
    const arrived = mono();
    has("hook-t", run("r-hook", { message: "hi" }));
    turns.heard("box", [seen("hook-t")]);
    await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-hook", thread: "hook-t", "waits-for": 1700 }, arrived);
    const beginHold = captured.find((h) => h.thread === "hook-t")!;
    assert.ok(beginHold.hookAskedAt != null, "hook hold carries hookAskedAt");
    const expectedAsked = Math.floor(arrived + 200 + offset());
    assert.equal(beginHold.hookAskedAt, expectedAsked);
    assert.equal(beginHold.waitsUntil, Math.floor(arrived + 1200 + offset()));

    // 2. need.ask 200 ms poll translates quietSince onto Xolotl's clock (+25 s skew) with waitsUntil = null and hookAskedAt = null.
    has("ask-clock", run("r-ask", { message: press.messageId }), over("h0", { limit: LIMIT }));
    turns.heard("box", [seen("ask-clock")]);
    const beforePollMono = mono();
    await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-ask", thread: "ask-clock", "waits-for": 1800 });
    await until(() => captured.some((h) => h.thread === "ask-clock" && h.quietSince !== null), 2000);
    const pollHold = captured.find((h) => h.thread === "ask-clock" && h.quietSince !== null)!;
    assert.equal(pollHold.waitsUntil, null);
    assert.equal(pollHold.hookAskedAt, null);
    assert.ok(pollHold.quietSince! >= Math.floor(beforePollMono + offset()) && pollHold.quietSince! <= Math.floor(mono() + offset()) + 5, `quietSince ${pollHold.quietSince} not on Xolotl clock`);
  });

  test("keeps hook arrival, deadline, idle quiet point and question bound on the monotonic clock across a 10 s backward wall-clock step", async () => {
    const baseWall = Date.now();
    const xolotlBase = baseWall + 25_000;
    const monoBase = performance.now();
    let wallShift = 0;
    const realDateNow = Date.now;
    const mono = (): number => performance.now() - monoBase + 10_000;
    const offset = (): number => xolotlBase - 10_000;
    const captured: Hold[] = [];
    let onReadHook: ((id: string) => void) | undefined;
    const press: StoredNeed = {
      number: 42, changeId: "p-step", workspace: "box", thread: "bound-step", heldRun: "h0", messageId: "broam:need:p-step:h0:message",
      provider: "claude", instance: "claudeAgent", model: "claude-opus-5-6", at: Math.floor(baseWall / 1000),
      by: { issuer: "i", subject: "s", name: "Ana" }, askRun: null, askBeganAt: null, answeredAt: null, answer: null,
    };
    Date.now = () => realDateNow() + wallShift;
    try {
      await turns.stop();
      turns = make({
        known: {
          thread: () => undefined,
          threadOf: () => null,
          workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
          latestNeed: (_ws, id) => (id === "bound-step" ? press : null),
        },
        server: (workspace) =>
          workspace !== "box"
            ? undefined
            : {
                isConnected: true,
                agentOf: (instance) => (instance === "claudeAgent" ? "claude-code" : instance === "codex" ? "codex" : null),
                instances: [
                  { instance: "claudeAgent", name: "Claude", provider: "claude", isAvailable: true, models: [], defaultModel: null },
                  { instance: "codex", name: "Codex", provider: "codex", isAvailable: true, models: [], defaultModel: null },
                ],
                read: async (id) => {
                  onReadHook?.(id);
                  await sleep(10);
                  return threads.get(id) ?? null;
                },
                goOn: async () => ({ refused: null }),
                resumeQueue: async () => ({ refused: null }),
              },
        xolotl: {
          nowMonotonic: mono,
          clock: async () => offset(),
          offset: async () => offset(),
          hold: async (list) => {
            captured.push(...list.map((one) => ({ ...one })));
            return new Map(list.map(({ id }) => [id, "held" as HoldStatus]));
          },
        },
        askHoldAfter: 25,
      });

      // 1. Step Broam's wall clock -10 s during T3 Code's read for a Claude Code begin hook.
      has("step-hook", run("r-step-1", { message: "hi" }));
      turns.heard("box", [seen("step-hook")]);
      const arrived = turns.nowMonotonic();
      onReadHook = (id) => {
        if (id === "step-hook") wallShift = -10_000;
      };
      await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-step-1", thread: "step-hook", "waits-for": 2000 }, arrived);
      const hookHold = captured.find((h) => h.thread === "step-hook")!;
      assert.equal(hookHold.hookAskedAt, Math.floor(arrived + 500 + offset()));
      assert.equal(hookHold.waitsUntil, Math.floor(arrived + 1500 + offset()));

      // 2. Step Broam's wall clock another -10 s during T3 Code's read for an idle Codex hold.
      wallShift = 0;
      has("step-codex", null, over("r-cx-0", { instance: "codex", conversation: "c-step-cx" }));
      const beforeIdleMono = mono();
      onReadHook = (id) => {
        if (id === "step-codex") wallShift = -10_000;
      };
      turns.heard("box", [seen("step-codex")]);
      await until(() => captured.some((h) => h.thread === "step-codex"), 1000);
      const idleHold = captured.find((h) => h.thread === "step-codex")!;
      assert.ok(idleHold.quietSince! >= Math.floor(beforeIdleMono + offset()) && idleHold.quietSince! <= Math.floor(beforeIdleMono + offset()) + 50, `quietSince shifted by wall step: ${idleHold.quietSince}`);

      // 3. Step Broam's wall clock -10 s right after admitting a need.ask turn: the 25 ms bound timer still fires promptly on the monotonic clock, and #pollAskBounds checks the monotonic clock (not Date.now()).
      wallShift = 0;
      onReadHook = undefined;
      has("bound-step", run("r-ask-step", { message: press.messageId }), over("h0", { limit: LIMIT }));
      turns.heard("box", [seen("bound-step")]);
      const beforeBoundMono = mono();
      await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-bound-step", thread: "bound-step", "waits-for": 1800 });
      wallShift = -10_000;
      await until(() => captured.some((h) => h.thread === "bound-step" && h.quietSince !== null), 500);
      const boundHold = captured.find((h) => h.thread === "bound-step" && h.quietSince !== null)!;
      assert.ok(boundHold.quietSince! >= Math.floor(beforeBoundMono + offset()) && boundHold.quietSince! <= Math.floor(mono() + offset()) + 5, `bound quietSince shifted by wall step: ${boundHold.quietSince}`);

      // 4. A +10 s forward wall-clock step does not trigger a future bound hold prematurely in #pollAskBounds.
      wallShift = 0;
      const press2: StoredNeed = { ...press, number: 43, changeId: "p-step-2", thread: "bound-fwd", messageId: "broam:need:p-step-2:h0:message" };
      await turns.stop();
      captured.length = 0;
      turns = make({
        known: {
          thread: () => undefined,
          threadOf: () => null,
          workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
          latestNeed: (_ws, id) => (id === "bound-fwd" ? press2 : null),
        },
        xolotl: {
          nowMonotonic: mono,
          clock: async () => offset(),
          offset: async () => offset(),
          hold: async (list) => {
            captured.push(...list.map((one) => ({ ...one })));
            return new Map(list.map(({ id }) => [id, "held" as HoldStatus]));
          },
        },
        askHoldAfter: 250,
      });
      has("bound-fwd", run("r-ask-fwd", { message: press2.messageId }), over("h0", { limit: LIMIT }));
      turns.heard("box", [seen("bound-fwd")]);
      await turns.begin("box", { "coding-agent": "claude-code", conversation: "c-bound-fwd", thread: "bound-fwd", "waits-for": 1800 });
      // Also enroll a second already-due row so #pollAskBounds runs at t = 5 ms while bound-fwd still has ~245 ms left.
      store.saveQuestion({ workspace: "box", thread: "bound-early", number: 44, heldRun: "h0", message: "m", run: "r-early", began: baseWall - 1000, agent: "claude-code", session: "s-early", model: "claude-opus-5-6", boundFrom: baseWall - 1000, state: "asked" });
      wallShift = 10_000;
      turns.review();
      await sleep(60);
      assert.equal(captured.some((h) => h.thread === "bound-fwd"), false, "forward wall-clock step must not trigger bound hold early");
      await until(() => captured.some((h) => h.thread === "bound-fwd" && h.quietSince !== null), 600);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("asked_at_ms margins cover 200 ms reply transit with pre-hook suggestion, edge of both margins, and all three orderings", async () => {
    // Evaluate asked_at_ms against a simulated Xolotl conversation using exact (s, d, r) timings relative to hook start = 0.
    let monoNow = 50_000;
    let xolotlNow = 1_800_000_000_000;
    let replyTransit = 0;
    let lastReqStart = -Infinity;
    const captured: Hold[] = [];
    await turns.stop();
    turns = make({
      xolotl: {
        nowMonotonic: () => monoNow,
        clock: async () => xolotlNow - monoNow - replyTransit,
        offset: async () => xolotlNow - monoNow - replyTransit,
        hold: async (list) => {
          const out = new Map<string, HoldStatus>();
          for (const hold of list) {
            captured.push({ ...hold });
            const status: HoldStatus = hold.hookAskedAt != null && lastReqStart >= hold.hookAskedAt ? "busy" : "held";
            out.set(hold.id, status);
          }
          return out;
        },
      },
    });

    const probe = async (id: string, { s = 0, d = 0, r = 0, prevReqAtHookOffset }: { readonly s?: number; readonly d?: number; readonly r?: number; readonly prevReqAtHookOffset: number }): Promise<{ readonly decision: string; readonly askedAtMs: number; readonly hookStartOnXolotl: number }> => {
      monoNow += 10_000;
      xolotlNow += 10_000;
      const hookStartXolotl = xolotlNow;
      replyTransit = r;
      lastReqStart = hookStartXolotl + prevReqAtHookOffset;
      const arrivalMono = monoNow + s + d;
      monoNow = arrivalMono;
      xolotlNow = hookStartXolotl + s + d;
      has(id, run(`r-${id}`, { message: "hi" }));
      turns.heard("box", [seen(id)]);
      await turns.begin("box", { "coding-agent": "claude-code", conversation: `c-${id}`, thread: id, "waits-for": 2000 - s }, arrivalMono);
      const hold = captured.findLast((h) => h.thread === id)!;
      return { decision: decision(`r-${id}`)!, askedAtMs: hold.hookAskedAt!, hookStartOnXolotl: hookStartXolotl };
    };

    // 1. Reviewer's case: r = 200 ms, dropped suggestion 40 ms before each hook, 3 turns in a row -> all 3 held (refused).
    for (let i = 1; i <= 3; i++) {
      const res = await probe(`rev-${i}`, { r: 200, prevReqAtHookOffset: -40 });
      assert.equal(res.askedAtMs - res.hookStartOnXolotl, 300);
      assert.equal(res.decision, "refused", `turn ${i} must be held despite 200 ms reply transit and -40 ms suggestion`);
    }

    // 2. Reply margin edges: r = 500 with suggestion at -40 -> held; r = 499 with request at 0 -> held; r = 600 with suggestion at -40 -> busy (safe fail-open beyond 500 ms limit).
    assert.equal((await probe("reply-edge-500", { r: 500, prevReqAtHookOffset: -40 })).decision, "refused");
    assert.equal((await probe("reply-edge-499", { r: 499, prevReqAtHookOffset: 0 })).decision, "refused");
    assert.equal((await probe("reply-beyond-600", { r: 600, prevReqAtHookOffset: -40 })).decision, "admitted");

    // 3. Question transit margin edges (hook timed out at 2000 ms, turn's first request began at 2000 ms, r = 0):
    //    d = 1500 -> asked_at_ms = 2000 <= 2000 -> busy (never stopped mid-turn); d = 1499 -> busy; d = 1600 -> beyond 1500 ms limit.
    const t1500 = await probe("transit-1500", { d: 1500, r: 0, prevReqAtHookOffset: 2000 });
    assert.equal(t1500.askedAtMs - t1500.hookStartOnXolotl, 2000);
    assert.equal(t1500.decision, "admitted");
    assert.equal((await probe("transit-1499", { d: 1499, r: 0, prevReqAtHookOffset: 2000 })).decision, "admitted");
    const t1600 = await probe("transit-1600", { d: 1600, r: 0, prevReqAtHookOffset: 2000 });
    assert.equal(t1600.askedAtMs - t1600.hookStartOnXolotl, 2100);

    // 4. Previous three orderings: Turn 1 ended before hook, dropped suggestion before hook, timed-out hook whose turn began at 2000 with d = 100, r = 50.
    assert.equal((await probe("ord-turn1", { s: 100, d: 20, r: 100, prevReqAtHookOffset: -50 })).decision, "refused");
    assert.equal((await probe("ord-suggest", { s: 50, d: 10, r: 200, prevReqAtHookOffset: -40 })).decision, "refused");
    assert.equal((await probe("ord-timeout", { s: 0, d: 100, r: 50, prevReqAtHookOffset: 2000 })).decision, "admitted");
  });

  test("retries an idle Codex hold once after a short pause on busy, then leaves it alone if still busy", async () => {
    let calls = 0;
    gateway = async () => (++calls === 1 ? "busy" : "held");
    has("idle-retry", null, over("r1", { instance: "codex" }));
    turns.heard("box", [seen("idle-retry")]);
    const of = (thread: string): readonly Hold[] => holds.filter((one) => one.thread === thread);
    await until(() => of("idle-retry").length === 1);
    await until(() => of("idle-retry").length === 2, 1500);
    assert.ok(of("idle-retry")[1]!.quietSince! >= of("idle-retry")[0]!.quietSince! + 400);

    // If the retry is still busy, it backs off for BUSY_FOR instead of retrying again.
    gateway = async () => "busy";
    has("still-busy", null, over("r1", { instance: "codex" }));
    turns.heard("box", [seen("still-busy")]);
    await until(() => of("still-busy").length === 2, 1500);
    await sleep(650);
    turns.review();
    await sleep(50);
    assert.equal(of("still-busy").length, 2);
  });

  test("round 2 r5093777885: late Codex sighting after a backward or forward wall-clock step during T3 Code read keeps quiet_since_ms anchored to arrival pair", async () => {
    const realDateNow = Date.now;
    const baseWall = realDateNow();
    let wallShift = 0;
    let mono = 100_000;
    const xolotlOffset = 25_000;
    const captured: Hold[] = [];
    Date.now = () => baseWall + (mono - 100_000) + wallShift;
    try {
      await turns.stop();
      let onReadHook: ((id: string) => Promise<void>) | undefined;
      let threadBySession: string | null = null;
      turns = make({
        known: {
          thread: () => undefined,
          threadOf: () => threadBySession,
          workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        },
        server: () => ({
          isConnected: true,
          agentOf: (instance) => AGENTS[instance] ?? null,
          read: async (id) => {
            if (onReadHook !== undefined) await onReadHook(id);
            return threads.get(id) ?? null;
          },
          instances: Object.keys(AGENTS).map((instance) => ({ instance, name: instance, provider: (instance === "codex" ? "codex" : instance === "antigravity" ? "antigravity" : "claude") as "claude" | "codex" | "antigravity", isAvailable: true, models: [], defaultModel: null })),
          goOn: async () => ({ refused: null }),
          resumeQueue: async () => ({ refused: null }),
        }),
        xolotl: {
          nowMonotonic: () => mono,
          clock: async () => baseWall + xolotlOffset - 100_000,
          offset: async () => baseWall + xolotlOffset - 100_000,
          hold: async (list) => {
            captured.push(...list.map((h) => ({ ...h })));
            return new Map(list.map((h) => [h.id, "held" as const]));
          },
        },
      });

      // Case 1 (exact reviewer probe): run began at +100, compacted at +150, hook arrives at +200;
      // while T3 Code's read waits, Broam's wall clock steps -10 s and first sighting arrives at +250.
      const runBegan = baseWall + 100;
      threadBySession = "cx-back";
      has("cx-back", run("r-back", { instance: "codex", began: runBegan, conversation: "conv-back" }));
      mono = 100_200;
      const arrivalBack = turns.clock(); // { mono: 100_200, wall: baseWall + 200 }
      onReadHook = async (id) => {
        if (id !== "cx-back") return;
        mono = 100_250;
        wallShift = -10_000;
        turns.heard("box", [seen("cx-back")]);
      };
      await turns.begin("box", { "coding-agent": "codex", conversation: "conv-back", "waits-for": 1800 }, arrivalBack);
      const backHold = captured.findLast((h) => h.thread === "cx-back")!;
      // quietSince must be anchored at runBegan (+100 -> baseWall + 25_100), strictly before compaction (+150), NOT +200!
      assert.equal(backHold.quietSince, baseWall + xolotlOffset + 100);

      // Case 2: forward +10 s wall-clock step during read + late sighting at +250 also leaves quietSince at +100.
      wallShift = 0;
      mono = 101_000;
      const runBeganFwd = baseWall + 1100;
      threadBySession = "cx-fwd";
      has("cx-fwd", run("r-fwd", { instance: "codex", began: runBeganFwd, conversation: "conv-fwd" }));
      mono = 101_200;
      const arrivalFwd = turns.clock(); // { mono: 101_200, wall: baseWall + 1200 }
      onReadHook = async (id) => {
        if (id !== "cx-fwd") return;
        mono = 101_250;
        wallShift = 10_000;
        turns.heard("box", [seen("cx-fwd")]);
      };
      await turns.begin("box", { "coding-agent": "codex", conversation: "conv-fwd", "waits-for": 1800 }, arrivalFwd);
      const fwdHold = captured.findLast((h) => h.thread === "cx-fwd")!;
      assert.equal(fwdHold.quietSince, baseWall + xolotlOffset + 1100);

      // Case 3: T3 Code server clock is +5 s ahead of Broam, but Broam sighted the run monotonically at +120 before hook arrived at +200.
      wallShift = 0;
      mono = 102_120;
      threadBySession = "cx-ahead";
      has("cx-ahead", run("r-ahead", { instance: "codex", began: baseWall + 7_100, conversation: "conv-ahead" }));
      turns.heard("box", [seen("cx-ahead")]); // saw.mono = 102_120
      mono = 102_200;
      const arrivalAhead = turns.clock();
      onReadHook = undefined;
      await turns.begin("box", { "coding-agent": "codex", conversation: "conv-ahead", "waits-for": 1800 }, arrivalAhead);
      const aheadHold = captured.findLast((h) => h.thread === "cx-ahead")!;
      assert.equal(aheadHold.quietSince, baseWall + xolotlOffset + 2120);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("keeps pre-wait arrival clock pair apart from post-read observedAt/settledAt when admitting a start's run off an active hold", async () => {
    const realDateNow = Date.now;
    let mono = 500_000;
    const baseWall = 1_800_000_000_000;
    let wallShift = 0;
    let nowSec = Math.floor(baseWall / 1000);
    Date.now = () => baseWall + (mono - 500_000) + wallShift;
    try {
      const threads = new Map<string, ThreadRead>();
      const session = sessionDigest("codex", "conv-start");
      const has = (id: string, current: RunRead): void => {
        threads.set(id, {
          thread: { workspace: "box", id, project: "shop", title: id, parent: null, group: null, latestRun: current.id, latestRunAt: Math.floor(current.began / 1000) },
          model: { instance: current.instance, model: current.model },
          isGone: false,
          isQueueHeld: false,
          present: current,
          last: current,
          runs: [current],
          limited: [],
          conversations: [{ id: "conv-start", isOwn: true }],
          run: (runId) => (runId === current.id ? current : null),
        });
      };

      const startRun = run("r-start", { instance: "codex", began: baseWall + 50, conversation: "conv-start", message: "broam:start:msg-1" });
      has("t-start", startRun);
      let endHoldHook: (() => Promise<void>) | undefined;
      let isBlocked = true;
      turns = make({
        now: () => nowSec,
        blockers: () => (_w, _t, _a, _m, start) => (start !== undefined || !isBlocked ? OPEN : BLOCKED),
        matchStart: (_w, _t, r, at) => (r.id === "r-start" ? { startId: "s-1", owner: "storefront", isNamed: true, project: null, workType: "building", reservationPool: "codex/7d", at: at! } as never : null),
        known: {
          thread: () => undefined,
          threadOf: (_w, s) => (s === session ? "t-start" : null),
          workspaces: () => [{ id: "box", name: "box", address: "", held: true, joinedAt: 0, clients: ["agents/box"] }],
        },
        server: () => ({
          isConnected: true,
          agentOf: (instance) => AGENTS[instance] ?? null,
          read: async (id) => {
            // Advance Broam's wall seconds while reading so observedAt reflects post-read wall time.
            nowSec += 5;
            mono += 20;
            return threads.get(id) ?? null;
          },
          instances: Object.keys(AGENTS).map((instance) => ({ instance, name: instance, provider: (instance === "codex" ? "codex" : instance === "antigravity" ? "antigravity" : "claude") as "claude" | "codex" | "antigravity", isAvailable: true, models: [], defaultModel: null })),
          goOn: async () => ({ refused: null }),
          resumeQueue: async () => ({ refused: null }),
        }),
        xolotl: {
          nowMonotonic: () => mono,
          clock: async () => baseWall + 25_000 - 500_000,
          offset: async () => baseWall + 25_000 - 500_000,
          hold: async (list) => {
            if (list.length === 0 && endHoldHook !== undefined) await endHoldHook();
            return new Map(list.map((h) => [h.id, "held" as const]));
          },
        },
      });

      // Place an initial hold on conv-start via an ordinary blocked turn first.
      const blockedRun = run("r-prev", { instance: "codex", began: baseWall, conversation: "conv-start", message: "user-1" });
      has("t-start", blockedRun);
      await turns.begin("box", { "coding-agent": "codex", conversation: "conv-start", "waits-for": 1800 }, turns.clock());
      assert.equal(store.decided("box", "r-prev")?.decision, "refused");

      // Now the admitted start's run arrives while that hold is still up.
      // During holds.end(session), Broam's wall clock jumps +30 s forward (far past wall-until) and nowSec advances +3 s,
      // while the monotonic clock only advances +30 ms (still well before monotonic `until`).
      has("t-start", startRun);
      const arrival = turns.clock();
      endHoldHook = async () => {
        wallShift = 30_000;
        nowSec += 3;
        mono += 30;
      };
      const settledExpected = nowSec + 5 + 3;
      const ans = await turns.begin("box", { "coding-agent": "codex", conversation: "conv-start", "waits-for": 1800 }, arrival);
      assert.equal(ans.action, "begin");
      const decided = store.decided("box", "r-start");
      assert.equal(decided?.decision, "admitted");
      assert.equal(decided?.why, null, "monotonic deadline survives a +30 s wall-clock jump during holds.end");
      assert.notEqual(decided?.clearSince, null);
      assert.equal(decided?.at, settledExpected, "post-holds.end settlement dates Decided.at on Broam's wall clock");
      const span = store.runSpansOfThread("box", "t-start").find((one) => one.run === "r-start");
      assert.equal(span?.beganAt, settledExpected, "post-holds.end settlement dates run_span on Broam's wall clock");
      isBlocked = false;
    } finally {
      Date.now = realDateNow;
    }
  });

  test("keeps a loan claim alive across a delayed shell update for an earlier run, and ends it only on detail evidence for that run (issue #56)", async () => {
    room = 1;
    const r1 = over("1", { conversation: "c1", began: Date.now() - 60_000, endedAt: Date.now() - 30_000 });
    const r2 = run("2", { conversation: "c1", began: Date.now() });
    has("one", r2, r1);
    threads.set("one", { ...threads.get("one")!, runs: [r1, r2], run: (id) => [r1, r2].find((one) => one.id === id) ?? null });

    await ask({ thread: "one", conversation: "c1" });
    assert.deepEqual(turns.claims().map(({ thread, run: of, endedAt }) => [thread, of, endedAt]), [["one", "2", null]]);

    // Delayed shell update reporting only previous run "1" as over and no active run must not end claim "2".
    turns.heard("box", [{ ...seen("one"), active: null, latest: r1 }]);
    await sleep(40);
    assert.deepEqual(turns.claims().map(({ thread, run: of, endedAt }) => [thread, of, endedAt]), [["one", "2", null]], "delayed shell update about run 1 keeps claim 2 open");

    // Current run "2" appears active, and advancing through the next measured interval keeps it alive.
    turns.heard("box", [{ ...seen("one"), active: "2", latest: r2 }]);
    through = Math.floor(Date.now() / 1000) + 600;
    assert.deepEqual(turns.claims().map(({ thread, run: of, endedAt, isRunning }) => [thread, of, endedAt, isRunning]), [["one", "2", null, true]]);

    // Once a third run begins and thread detail reports run "2" as final, inspection ends claim "2" by its own final state.
    const r2Done = over("2", { conversation: "c1", began: r2.began, endedAt: Date.now() });
    const r3 = run("3", { conversation: "c1", began: Date.now() + 10 });
    has("one", r3, r2Done);
    threads.set("one", { ...threads.get("one")!, runs: [r1, r2Done, r3], run: (id) => [r1, r2Done, r3].find((one) => one.id === id) ?? null });
    turns.heard("box", [{ ...seen("one"), active: "3", latest: r3 }]);
    await until(() => turns.claims().every((c) => c.run !== "2"));
    assert.deepEqual(turns.claims().map(({ thread, run: of, endedAt }) => [thread, of, endedAt]), [["one", "3", null]], "detail read with final state for run 2 ends claim 2 while new run 3 holds its own claim");
  });
});
