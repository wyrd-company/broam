import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { Holding } from "./holding.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const REASON = { "claude-code": "Storefront has no share of Claude's week", codex: "Storefront has no share of Codex's week", antigravity: "Storefront has no share of the week for Antigravity's Gemini models" } as const;

suite("a thread whose budget is used", { concurrency: 6 }, () => {
  for (const agent of AGENTS) {
    test(`is held from its first message in ${agent}, and goes on by itself, with the queue behind it`, Holding.withCommand(async (broam, desk) => {
      await broam.close();
      desk.open("new", agent);
      const first = desk.send("new");
      const behind = desk.send("new");
      const { failure } = await desk.over("new", first);
      // T3 Code shows the limit, until when, and why, which Claude Code says in the conversation. Codex hides why.
      assert.equal(failure!.class, "usage_limit");
      assert.equal((desk.said.get(first) ?? failure!.message).includes(REASON[agent]), agent !== "codex");
      await broam.isHeld("new");
      const [held] = await broam.held();
      assert.deepEqual([held!.title, held!.budget, held!.state, held!.reasons.map(({ text }) => text)], ["new", "storefront", "waiting", [REASON[agent]]]);
      const resets = Date.parse(held!.reopens!.at);
      assert.ok(failure!.resetsAt! >= resets - 2000 && failure!.resetsAt! <= resets + 60_000, `${failure!.resetsAt! - resets}`);
      assert.deepEqual([desk.antigravity, broam.asked("new", agent)], [[], agent === "antigravity" ? [] : ["refused"]]);
      assert.equal(desk.run("new", behind).status, "queued");
      assert.deepEqual((await broam.serving.person("threads", { threads: [{ workspace: broam.serving.box.id, thread: "new" }] })).threads.map(({ held: isHeld }) => isHeld), [true]);

      await broam.open();
      await desk.over("new", behind);
      assert.deepEqual(desk.story("new"), ["refused", "completed", "completed"]);
      const [sent, ...others] = desk.dispatched;
      assert.deepEqual([sent!.manualContinuationOfRunId, others.length], [agent === "antigravity" ? undefined : first, 0], "Antigravity cannot go on without a message");
      // Codex runs no hook when a run is continued.
      const begins = desk.hooks.filter((one) => one === "begin new").length;
      assert.equal(begins, agent === "codex" ? 2 : 3);
      assert.deepEqual([await broam.heldNames(), broam.serving.said], [[], []]);
    }));

    test(`is held at a later turn in ${agent}, and a turn in progress is never stopped`, Holding.with(async (broam, desk) => {
      desk.open("old", agent);
      await desk.over("old", desk.send("old"));
      const long = desk.send("old", { requests: [20, 20, 20], tool: 400 });
      await until(() => desk.run("old", long).hasWorked === true);
      await broam.close();
      // A message into the turn runs the hook again, and changes nothing.
      await desk.steer("old");
      const next = desk.send("old");
      assert.equal((await desk.over("old", long)).status, "completed");
      assert.equal((await desk.over("old", next)).failure?.class, "usage_limit");
      await broam.isHeld("old");
      if (agent === "antigravity") assert.equal(desk.antigravity.length, 4);
      else assert.deepEqual(broam.asked("old", agent), ["answered", "answered", "answered", "answered", "refused"]);
      await broam.open();
      await until(() => desk.story("old").at(-1) === "completed" && desk.runs("old").length === 4);
      assert.deepEqual(broam.serving.said, []);
    }));

    test(`stays held in ${agent} when a person sends more, and goes on once, after what came last`, Holding.with(async (broam, desk) => {
      await broam.close();
      desk.open("more", agent);
      const first = desk.send("more");
      await desk.over("more", first);
      await broam.isHeld("more");
      const since = (await broam.held())[0]!.since;
      await sleep(1100);
      const second = desk.send("more");
      assert.equal((await desk.over("more", second)).failure?.class, "usage_limit");
      await broam.isHeld("more");
      assert.deepEqual((await broam.held()).map((one) => one.since), [since], "it keeps its place among the held threads");
      await broam.open();
      await until(() => desk.runs("more").length === 3 && desk.story("more").at(-1) === "completed");
      assert.deepEqual(desk.dispatched.map(({ commandId }) => commandId), [`broam:${agent === "antigravity" ? "message" : "resume"}:${second}`]);
    }));
  }

  test("goes on one after another, in the order in which they were held", Holding.with(async (broam, desk) => {
    await broam.close();
    for (const [id, agent] of [["second", "antigravity"], ["first", "claude-code"], ["third", "codex"]] as const) desk.open(id, agent);
    for (const id of ["first", "second", "third"]) {
      await desk.over(id, desk.send(id));
      await broam.isHeld(id);
      await sleep(1000);
    }
    assert.deepEqual(await broam.heldNames(), ["first", "second", "third"]);
    await broam.open();
    await until(async () => (await broam.heldNames()).length === 0);
    assert.deepEqual(desk.dispatched.map(({ threadId }) => threadId), ["first", "second", "third"]);
  }));

  test("is held in Codex while it is idle, so that a turn without a hook does not pass", Holding.with(async (broam, desk) => {
    desk.open("idle", "codex");
    await desk.over("idle", desk.send("idle"));
    await broam.close();
    await until(() => broam.isOnHold("idle", "codex"));
    // Nothing was refused yet, so nothing waits to go on.
    assert.deepEqual(await broam.heldNames(), []);
    const refused = desk.send("idle");
    await desk.over("idle", refused);
    await broam.isHeld("idle");
    const pressed = desk.resume("idle");
    assert.equal((await desk.over("idle", pressed)).failure?.class, "usage_limit");
    assert.deepEqual(desk.hooks.filter((one) => one === "begin idle").length, 2);
    await broam.isHeld("idle");
    await broam.open();
    await until(() => desk.runs("idle").length === 4 && desk.story("idle").at(-1) === "completed");
    assert.deepEqual(desk.dispatched.map(({ manualContinuationOfRunId }) => manualContinuationOfRunId), [pressed]);
    assert.equal(broam.isOnHold("idle", "codex"), false);
  }));

  test("is held again in Codex when its turn ends after the budget was used", Holding.with(async (broam, desk) => {
    desk.open("busy", "codex");
    const run = desk.send("busy", { requests: [20, 20], tool: 500 });
    await until(() => desk.run("busy", run).hasWorked === true);
    await broam.close();
    assert.equal((await desk.over("busy", run)).status, "completed");
    await until(() => broam.isOnHold("busy", "codex"));
    await broam.open();
    await until(() => !broam.isOnHold("busy", "codex"));
    assert.deepEqual(desk.dispatched, [], "a thread that was not refused has nothing to go on with");
  }));

  test("of Claude Code is held while T3 Code asks for its next message, and is on hold only once its hook asked", Holding.with(async (broam, desk) => {
    desk.open("suggests", "claude-code");
    const first = desk.send("suggests", { requests: [600], suggests: 3000 });
    const queued = desk.send("suggests");
    await broam.close();
    assert.equal((await desk.over("suggests", first)).status, "completed");
    assert.equal((await desk.over("suggests", queued)).failure?.class, "usage_limit");
    // The request for a suggestion went to the provider, and the turn did not.
    assert.deepEqual(broam.asked("suggests", "claude-code"), ["answered", "answered", "refused"]);

    desk.open("quiet", "claude-code");
    await broam.open();
    await desk.over("quiet", desk.send("quiet"));
    await broam.close();
    await sleep(500);
    assert.equal(broam.isOnHold("quiet", "claude-code"), false);
  }));

  test("of Claude Code that background work wakes is let through when nothing blocked it, also when its run is there late", Holding.with(async (broam, desk) => {
    desk.open("wakes", "claude-code");
    await desk.over("wakes", desk.send("wakes"));
    const wake = desk.wake("wakes", { requests: [20, 20, 20], tool: 700 }, 1500);
    await until(() => broam.asked("wakes", "claude-code").length === 2);
    await broam.close();
    // Another hook of the same turn, before and after T3 Code shows its run, gets the same answer.
    await desk.steer("wakes");
    const run = await wake;
    await desk.steer("wakes");
    assert.equal((await desk.over("wakes", run)).status, "completed");
    assert.deepEqual(broam.asked("wakes", "claude-code"), ["answered", "answered", "answered", "answered"]);
    // The next one is refused before its run is there, and goes on when the budget opens.
    const refused = await desk.wake("wakes");
    assert.equal((await desk.over("wakes", refused)).failure?.class, "usage_limit");
    await broam.isHeld("wakes");
    await broam.open();
    await until(() => desk.dispatched.length === 1 && desk.story("wakes").at(-1) === "completed");
    assert.equal(desk.dispatched[0]!.manualContinuationOfRunId, refused);
  }));

  test("of Antigravity that background work wakes is paused by a note, and goes on with a message", Holding.with(async (broam, desk) => {
    desk.open("wakes", "antigravity");
    await desk.over("wakes", desk.send("wakes"));
    // A subagent of that turn goes on, and its hook is never refused.
    await broam.close();
    const subagent = { "coding-agent": "antigravity", conversation: "subagent-1", "root-conversation": desk.conversation("wakes"), thread: "wakes", model: "gemini-3.8-flash", "waits-for": 2000 };
    assert.deepEqual(await broam.serving.automation("POST", "/v1/turns", subagent), { action: "begin" });

    const wake = await desk.wake("wakes");
    assert.equal((await desk.over("wakes", wake)).status, "completed");
    assert.match(desk.notes.get(wake)!, /^This thread has to wait until \d{4}-\d\d-\d\d \d\d:\d\d UTC: Storefront has no share of the week for Antigravity's Gemini models\. Start nothing and use no tools now\./u);
    assert.equal(desk.hooks.filter((one) => one === "begin wakes").length, 2, "ending a wake would begin it again");
    await broam.isHeld("wakes");
    await broam.open();
    await until(() => desk.runs("wakes").length === 3 && desk.story("wakes").at(-1) === "completed");
    assert.deepEqual([desk.dispatched.length, desk.dispatched[0]!.manualContinuationOfRunId], [1, undefined]);

    // A person's message can come first.
    await broam.close();
    await desk.over("wakes", await desk.wake("wakes"));
    await broam.isHeld("wakes");
    const message = desk.send("wakes");
    await desk.over("wakes", message);
    await broam.isHeld("wakes");
    await broam.open();
    await until(() => desk.dispatched.length === 2 && desk.story("wakes").at(-1) === "completed");
    assert.equal(desk.dispatched[1]!.commandId, `broam:message:${message}`);
  }));
});
