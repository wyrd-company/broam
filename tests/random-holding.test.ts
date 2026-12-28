import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { Holding } from "./holding.ts";
import { PROVIDER_FAILED, type Agent, type Desk } from "./stand-ins/desk.ts";
import { latestExecuted } from "./stand-ins/t3code.ts";
import { until } from "./until.ts";

/** How many sequences are played, and how much happens in each. `SEQUENCES=40 node --test tests/random-holding.test.ts` plays more. */
const SEQUENCES = Number(process.env["SEQUENCES"] ?? 4);
const EVENTS = 45;
const FIRST = Number(process.env["SEED"] ?? 1);
const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const PROVIDERS_OWN = "You've reached your weekly limit";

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
    test(`none is stuck or runs twice, and no turn that had begun is stopped (sequence ${seed})`, Holding.with((broam, desk) => play(randomOf(seed), broam, desk)));
  }
});

async function play(random: Random, broam: Holding, desk: Desk): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...from: readonly Value[]): Value => from[Math.floor(random() * from.length)]!;
  const threads = AGENTS.flatMap((agent) => [1, 2].map((number) => ({ id: `${agent}-${number}`, agent })));
  for (const { id, agent } of threads) desk.open(id, agent);
  const isIdle = (id: string): boolean => desk.runs(id).every(({ status }) => status !== "running");
  const isLimited = (id: string): boolean => isIdle(id) && latestExecuted(desk.runs(id))?.failure?.class === "usage_limit";
  /** Since when the budget is closed, as Broam has said, or `null`. Whatever Broam sends has to have been sent before. */
  let closedAt: number | null = null;
  const take = box.onDispatch;
  box.onDispatch = (sent) => {
    // One can be on its way while it closes.
    if (sent.commandId.startsWith("broam:") && closedAt !== null && Date.now() - closedAt > 100) wrong.push(`${sent.commandId} came ${Date.now() - closedAt} ms after the budget closed`);
    return take(sent);
  };
  const wrong: string[] = [];
  const calm = (): void => {
    [holds.delay, holds.answersAfter, holds.recordsAfter, holds.behind, holds.recordsRefusals, box.delay, box.loses, serving.xolotl.isSilent] = [0, 0, 0, 0, true, 0, null, false];
  };

  const events: Record<string, (id: string, agent: Agent) => unknown> = {
    "the budget closes": async () => {
      await broam.close();
      closedAt = Date.now();
    },
    "the budget opens": async () => {
      closedAt = null;
      await broam.open();
    },
    "a person sends a message": (id) => desk.send(id, { requests: Array.from({ length: one(1, 2, 3) }, () => one(5, 20, 60)), tool: one(0, 40, 200) }),
    "a person sends another": (id) => desk.send(id),
    "a person sends two, of which the second waits": (id) => [desk.send(id), desk.send(id)],
    "a person sends two, of which the second meets the provider's own limit": (id) => [desk.send(id), desk.send(id, { isLimited: true })],
    // The first is refused, and Xolotl says so only when the second has met its provider.
    "the budget closes and opens around the first of two": async (id) => {
      await broam.close();
      closedAt = Date.now();
      if (!isIdle(id)) return;
      holds.recordsAfter = one(600, 1200, 2500);
      const first = desk.send(id);
      desk.send(id, { isLimited: true });
      await desk.over(id, first);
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
    "Xolotl's clock is another": () => (holds.behind = one(-300, 300)),
    "Xolotl reports what it refused late": () => (holds.recordsAfter = one(300, 1500, 6000)),
    "Xolotl records no refusal": () => (holds.recordsRefusals = false),
    "Xolotl does not answer": () => (serving.xolotl.isSilent = true),
    "Xolotl starts again": () => holds.age(16_000),
    "T3 Code starts again": (id) => isIdle(id) && desk.restart(id),
    // A machine starts again: Broam is away for a while, and T3 Code goes on by itself with what waited. When Xolotl does not record what it refuses meanwhile, or its clock says that this was before the run, nothing says so once another run has followed.
    "Broam is away while T3 Code starts again and resumes by itself": async () => {
      [holds.recordsRefusals, holds.behind] = [true, 0];
      await serving.halt();
      holds.age(16_000);
      const waiting = threads.filter((one) => isLimited(one.id));
      for (const one of waiting) desk.restart(one.id);
      await Promise.all(waiting.map((one) => desk.over(one.id, desk.resumeItself(one.id))));
      await serving.restart();
    },
    "T3 Code is slow": () => (box.delay = one(100, 700, 2300)),
    "what Broam sends is lost": () => (box.loses = one("message", "answer")),
    "all is well again": calm,
    "Broam starts again": () => serving.restart(),
    "Broam is away for longer than a hold": async () => {
      await serving.halt();
      holds.age(16_000);
      await sleep(100);
      await serving.restart();
    },
  };
  const often = ["Broam is away while T3 Code starts again and resumes by itself", "a person sends two, of which the second waits", "a person sends two, of which the second meets the provider's own limit", "the budget closes and opens around the first of two", "the budget closes", "the budget opens", "a person sends a message", "a person sends another", "a person presses Continue", "T3 Code resumes by itself", "all is well again"];
  const names = [...Object.keys(events), ...often, ...often];
  const story: string[] = [];
  const began = Date.now();
  for (let count = 0; count < EVENTS; count++) {
    const [name, { id, agent }] = [one(...names), one(...threads)];
    story.push(`${String(Date.now() - began).padStart(6)} ${name}, ${id}`);
    await events[name]!(id, agent);
    await sleep(one(0, 10, 60, 250));
  }

  // In the end nothing is wrong any more, and nothing blocks anybody. What the provider itself refused, and what waits behind that, a person goes on with.
  calm();
  closedAt = null;
  await broam.open();
  const settled = async (): Promise<boolean> => {
    for (const { id } of threads.filter((one) => isIdle(one.id))) {
      const waiting = desk.runs(id).filter(({ status }) => status === "queued");
      if (latestExecuted(desk.runs(id))?.failure?.message === PROVIDERS_OWN) desk.resume(id);
      else if (waiting.length > 0 && waiting.every(({ heldBy }) => heldBy === PROVIDERS_OWN || heldBy === PROVIDER_FAILED)) desk.resumeQueue(id);
    }
    return threads.every(({ id }) => isIdle(id) && desk.runs(id).every(({ status }) => status !== "queued") && !isLimited(id)) && holds.held.length === 0 && (await broam.held()).length === 0;
  };
  const told = (): string => [...story, ...threads.map(({ id }) => `${id}: ${desk.runs(id).map((run) => `${run.id.slice(-8)} ${run.status}${run.failure === undefined ? "" : ` (${run.failure.message.slice(0, 40)})`}${run.isHeld ? ` held by ${run.heldBy?.slice(0, 20)}` : ""}${run.continues === undefined ? "" : ` after ${run.continues.slice(-8)}`}${run.message.startsWith("broam:message") ? ` told to go on after ${run.message.split(":")[2]!.slice(-8)}` : ""}`).join(", ")}`), `commands: ${JSON.stringify([...desk.commands])}`, ...serving.said.slice(-15)].join("\n");
  try {
    await until(settled, 25_000);
    // What was slow before can still arrive.
    await sleep(2500);
    await until(settled, 10_000);
    assert.deepEqual(wrong, []);
    for (const { id } of threads) {
      const runs = desk.runs(id);
      assert.deepEqual(runs.filter(({ hasWorked, status, failure }) => hasWorked && status !== "completed" && failure?.message !== PROVIDER_FAILED), [], `${id}: a turn that had begun was stopped`);
      for (const { id: run } of runs) {
        const after = runs.filter(({ continues, message, status }) => status === "completed" && (continues === run || message === `broam:message:${run}:message`));
        assert.ok(after.length <= 1, `${id}: it went on twice after ${run}`);
      }
    }
    for (let round = 0; ; round++) {
      await serving.halt();
      const kept = serving.turns();
      const waits = kept.waits();
      // What the provider itself refused is left to a person. One that Broam had on hold can meet the provider as the budget opens, and is tried once more.
      const wasHeld = (id: string, run: string): boolean => kept.holdsOf(serving.box.id, id, 0).some((hold) => hold.run?.id === run);
      const wentOn = threads.flatMap(({ id }) => desk.runs(id).filter(({ id: run, failure }) => failure?.message === PROVIDERS_OWN && ["resume", "message"].some((kind) => desk.commands.has(`broam:${kind}:${run}`)) && !wasHeld(id, run)).map(({ id: run }) => run));
      kept.close();
      assert.deepEqual(wentOn, [], "Broam went on after what the provider refused");
      if (waits.length === 0) break;
      assert.ok(round < 3, `it is still remembered that these wait: ${waits.map(({ thread, state, run }) => `${thread} ${state} after ${run}`).join(", ")}`);
      await serving.restart();
      await sleep(1000);
    }
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${told()}`);
  }
}
