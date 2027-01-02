import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text as readStream } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { sessionDigest } from "../src/sources/sessions.ts";
import type { TurnStore } from "../src/store/turn-store.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import { PROVIDER_FAILED, PROVIDERS_OWN, type Agent, type Desk } from "./stand-ins/desk.ts";
import { latestExecuted, type T3CodeStandIn } from "./stand-ins/t3code.ts";
import { until } from "./until.ts";

/** How many sequences are played, and how much happens in each. `SEQUENCES=40 node --test tests/random-holding.test.ts` plays more. */
const SEQUENCES = Number(process.env["SEQUENCES"] ?? 4);
const EVENTS = 45;
const FIRST = Number(process.env["SEED"] ?? 1);
const AGENTS = ["claude-code", "codex", "antigravity"] as const;
/** How long a thread can take to go on in a workspace that is well, once nothing blocks it: a round of five seconds, and a look. */
const GOES_ON = 8000;
/** How Broam's reason begins, which Antigravity's hook gives and T3 Code shows. */
const HELD = "Storefront has no rolling share";

type Random = () => number;
function randomOf(seed: number): Random {
  let state = seed * 2_654_435_761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

suite("whatever happens to held threads", { concurrency: 8 }, () => {
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    const skew = Math.round((randomOf(seed + 10_000)() * 2 - 1) * 30_000);
    test(
      `none is stuck or runs twice, and no turn that had begun is stopped (sequence ${seed}, skew ${skew} ms)`,
      Holding.with((broam, desk) => play(randomOf(seed), broam, desk), (serving) => serving.xolotl.holds.restart(skew)),
    );
  }

  test("with random Xolotl and hook transit inside the margins, closed-budget turns are held and none is stopped in its middle", Holding.with(async (broam, desk) => {
    const random = randomOf(42_421);
    const { holds } = broam.serving.xolotl;
    holds.takes = () => [Math.floor(random() * 120), Math.floor(random() * 300)];
    desk.hookTransit = () => Math.floor(random() * 300);
    desk.open("cc", "claude-code");
    desk.open("cx", "codex");
    const convCc = desk.conversation("cc", "claude-code");
    await broam.close();
    for (let round = 0; round < 6; round++) {
      // Dropped suggestion ~40 ms before each Claude Code hook under random 0..300 ms Xolotl reply transit and 0..300 ms hook transit.
      const ac = new AbortController();
      void fetch(`${broam.serving.xolotl.url}/claude/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer xol_box", "x-claude-code-session-id": convCc, "x-takes": "1500" },
        signal: ac.signal,
      }).catch(() => undefined);
      await sleep(40);
      ac.abort();
      const ccRun = desk.send("cc", { requests: [20, 20], tool: 150 });
      assert.equal((await desk.over("cc", ccRun)).failure?.class, "usage_limit", `closed-budget Claude Code round ${round + 1} was let through`);
      const cxRun = desk.send("cx", { requests: [20, 20], tool: 150 });
      assert.equal((await desk.over("cx", cxRun)).failure?.class, "usage_limit", `closed-budget Codex round ${round + 1} was let through`);
    }
    for (const id of ["cc", "cx"]) {
      assert.deepEqual(desk.runs(id).filter(({ hasWorked, status }) => hasWorked && status !== "completed"), [], `${id}: a turn was stopped in its middle`);
    }
  }, (serving) => serving.xolotl.holds.restart(Math.round((randomOf(42_422)() * 2 - 1) * 30_000))));

  test("with Xolotl reply transit outside 500 ms and hook transit up to 1500 ms, no turn is stopped in its middle", Holding.with(async (broam, desk) => {
    const random = randomOf(42_423);
    const { holds } = broam.serving.xolotl;
    holds.takes = () => [Math.floor(random() * 200), 550 + Math.floor(random() * 650)];
    desk.hookTransit = () => Math.floor(random() * 1400);
    desk.open("outer-cc", "claude-code");
    desk.open("outer-cx", "codex");
    const convCc = desk.conversation("outer-cc", "claude-code");
    await broam.close();
    for (let round = 0; round < 4; round++) {
      const ac = new AbortController();
      void fetch(`${broam.serving.xolotl.url}/claude/v1/messages`, {
        method: "POST",
        headers: { authorization: "Bearer xol_box", "x-claude-code-session-id": convCc, "x-takes": "1500" },
        signal: ac.signal,
      }).catch(() => undefined);
      await sleep(40);
      ac.abort();
      const ccRun = desk.send("outer-cc", { requests: [20, 20], tool: 200 });
      await desk.over("outer-cc", ccRun);
      const cxRun = desk.send("outer-cx", { requests: [20, 20], tool: 200 });
      await desk.over("outer-cx", cxRun);
    }
    for (const id of ["outer-cc", "outer-cx"]) {
      assert.deepEqual(desk.runs(id).filter(({ hasWorked, status }) => hasWorked && status !== "completed"), [], `${id}: a turn was stopped in its middle outside reply margin`);
    }
  }, (serving) => serving.xolotl.holds.restart(Math.round((randomOf(42_424)() * 2 - 1) * 30_000))));
});

suite("whatever happens under wall-clock steps during reads and a spoiling hook proxy", () => {
  test("random wall-clock steps during T3 Code reads and spoiled hook answers stop no turn in its middle and lose no standing hold", Holding.with(async (broam, desk) => {
    const random = randomOf(42_425);
    const { box, xolotl: { holds } } = broam.serving;
    const realDateNow = Date.now;
    let wallShift = 0;
    Date.now = () => realDateNow() + wallShift;
    const proxy = createServer(async (req, res) => {
      try {
        const body = await readStream(req);
        const upstream = fetch(`${broam.serving.broam.url}${req.url}`, {
          method: req.method ?? "POST",
          headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(req.headers.authorization === undefined ? {} : { authorization: req.headers.authorization }) },
          body,
        }).catch(() => null);
        const mode = Math.floor(random() * 4);
        if (mode === 0) {
          const ans = await upstream;
          if (ans === null) return void res.writeHead(502).end("upstream failed");
          return void res.writeHead(ans.status, { "content-type": "application/json" }).end(await ans.text());
        }
        await Promise.race([upstream, sleep(Math.floor(random() * 80))]);
        if (mode === 1) return void res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
        if (mode === 2) return void res.destroy();
        return void res.writeHead(200, { "content-type": "application/json" }).end(random() < 0.5 ? "not json" : "{}");
      } catch {
        res.destroy();
      }
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    try {
      holds.takes = () => [Math.floor(random() * 120), Math.floor(random() * 250)];
      desk.hookTransit = () => Math.floor(random() * 200);
      desk.asksElsewhere.set("claude-code", proxyUrl);
      desk.asksElsewhere.set("codex", proxyUrl);
      desk.learnsLate = 80;
      await broam.close();
      box.onRead = async () => {
        wallShift = random() < 0.5 ? -10_000 : 10_000;
        await sleep(Math.floor(random() * 120));
      };
      const ids: string[] = [];
      for (let round = 0; round < 4; round++) {
        wallShift = 0;
        const ccId = `step-cc-${round}`;
        const cxId = `step-cx-${round}`;
        ids.push(ccId, cxId);
        desk.open(ccId, "claude-code");
        desk.open(cxId, "codex");
        const ccRun = desk.send(ccId, { requests: [20, 20], tool: 200 });
        const cxRun = desk.send(cxId, { compacts: round % 2 === 0, requests: [20, 20], tool: 200 });
        await Promise.all([desk.over(ccId, ccRun), desk.over(cxId, cxRun)]);
      }
      for (const id of ids) {
        assert.deepEqual(desk.runs(id).filter(({ hasWorked, status }) => hasWorked && status !== "completed"), [], `${id}: a turn was stopped in its middle`);
      }
    } finally {
      Date.now = realDateNow;
      box.onRead = () => undefined;
      desk.asksElsewhere.clear();
      proxy.closeAllConnections();
      proxy.close();
      await once(proxy, "close");
    }
  }, (serving) => serving.xolotl.holds.restart(Math.round((randomOf(42_426)() * 2 - 1) * 30_000))));
});

async function play(random: Random, broam: Holding, desk: Desk): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...from: readonly Value[]): Value => from[Math.floor(random() * from.length)]!;
  const threads = AGENTS.flatMap((agent) => [1, 2].map((number) => ({ id: `${agent}-${number}`, agent })));
  for (const { id, agent } of threads) desk.open(id, agent);
  // Nothing ever goes wrong with the server of the other workspace.
  const well = await broam.another("well");
  const others = AGENTS.map((agent) => ({ id: `well-${agent}`, agent }));
  for (const { id, agent } of others) well.desk.open(id, agent);
  const isIdle = (id: string): boolean => desk.runs(id).every(({ status }) => status !== "running");
  const isLimited = (id: string): boolean => isIdle(id) && latestExecuted(desk.runs(id))?.failure?.class === "usage_limit";
  /** Since when the budget is closed, as Broam has said, or `null`. Whatever Broam sends has to have been sent before. */
  let closedAt: number | null = null;
  const watch = ({ box, desk }: Pick<typeof well, "box" | "desk">): void => {
    const take = box.onDispatch;
    box.onDispatch = (sent) => {
      // One can be on its way while it closes.
      if (sent.commandId.startsWith("broam:") && closedAt !== null && Date.now() - closedAt > 100) wrong.push(`${sent.commandId} came ${Date.now() - closedAt} ms after the budget closed`);
      // T3 Code itself refuses to continue a run that is no longer the latest one. A message and a queue would come after whatever ran since.
      const [, kind, after] = /^broam:(message|queue):(.+)$/u.exec(sent.commandId) ?? [];
      if (kind !== undefined && !desk.commands.has(sent.commandId)) {
        const [since] = desk.runs(sent.threadId).filter(({ startedAt }) => startedAt !== null && startedAt >= desk.run(sent.threadId, after!).endedAt!).filter(({ id }) => id !== after);
        const named = box.named.get(sent.threadId);
        if (since !== undefined && Date.now() - since.startedAt! > 2300) wrong.push(`${sent.commandId} came ${Date.now() - since.startedAt!} ms after ${since.id} had begun`);
        if (since !== undefined && named?.run !== after && Date.now() - named!.at > 200) wrong.push(`${sent.commandId} came ${Date.now() - named!.at} ms after T3 Code had told of ${named!.run}`);
      }
      return take(sent);
    };
  };
  watch({ box, desk });
  watch(well);
  const wrong: string[] = [];
  let hookSlow = 0;
  let spoilHooks = false;
  const baseDelay = Math.floor(random() * 100);
  const baseReply = Math.floor(random() * 250);
  const baseHook = Math.floor(random() * 250);
  let settledMode = false;
  const broamUrl = serving.broam.url;
  const hookProxy = createServer(async (req, res) => {
    try {
      const body = await readStream(req);
      const upstream = fetch(`${broamUrl}${req.url}`, {
        method: req.method ?? "POST",
        headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(req.headers.authorization === undefined ? {} : { authorization: req.headers.authorization }) },
        body,
      }).catch(() => null);
      if (!spoilHooks || settledMode || random() < 0.4) {
        const ans = await upstream;
        if (ans === null) return void res.writeHead(502).end("upstream failed");
        return void res.writeHead(ans.status, { "content-type": "application/json" }).end(await ans.text());
      }
      // Wait until Broam has received/acted or a brief delay, then spoil the reply after Broam may have placed a hold.
      await Promise.race([upstream, sleep(80)]);
      const how = Math.floor(random() * 3);
      if (how === 0) return void res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
      if (how === 1) return void res.destroy();
      return void res.writeHead(200, { "content-type": "application/json" }).end(random() < 0.5 ? "not json" : "{}");
    } catch {
      res.destroy();
    }
  });
  hookProxy.listen(0, "127.0.0.1");
  await once(hookProxy, "listening");
  const proxyUrl = `http://127.0.0.1:${(hookProxy.address() as AddressInfo).port}`;
  desk.asksElsewhere.set("claude-code", proxyUrl);
  desk.asksElsewhere.set("codex", proxyUrl);
  const calm = (): void => {
    [holds.delay, holds.answersAfter, hookSlow, spoilHooks, box.loses, serving.xolotl.isSilent] = [0, 0, 0, false, null, false];
    [slow.list, slow.question, slow.answer] = [0, 0, 0];
    desk.limited.clear();
  };
  /** Does something while Broam is away. What T3 Code told it right before it stopped can be unread, and is not told. */
  const away = async (work: () => unknown): Promise<void> => {
    const read = Date.now() - 250;
    await serving.halt();
    for (const { toldOf } of [box, well.box]) for (const [run, at] of toldOf) if (at > read) toldOf.delete(run);
    await work();
    await serving.restart();
  };
  // Each message on its way takes a time of its own, up to what its channel takes at most now (with random in-margin transit on Xolotl and hooks even when calm).
  const slow = { list: 0, question: 0, answer: 0 };
  const chance = randomOf(random() * 1e9);
  const takes = (most: number): number => Math.floor(chance() * most);
  box.listTakes = () => takes(slow.list);
  box.readTakes = () => [takes(slow.question), takes(slow.answer)];
  holds.takes = () => (settledMode ? [0, 0] : [takes(holds.delay || baseDelay), takes(holds.answersAfter || baseReply)]);
  desk.hookTransit = () => (settledMode ? 0 : takes(hookSlow || baseHook));

  const events: Record<string, (id: string, agent: Agent) => unknown> = {
    "the budget closes": async () => {
      await broam.close();
      closedAt = Date.now();
    },
    "the budget opens": async () => {
      closedAt = null;
      await broam.open();
    },
    "the budget opens for a moment": async () => {
      closedAt = null;
      await broam.open();
      await sleep(one(0, 20, 100, 400, 1000));
      await broam.close();
      closedAt = Date.now();
    },
    // T3 Code has made its answer about a thread that is held, and a person goes on with it before that arrives.
    "a person goes on with a thread while Broam looks at it": async (id) => {
      if (!isLimited(id)) return;
      const [made, arrives] = [Promise.withResolvers<true>(), Promise.withResolvers<void>()];
      let left = one(1, 2);
      box.onRead = (thread) => (thread === id && --left === 0 ? (made.resolve(true), arrives.promise) : undefined);
      closedAt = null;
      await broam.open();
      if ((await Promise.race([made.promise, sleep(1000, false)])) && isIdle(id)) {
        if (one(true, false)) box.disconnect();
        await desk.over(id, desk.send(id));
        await sleep(one(0, 300, 2500));
      }
      box.onRead = () => undefined;
      arrives.resolve();
    },
    "a person sends a message": (id) => desk.send(id, { requests: Array.from({ length: one(1, 2, 3) }, () => one(5, 20, 60)), tool: one(0, 40, 200) }),
    "a person sends one in the other workspace": () => well.desk.send(one(...others).id),
    "a person sends another": (id) => desk.send(id),
    "a person sends two, of which the second waits": (id) => [desk.send(id), desk.send(id)],
    "a person sends two, of which the second meets the provider's own limit": (id) => [desk.send(id), desk.send(id, { isLimited: true })],
    // The first is refused, and the news of that arrives when the second has met its provider.
    "the budget closes and opens around the first of two": async (id) => {
      await broam.close();
      closedAt = Date.now();
      if (!isIdle(id)) return;
      slow.list = one(0, 600, 1200, 2500);
      const first = desk.send(id);
      desk.send(id, { isLimited: true });
      await desk.over(id, first);
      closedAt = null;
      await broam.open();
    },
    // What a person begins is refused without a hook in Codex, and the news of that arrives when the budget is open.
    "a person presses Continue while it is held, and the budget opens": async (id) => {
      await broam.close();
      closedAt = Date.now();
      if (!isLimited(id)) return;
      await sleep(one(0, 100, 700));
      if (!isLimited(id)) return;
      slow.list = one(300, 1500);
      await desk.over(id, desk.resume(id));
      closedAt = null;
      await broam.open();
    },
    "a person sends one that meets the provider's own limit": (id) => desk.send(id, { isLimited: true }),
    "a person sends one at which the provider fails": (id) => desk.send(id, { fails: true }),
    "a person empties the queue": (id) => desk.empty(id),
    "a person presses Continue": (id) => isLimited(id) && desk.resume(id),
    "T3 Code resumes by itself": (id) => isLimited(id) && desk.resumeItself(id),
    "background work wakes it": (id, agent) => agent !== "codex" && desk.runs(id).length > 0 && isIdle(id) && desk.wake(id),
    "Xolotl is slow": () => (holds.delay = one(100, 400, 900, 2200)),
    "Xolotl answers late": () => (holds.answersAfter = one(100, 400, 900, 2200)),
    "a hook's question is slow": () => (hookSlow = one(100, 400, 900, 1400)),
    "a proxy spoils hook answers": () => (spoilHooks = true),
    "Xolotl restarts with another clock": () => {
      // Forward clock jump or steady clock on restart (backward wall-clock step across restart within the renewal window is an accepted limit).
      const nextSkew = Math.max(-30_000, holds.behind - one(0, 5_000, 15_000, 30_000));
      holds.restart(nextSkew);
    },
    "Xolotl does not answer": () => (serving.xolotl.isSilent = true),
    "Xolotl starts again": () => holds.restart(holds.behind),
    "T3 Code starts again": (id) => isIdle(id) && desk.restart(id),
    // A machine starts again: Broam is away for a while, and T3 Code goes on by itself with what waited.
    "Broam is away while T3 Code starts again and resumes by itself": () =>
      away(async () => {
        holds.age(16_000);
        const waiting = threads.filter((one) => isLimited(one.id));
        for (const one of waiting) desk.restart(one.id);
        await Promise.all(waiting.map((one) => desk.over(one.id, desk.resumeItself(one.id))));
      }),
    "the connection to T3 Code is lost": () => box.disconnect(),
    "T3 Code tells late what changes": () => (slow.list = one(100, 700, 2500)),
    "T3 Code is slow": () => (slow.question = one(100, 700, 2300)),
    "T3 Code answers late": () => (slow.answer = one(100, 700, 2300)),
    "a provider refuses everything": (_id, agent) => desk.limited.add(agent),
    "what Broam sends is lost": () => (box.loses = one("message", "answer")),
    "all is well again": calm,
    "Broam starts again": () => away(() => undefined),
    "Broam is away for longer than a hold": () => away(() => (holds.age(16_000), sleep(100))),
  };
  const often = ["a person sends one in the other workspace", "Broam is away while T3 Code starts again and resumes by itself", "a person sends two, of which the second waits", "a person sends two, of which the second meets the provider's own limit", "the budget closes and opens around the first of two", "a person presses Continue while it is held, and the budget opens", "T3 Code tells late what changes", "a person goes on with a thread while Broam looks at it", "the budget opens for a moment", "the budget closes", "the budget opens", "a person sends a message", "a person sends another", "a person presses Continue", "T3 Code resumes by itself", "all is well again"];
  const names = [...Object.keys(events), ...often, ...often];
  const story: string[] = [];
  const began = Date.now();
  for (let count = 0; count < EVENTS; count++) {
    const [name, { id, agent }] = [one(...names), one(...threads)];
    story.push(`${String(Date.now() - began).padStart(6)} ${name}, ${id}`);
    await events[name]!(id, agent);
    await sleep(one(0, 10, 60, 250));
  }

  const goesOn = (): boolean => others.every(({ id }) => well.desk.runs(id).every(({ status }) => status !== "running" && status !== "queued") && latestExecuted(well.desk.runs(id))?.failure === undefined);
  const settled = async (): Promise<boolean> => {
    for (const { id } of threads.filter((one) => isIdle(one.id))) {
      const waiting = desk.runs(id).filter(({ status }) => status === "queued");
      if (latestExecuted(desk.runs(id))?.failure?.message === PROVIDERS_OWN) desk.resume(id);
      else if (waiting.length > 0 && waiting.every(({ heldBy }) => heldBy === PROVIDERS_OWN || heldBy === PROVIDER_FAILED)) desk.resumeQueue(id);
    }
    return threads.every(({ id }) => isIdle(id) && desk.runs(id).every(({ status }) => status !== "queued") && !isLimited(id)) && holds.held.length === 0 && (await broam.held()).length === 0;
  };
  const told = (): string => [...story, ...[...threads.map(({ id }) => ({ id, runs: desk.runs(id) })), ...others.map(({ id }) => ({ id, runs: well.desk.runs(id) }))].map(({ id, runs }) => `${id}: ${runs.map((run) => `${run.id.slice(-8)} ${run.status}${run.failure === undefined ? "" : ` (${run.failure.message.slice(0, 40)})`}${run.isHeld ? ` held by ${run.heldBy?.slice(0, 20)}` : ""}${run.continues === undefined ? "" : ` after ${run.continues.slice(-8)}`}${run.message.startsWith("broam:message") ? ` told to go on after ${run.message.split(":")[2]!.slice(-8)}` : ""}`).join(", ")}`), `commands: ${JSON.stringify([...desk.commands])}`, ...serving.said.slice(-15)].join("\n");
  try {
    // The budget opens while this server is as it is, slow or gone. The other workspace does not wait for it.
    const isGone = one("as it is", "slow", "gone");
    story.push(`       in the end the server is ${isGone}`);
    if (isGone === "slow") box.readTakes = () => [0, 2150];
    if (isGone === "gone") await box.stop();
    [holds.delay, holds.answersAfter, serving.xolotl.isSilent] = [0, 0, false];
    closedAt = null;
    await broam.open();
    await until(goesOn, GOES_ON);
    // Then nothing is wrong any more. What the provider itself refused, and what waits behind that, a person goes on with.
    if (isGone === "gone") await box.start();
    box.readTakes = () => [0, 0];
    settledMode = true;
    calm();
    await until(settled, 30_000);
    // What was slow before can still arrive.
    await sleep(2500);
    await until(settled, 10_000);
    assert.deepEqual(wrong, []);
    for (const { id } of threads) {
      const runs = desk.runs(id);
      assert.deepEqual(runs.filter(({ hasWorked, status, failure }) => hasWorked && status !== "completed" && failure?.message !== PROVIDER_FAILED && failure?.message !== PROVIDERS_OWN), [], `${id}: a turn that had begun was stopped`);
      for (const { id: run } of runs) {
        const after = runs.filter(({ continues, message, status }) => status === "completed" && (continues === run || message === `broam:message:${run}:message`));
        assert.ok(after.length <= 1, `${id}: it went on twice after ${run}`);
      }
    }
    for (let round = 0; ; round++) {
      await serving.halt();
      const kept = serving.turns();
      const waits = kept.waits();
      try {
        if (round === 0) compare(kept, serving, [{ box, desk, threads }, { ...well, threads: others }]);
      } finally {
        kept.close();
      }
      if (waits.length === 0) break;
      assert.ok(round < 3, `it is still remembered that these wait: ${waits.map(({ thread, state, run }) => `${thread} ${state} after ${run}`).join(", ")}`);
      await serving.restart();
      await sleep(1000);
    }
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${told()}`);
  } finally {
    desk.asksElsewhere.clear();
    hookProxy.closeAllConnections();
    hookProxy.close();
    await once(hookProxy, "close");
  }
}

/** Compares what Broam wrote about every run with what became of it, as the gateway, the hooks and the providers know it. */
function compare(kept: TurnStore, { xolotl }: Serving, workspaces: readonly { readonly box: T3CodeStandIn; readonly desk: Desk; readonly threads: readonly { readonly id: string; readonly agent: Agent }[] }[]): void {
  const wrong: string[] = [];
  for (const { box, desk, id, agent } of workspaces.flatMap(({ threads, ...there }) => threads.map((thread) => ({ ...there, ...thread })))) {
    const session = sessionDigest(agent, desk.conversation(id));
    const holds = kept.holdsOf(box.id, id, 0);
    for (const { at } of xolotl.holds.asked.filter((one) => one.session === session && one.isRefused)) {
      if (!kept.holdsOf(box.id, id, at).some(({ askedAt }) => askedAt <= at)) wrong.push(`${id}: Broam did not know of the hold that refused a request at ${at}`);
    }
    for (const { id: run, startedAt, endedAt, failure, continues, hasWorked } of desk.runs(id).filter(({ startedAt }) => startedAt !== null)) {
      const decided = kept.decided(box.id, run);
      const isRefused = xolotl.holds.asked.some((one) => one.run === run && one.isRefused) || (failure?.message.startsWith(HELD) ?? false);
      const says = `${run} ${isRefused ? "was refused" : "was not refused"}, and Broam has it as ${decided?.decision ?? "nothing"}`;
      // T3 Code also resumes a coding agent that needs a message. That does nothing, and the thread waits after it as before.
      const didNothing = continues !== undefined && failure !== undefined && failure.class !== "usage_limit" && !hasWorked;
      if (["resume", "message"].some((kind) => desk.commands.has(`broam:${kind}:${run}`)) && !didNothing && !["refused", "paused"].includes(decided?.decision ?? "")) wrong.push(`Broam went on after ${says}`);
      if (desk.commands.has(`broam:queue:${run}`) && failure !== undefined) wrong.push(`Broam let the queue follow ${run}, which failed`);
      // Accepted: T3 Code never told Broam how it ended, because something else ran before Broam was back, or right after it. Nothing depends on it then, or Broam would have looked.
      if (!box.toldOf.has(run)) continue;
      if (isRefused && decided?.decision !== "refused") wrong.push(says);
      else if (!isRefused && decided?.decision === "refused") {
        // Accepted: its provider refused it while a hold could have, as far as Broam knew. It is tried once more.
        const { clearSince } = decided;
        const couldBe = holds.some(({ id: hold, askedAt }) => askedAt <= endedAt! && (clearSince === null ? kept.holdsOf(box.id, id, startedAt!).some((one) => one.id === hold) : askedAt >= clearSince));
        if (failure?.message !== PROVIDERS_OWN || !couldBe) wrong.push(says);
      }
    }
  }
  assert.deepEqual(wrong, []);
}
