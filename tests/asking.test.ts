import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";

import { Holding } from "./holding.ts";
import type { Agent } from "./stand-ins/desk.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;

// A hook that is gone shows only a minute after its last question. The tests of this file run one after another, so each can move the clock on for all of it.
const now = Date.now;
let passed = 0;
Date.now = () => now() + passed;
const aMinuteLater = (): void => void (passed += 61_000);

test("a provider instance shows whether its hook asks", Holding.with(async (broam, desk) => {
  const { serving } = broam;
  const states = async (): Promise<string[]> => (await serving.overview()).workspaces[0]!["coding-agents"].map((one) => [one.state, ...(one.since === null ? [] : [one["turns-without-asking"]])].join(" "));
  const are = async (...expected: string[]): Promise<void> => {
    await until(async () => (await states()).join() === expected.join()).catch(async () => assert.deepEqual(await states(), expected));
  };
  const turn = async (agent: Agent, text?: string): Promise<void> => void (await desk.over(agent, desk.send(agent, {}, text)));
  await are("waiting", "waiting", "waiting");
  assert.deepEqual((await serving.overview()).workspaces[0]!["coding-agents"].map(({ "provider-instance": instance, name, provider }) => [instance, name, provider]), [["claudeAgent", "Claude", "claude"], ["codex", "Codex", "codex"], ["antigravity", "Antigravity", "antigravity"]]);

  // One points at another address from the start.
  aMinuteLater();
  desk.asksElsewhere.set("codex", "http://127.0.0.1:9");
  for (const agent of AGENTS) desk.open(agent, agent);
  await Promise.all(AGENTS.map((agent) => turn(agent)));
  await are("holding", "not-asking 1", "holding");
  desk.asksElsewhere.delete("codex");
  await turn("codex");
  await are("holding", "holding", "holding");

  // A hook that has only just gone still counts.
  desk.asksElsewhere.set("claude-code", null);
  await turn("claude-code");
  await sleep(100);
  assert.deepEqual(await states(), ["holding", "holding", "holding"]);
  desk.asksElsewhere.delete("claude-code");

  // A message that waits behind a running turn changes nothing before its own turn begins.
  const running = desk.send("claude-code", { requests: [20, 20], tool: 400 });
  await until(() => desk.run("claude-code", running).hasWorked === true);
  desk.asksElsewhere.set("claude-code", null);
  const queued = desk.send("claude-code");
  assert.equal(desk.run("claude-code", queued).status, "queued");
  aMinuteLater();
  assert.deepEqual(await states(), ["holding", "holding", "holding"]);
  const { startedAt } = await desk.over("claude-code", queued);
  await are("not-asking 1", "holding", "holding");
  // What runs no hook, or begins without a message, is not counted with the next one.
  await turn("claude-code", "/context");
  await desk.over("claude-code", await desk.wake("claude-code", { tool: 500 }));
  await turn("claude-code");
  await are("not-asking 2", "holding", "holding");
  const [claude] = (await serving.overview()).workspaces[0]!["coding-agents"];
  assert.ok(Math.abs(Date.parse(claude!.since!) - startedAt!) <= 2000);

  // T3 Code can prepare a folder for longer than a minute, also with a message behind it, and nothing asks until it is ready.
  desk.asksElsewhere.set("antigravity", null);
  let isReady = (): void => undefined;
  const prepares = new Promise<void>((resolve) => (isReady = resolve));
  aMinuteLater();
  desk.open("prepared", "antigravity");
  const runs = [desk.send("antigravity", { prepares }), desk.send("antigravity"), desk.send("prepared", { prepares })] as const;
  await sleep(100);
  aMinuteLater();
  await sleep(5200);
  await are("not-asking 2", "holding", "holding");
  isReady();
  await Promise.all([desk.over("antigravity", runs[1]), desk.over("prepared", runs[2])]);
  await are("not-asking 2", "holding", "not-asking 2");
  desk.asksElsewhere.delete("antigravity");
  await turn("antigravity");
  await are("not-asking 2", "holding", "holding");

  // What began while Broam was away changes nothing either.
  desk.asksElsewhere.set("codex", null);
  aMinuteLater();
  await serving.halt();
  await turn("codex");
  await serving.restart();
  await are("not-asking 2", "holding", "holding");
  await turn("codex");
  await are("not-asking 2", "not-asking 1", "holding");
  desk.asksElsewhere.clear();
  await turn("claude-code");
  await are("holding", "not-asking 1", "holding");

  // After another setup it is not known yet.
  await serving.automation("POST", "/v1/turns", { "coding-agent": "codex", conversation: "broam-hook-setup", "waits-for": 2000, trial: true });
  await are("waiting", "waiting", "waiting");
  desk.asksElsewhere.set("codex", null);
  await turn("codex");
  await sleep(100);
  assert.deepEqual(await states(), ["waiting", "waiting", "waiting"]);
  desk.asksElsewhere.clear();

  // A turn that is refused has asked, and going on with it says nothing.
  await broam.close();
  desk.open("held", "codex");
  await desk.over("held", desk.send("held"));
  await are("waiting", "holding", "waiting");
  await desk.over("held", desk.resumeItself("held"));
  await are("waiting", "holding", "waiting");
  desk.asksElsewhere.set("codex", null);
  aMinuteLater();
  await broam.open();
  await until(() => desk.story("held").join() === "refused,refused,completed");
  await are("waiting", "holding", "waiting");
}));

test("an agent that does not ask stays a notification after a start, also while its environment has not answered yet", Holding.with(async (broam, desk) => {
  const { serving } = broam;
  const list = async (): Promise<unknown> => (await serving.person("notifications", {})).notifications.map(({ id, text, since }) => [id, text, since]);
  desk.open("one", "codex");
  aMinuteLater();
  desk.asksElsewhere.set("codex", "http://127.0.0.1:9");
  const turns = async (count: number): Promise<void> => {
    await desk.over("one", desk.send("one"));
    await until(async () => (await serving.person("environments", {})).environments[0]!["coding-agents"].some((one) => one["turns-without-asking"] === count));
  };
  await turns(1);
  assert.deepEqual(await list(), [], "a single turn is none");
  await turns(2);
  await until(async () => ((await list()) as unknown[]).length === 1);
  const before = await list();
  await serving.halt();
  await serving.box.stop();
  await serving.restart();
  assert.deepEqual(await list(), before);
  const [{ "coding-agents": agents }] = (await serving.person("environments", {})).environments as unknown as [{ readonly "coding-agents": readonly { readonly name: string; readonly state: string }[] }];
  assert.ok(agents.some(({ name, state }) => name === "Codex" && state === "not-asking"), JSON.stringify(agents));
}));

for (const [clock, ahead] of [["ahead", 3_600_000], ["behind", -3_600_000], ["right", 0]] as const) {
  test(`a provider instance shows as not asking when that is so and not before, with a list that is late and a server whose clock is ${clock}`, Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const state = async (): Promise<string> => (await serving.overview()).workspaces[0]!["coding-agents"].map((one) => `${one.state} ${one["turns-without-asking"]}`)[0]!;
    const turn = async (thread: string, asks: boolean): Promise<void> => {
      if (asks) desk.asksElsewhere.delete("claude-code");
      else desk.asksElsewhere.set("claude-code", null);
      await desk.over(thread, desk.send(thread, { requests: [100], tool: 100 }));
    };
    desk.open("one", "claude-code");
    desk.open("other", "claude-code");
    serving.box.ahead = ahead;
    await turn("one", true);
    await until(async () => (await state()) === "holding 0");
    let isLate = 0;
    serving.box.listTakes = () => (isLate = isLate === 0 ? 700 : 0);
    const seen = new Set<string>();
    const watched = setInterval(() => void state().then((now) => seen.add(now), () => undefined), 20);
    try {
      // Broam hears of the turn that did not ask only after the question of another thread that came later.
      aMinuteLater();
      await turn("one", false);
      await turn("other", true);
      await sleep(1500);
      assert.deepEqual([...seen], ["holding 0"], "a hook has asked since");
      aMinuteLater();
      await turn("one", false);
      await until(async () => (await state()) === "not-asking 1");
      await turn("other", false);
      await until(async () => (await state()) === "not-asking 2");
      await turn("one", true);
      await until(async () => (await state()) === "holding 0");
      assert.deepEqual([...seen].filter((one) => !["holding 0", "not-asking 1", "not-asking 2"].includes(one)), []);
    } finally {
      clearInterval(watched);
    }
  }));
}
