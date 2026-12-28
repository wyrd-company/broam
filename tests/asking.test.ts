import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";

import { Holding } from "./holding.ts";
import type { Agent } from "./stand-ins/desk.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;

test("a provider instance shows whether its latest turn asked", Holding.with(async (broam, desk) => {
  const { serving } = broam;
  const states = async (): Promise<string[]> => (await serving.person("overview", {})).workspaces[0]!["coding-agents"].map((one) => [one.state, ...(one.since === null ? [] : [one["turns-without-asking"]])].join(" "));
  const are = async (...expected: string[]): Promise<void> => {
    await until(async () => (await states()).join() === expected.join()).catch(async () => assert.deepEqual(await states(), expected));
  };
  const turn = async (agent: Agent, text?: string): Promise<void> => void (await desk.over(agent, desk.send(agent, {}, text)));
  await are("waiting", "waiting", "waiting");
  assert.deepEqual((await serving.person("overview", {})).workspaces[0]!["coding-agents"].map(({ "provider-instance": instance, name, provider }) => [instance, name, provider]), [["claudeAgent", "Claude", "claude"], ["codex", "Codex", "codex"], ["antigravity", "Antigravity", "antigravity"]]);

  // One points at another address from the start.
  desk.asksElsewhere.set("codex", "http://127.0.0.1:9");
  for (const agent of AGENTS) desk.open(agent, agent);
  await Promise.all(AGENTS.map((agent) => turn(agent)));
  await are("holding", "not-asking 1", "holding");
  desk.asksElsewhere.delete("codex");
  await turn("codex");
  await are("holding", "holding", "holding");

  // A message that waits behind a running turn changes nothing, whatever becomes of it later.
  const running = desk.send("claude-code", { requests: [20, 20], tool: 400 });
  await until(() => desk.run("claude-code", running).hasWorked === true);
  desk.asksElsewhere.set("claude-code", null);
  const queued = desk.send("claude-code");
  assert.equal(desk.run("claude-code", queued).status, "queued");
  assert.deepEqual(await states(), ["holding", "holding", "holding"]);
  const { startedAt } = await desk.over("claude-code", queued);
  await are("not-asking 1", "holding", "holding");
  // What runs no hook, or begins without a message, is not counted with the next one.
  await turn("claude-code", "/context");
  await desk.over("claude-code", await desk.wake("claude-code", { tool: 500 }));
  await turn("claude-code");
  await are("not-asking 2", "holding", "holding");
  const [claude] = (await serving.person("overview", {})).workspaces[0]!["coding-agents"];
  assert.ok(Math.abs(Date.parse(claude!.since!) - startedAt!) <= 2000);

  // What began while Broam was away changes nothing either.
  desk.asksElsewhere.set("codex", null);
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

  // A turn that is refused has asked, and going on with it says nothing.
  await broam.close();
  desk.open("held", "codex");
  await desk.over("held", desk.send("held"));
  await are("waiting", "holding", "waiting");
  await desk.over("held", desk.resumeItself("held"));
  await are("waiting", "holding", "waiting");
  desk.asksElsewhere.set("codex", null);
  await broam.open();
  await until(() => desk.story("held").join() === "refused,refused,completed");
  await are("waiting", "holding", "waiting");
}));

for (const [clock, ahead] of [["ahead", 3_600_000], ["behind", -3_600_000], ["right", 0]] as const) {
  test(`a provider instance shows as not asking when that is so and not before, with a list that is late and a server whose clock is ${clock}`, Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const state = async (): Promise<string> => (await serving.person("overview", {})).workspaces[0]!["coding-agents"].map((one) => `${one.state} ${one["turns-without-asking"]}`)[0]!;
    /** One turn right after another, of which the first or the second asks. */
    const two = async (...asks: readonly boolean[]): Promise<void> => {
      for (const isThere of asks) {
        if (isThere) desk.asksElsewhere.delete("claude-code");
        else desk.asksElsewhere.set("claude-code", null);
        await desk.over("late", desk.send("late", { requests: [100], tool: 100 }));
      }
    };
    desk.open("late", "claude-code");
    serving.box.ahead = ahead;
    await two(true);
    await until(async () => (await state()) === "holding 0");
    let isLate = 0;
    serving.box.listTakes = () => (isLate = isLate === 0 ? 700 : 0);
    const seen = new Set<string>();
    const watched = setInterval(() => void state().then((now) => seen.add(now), () => undefined), 20);
    try {
      await two(false, true);
      await sleep(1500);
      assert.deepEqual([...seen], ["holding 0"], "the latest of the two has asked");
      await two(true, false);
      await until(async () => (await state()) === "not-asking 1");
      assert.deepEqual([...seen].filter((one) => !["holding 0", "not-asking 1"].includes(one)), []);
      await two(false);
      await until(async () => (await state()) === "not-asking 2");
      await two(true);
      await until(async () => (await state()) === "holding 0");
    } finally {
      clearInterval(watched);
    }
  }));
}
