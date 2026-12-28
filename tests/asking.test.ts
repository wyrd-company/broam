import assert from "node:assert/strict";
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
