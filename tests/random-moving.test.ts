import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { suite, test } from "node:test";

import { Holding } from "./holding.ts";
import type { Agent, Desk } from "./stand-ins/desk.ts";
import { latestExecuted } from "./stand-ins/t3code.ts";
import { until } from "./until.ts";

/** How many sequences are played. `SEQUENCES=20 node --test tests/random-moving.test.ts` plays more. */
const SEQUENCES = Number(process.env["SEQUENCES"] ?? 4);
const EVENTS = 40;
const FIRST = Number(process.env["SEED"] ?? 1);
const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const POOL_OF: Record<Agent, string> = { "claude-code": "claude/7d", codex: "codex/7d", antigravity: "antigravity/gemini-weekly" };
const MODEL_OF: Record<Agent, { readonly instance: string; readonly model: string }> = {
  "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6" },
  codex: { instance: "codex", model: "gpt-6.2-sol" },
  antigravity: { instance: "antigravity", model: "gemini-3.8-flash" },
};
const AGENT_BY_INSTANCE: Readonly<Record<string, Agent>> = { claudeAgent: "claude-code", codex: "codex", antigravity: "antigravity" };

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

suite("random sequences of moving held threads across providers", { concurrency: 4 }, () => {
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) {
    const skew = Math.round((randomOf(seed + 20_000)() * 2 - 1) * 30_000);
    test(
      `every thread goes on once, none is stuck, and nothing runs where its budget is closed (sequence ${seed}, skew ${skew} ms)`,
      Holding.with((broam, desk) => play(randomOf(seed), broam, desk), (serving) => serving.xolotl.holds.restart(skew)),
    );
  }
});

async function play(random: Random, broam: Holding, desk: Desk): Promise<void> {
  const { serving } = broam;
  const { box } = serving;
  const { holds } = serving.xolotl;
  const one = <Value>(...from: readonly Value[]): Value => from[Math.floor(random() * from.length)]!;

  // Mix of person threads and automated multi-provider threads across all three coding agents.
  const personThreads = AGENTS.map((agent) => ({ id: `p-${agent}`, agent, isAuto: false }));
  const autoThreads = AGENTS.map((agent) => ({ id: `a-${agent}`, agent, isAuto: true }));
  const threads = [...personThreads, ...autoThreads];
  for (const { id, agent, isAuto } of threads) {
    desk.open(id, agent);
    if (isAuto) {
      serving.broam.recordStart(box.id, id, AGENTS.map((which) => MODEL_OF[which]), [`start-${id}`]);
    }
  }

  /** Independent test-side oracle tracking provider closed windows, workspace hold/removal state, retired presses, and expected auto-move visibility. */
  const closedAt: Record<Agent, number | null> = { "claude-code": null, codex: null, antigravity: null };
  let isMeasuredOnly = false;
  let removedChangeId: string | null = null;
  const retiredCommands = new Set<string>();
  const archivedNow = new Set<string>();
  /** Number of runs each thread already had at the latest rejoin, so pre-rejoin auto-moves are excluded from the post-rejoin oracle. */
  const runsAtRejoin = new Map<string, number>();
  const wrong: string[] = [];
  const take = box.onDispatch;
  box.onDispatch = (sent) => {
    if (retiredCommands.has(sent.commandId)) {
      wrong.push(`retired move ${sent.commandId} dispatched after archive or workspace removal was observed`);
    }
    if (sent.commandId.startsWith("broam:") && !isMeasuredOnly && removedChangeId === null) {
      const targetInstance = sent.modelSelection?.instanceId ?? desk.model(sent.threadId).instance;
      const targetAgent = AGENT_BY_INSTANCE[targetInstance];
      if (targetAgent !== undefined && closedAt[targetAgent] !== null && Date.now() - closedAt[targetAgent]! > 150) {
        wrong.push(`${sent.commandId} targeted ${targetAgent} ${Date.now() - closedAt[targetAgent]!} ms after ${targetAgent} closed`);
      }
    }
    return take(sent);
  };

  const setPool = async (agent: Agent, open: boolean): Promise<void> => {
    if (open) closedAt[agent] = null;
    await broam.shareOn(POOL_OF[agent], open ? 25 : 0);
    if (!open) closedAt[agent] = Date.now();
  };

  const isIdle = (id: string): boolean => desk.runs(id).every(({ status }) => status !== "running");
  const isLimited = (id: string): boolean => isIdle(id) && latestExecuted(desk.runs(id))?.failure?.class === "usage_limit";
  const lastPress = new Map<string, { readonly id: string; readonly target: Agent; readonly run: string }>();
  const retirePendingPresses = (): void => {
    for (const [id, prev] of lastPress) {
      if (latestExecuted(desk.runs(id))?.id === prev.run) {
        retiredCommands.add(`broam:move:${prev.id}:${prev.run}`);
        retiredCommands.add(`broam:move:${prev.id}:${prev.run}:msg`);
      }
    }
  };

  const slow = { list: 0, question: 0, answer: 0 };
  const chance = randomOf(random() * 1e9);
  const takes = (most: number): number => Math.floor(chance() * most);
  const baseDelay = takes(100);
  const baseReply = takes(250);
  const baseHook = takes(250);
  let settledMode = false;
  box.listTakes = () => takes(slow.list);
  box.readTakes = () => [takes(slow.question), takes(slow.answer)];
  holds.takes = () => (settledMode ? [0, 0] : [takes(holds.delay || baseDelay), takes(holds.answersAfter || baseReply)]);
  desk.hookTransit = () => (settledMode ? 0 : takes(baseHook));

  const calm = (): void => {
    settledMode = true;
    [holds.delay, holds.answersAfter, box.loses, serving.xolotl.isSilent] = [0, 0, null, false];
    [slow.list, slow.question, slow.answer] = [0, 0, 0];
    box.onBeforeDispatch = () => undefined;
  };

  const events: Record<string, (entry: (typeof threads)[number]) => unknown> = {
    "close one provider": () => setPool(one(...AGENTS), false),
    "open one provider": () => setPool(one(...AGENTS), true),
    "send a message": ({ id, isAuto }) => removedChangeId === null && !archivedNow.has(id) && desk.send(id, isAuto && one(true, false) ? { messageId: `start-${id}`, requests: [one(5, 25)] } : { requests: [one(5, 25)] }),
    "send two with a queue": ({ id, isAuto }) => removedChangeId === null && !archivedNow.has(id) && [desk.send(id, isAuto ? { messageId: `start-${id}` } : {}), desk.send(id)],
    "press thread.move": async ({ id }) => {
      if (removedChangeId !== null || archivedNow.has(id)) return;
      const target = one(...AGENTS);
      const pressId = randomUUID();
      const heldRun = latestExecuted(desk.runs(id))?.id ?? "none";
      const answer = await serving.asked("thread.move", { "change-id": pressId, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[target].instance, model: MODEL_OF[target].model, "held-run": heldRun });
      if (isMeasuredOnly && answer.result !== undefined) wrong.push(`thread.move accepted on measured-only workspace for ${id}`);
      if (answer.result !== undefined) lastPress.set(id, { id: pressId, target, run: heldRun });
    },
    "press thread.move twice (same pressId)": async ({ id }) => {
      const prev = lastPress.get(id);
      if (prev === undefined) return;
      const answer = await serving.asked("thread.move", { "change-id": prev.id, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[prev.target].instance, model: MODEL_OF[prev.target].model, "held-run": prev.run });
      assert.ok(answer.result !== undefined, "retrying an accepted pressId must return its saved result");
    },
    "two concurrent presses (different pressIds)": async ({ id }) => {
      if (removedChangeId !== null || archivedNow.has(id)) return;
      const [p1, p2] = [randomUUID(), randomUUID()];
      const [t1, t2] = [one(...AGENTS), one(...AGENTS)];
      const heldRun = latestExecuted(desk.runs(id))?.id ?? "none";
      const [a1, a2] = await Promise.all([
        serving.asked("thread.move", { "change-id": p1, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[t1].instance, model: MODEL_OF[t1].model, "held-run": heldRun }),
        serving.asked("thread.move", { "change-id": p2, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[t2].instance, model: MODEL_OF[t2].model, "held-run": heldRun }),
      ]);
      if (a1.result !== undefined && a2.result !== undefined) {
        wrong.push(`two concurrent presses both accepted for ${id}: ${p1} and ${p2}`);
      }
      if (a1.result !== undefined) lastPress.set(id, { id: p1, target: t1, run: heldRun });
      else if (a2.result !== undefined) lastPress.set(id, { id: p2, target: t2, run: heldRun });
    },
    "archive and unarchive": async ({ id }) => {
      if (removedChangeId !== null || !isIdle(id) || archivedNow.has(id)) return;
      archivedNow.add(id);
      desk.archive(id);
      await until(async () => !(await broam.heldNames()).includes(id));
      const prev = lastPress.get(id);
      if (prev !== undefined && latestExecuted(desk.runs(id))?.id === prev.run) {
        retiredCommands.add(`broam:move:${prev.id}:${prev.run}`);
        retiredCommands.add(`broam:move:${prev.id}:${prev.run}:msg`);
      }
      archivedNow.delete(id);
      desk.unarchive(id);
    },
    "switch workspace.hold": async ({ id }) => {
      if (removedChangeId !== null) return;
      const nextHeld = isMeasuredOnly;
      const { division: { revision } } = await serving.person("overview", {});
      const answer = await serving.asked("workspace.hold", { "change-id": randomUUID(), revision, workspace: box.id, held: nextHeld });
      if (answer.result === undefined) return;
      isMeasuredOnly = !nextHeld;
      if (isMeasuredOnly) {
        const check = await serving.person("turn.check", { thread: { workspace: box.id, thread: id }, project: "shop", "provider-instance": MODEL_OF["claude-code"].instance, model: MODEL_OF["claude-code"].model });
        if (check.blocked !== null) wrong.push(`turn.check blocked ${id} while workspace was measured-only`);
      } else {
        for (const agent of AGENTS) if (closedAt[agent] !== null) closedAt[agent] = Date.now();
      }
    },
    "remove workspace": async () => {
      if (removedChangeId !== null) return;
      const remId = randomUUID();
      const { division: { revision } } = await serving.person("overview", {});
      const answer = await serving.asked("workspace.remove", { "change-id": remId, revision, workspace: box.id });
      if (answer.result === undefined) return;
      removedChangeId = remId;
      retirePendingPresses();
    },
    "undo workspace removal": async () => {
      if (removedChangeId === null) return;
      const answer = await serving.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
      if (answer.result === undefined) return;
      removedChangeId = null;
      for (const agent of AGENTS) if (closedAt[agent] !== null) closedAt[agent] = Date.now();
      await until(() => box.isFollowed);
    },
    "rejoin workspace": async () => {
      if (removedChangeId === null) return;
      calm();
      await broam.rejoin();
      await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: box.id }] });
      removedChangeId = null;
      isMeasuredOnly = false;
      for (const agent of AGENTS) if (closedAt[agent] !== null) closedAt[agent] = Date.now();
      for (const { id, isAuto } of threads) {
        runsAtRejoin.set(id, desk.runs(id).length);
        if (isAuto) {
          const view = await serving.person("thread", { thread: { workspace: box.id, thread: id } }).catch(() => null);
          if (view?.moved != null) wrong.push(`auto-moved thread ${id} still showed moved immediately after rejoin`);
          serving.broam.recordStart(box.id, id, AGENTS.map((which) => MODEL_OF[which]), [`start-${id}`]);
        }
      }
    },
    "restart between accepting and sending": async ({ id }) => {
      if (removedChangeId !== null || archivedNow.has(id) || !isLimited(id)) return;
      const target = one(...AGENTS);
      await box.stop();
      const pressId = randomUUID();
      const heldRun = latestExecuted(desk.runs(id))?.id ?? "none";
      const answer = await serving.asked("thread.move", { "change-id": pressId, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[target].instance, model: MODEL_OF[target].model, "held-run": heldRun });
      await serving.halt();
      await box.start();
      await serving.restart();
      await until(() => box.isFollowed);
      if (answer.result !== undefined) lastPress.set(id, { id: pressId, target, run: heldRun });
    },
    "target closes between look and run": async ({ id }) => {
      if (removedChangeId !== null || isMeasuredOnly || archivedNow.has(id) || !isLimited(id)) return;
      const target = one(...AGENTS);
      const gate = Promise.withResolvers<void>();
      let paused = false;
      box.onBeforeDispatch = (sent) => {
        if (sent.threadId !== id || paused) return undefined;
        paused = true;
        box.onBeforeDispatch = () => undefined;
        return gate.promise;
      };
      const pressId = randomUUID();
      const heldRun = latestExecuted(desk.runs(id))?.id ?? "none";
      const answer = await serving.asked("thread.move", { "change-id": pressId, thread: { workspace: box.id, thread: id }, "provider-instance": MODEL_OF[target].instance, model: MODEL_OF[target].model, "held-run": heldRun });
      if (answer.result !== undefined) {
        await sleep(60);
        await setPool(target, false);
      }
      box.onBeforeDispatch = () => undefined;
      gate.resolve();
    },
    "person presses Continue": ({ id }) => removedChangeId === null && !archivedNow.has(id) && isLimited(id) && desk.resume(id),
    "T3 Code loses answer": () => (box.loses = one("message", "answer")),
    "connection to T3 Code drops": () => removedChangeId === null && box.disconnect(),
    "T3 Code is slow": () => (slow.question = one(50, 300, 900)),
    "Xolotl is slow": () => (holds.delay = one(50, 300, 900)),
    "Broam restarts": async () => {
      await serving.halt();
      await serving.restart();
    },
    "all is well": calm,
  };
  const weighted = [
    ...Object.keys(events),
    "close one provider", "open one provider", "send a message", "send two with a queue", "press thread.move",
    "two concurrent presses (different pressIds)", "press thread.move twice (same pressId)",
    "switch workspace.hold", "remove workspace", "undo workspace removal", "rejoin workspace", "all is well",
  ];

  const story: string[] = [];
  for (let i = 0; i < EVENTS; i++) {
    const name = one(...weighted);
    const entry = one(...threads);
    story.push(`${i}: ${name} (${entry.id})`);
    await events[name]!(entry);
    await sleep(one(0, 15, 60, 150));
  }

  // Calm everything, restore workspace if removed, and open all three providers; verify every thread settles, none is stuck, and none ran twice.
  calm();
  if (removedChangeId !== null) {
    const undone = await serving.asked("change.undo", { "change-id": randomUUID(), undo: removedChangeId });
    if (undone.result === undefined) {
      await broam.rejoin();
      await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: box.id }] });
      for (const { id } of threads) runsAtRejoin.set(id, desk.runs(id).length);
    }
    removedChangeId = null;
  }
  if (isMeasuredOnly) {
    await serving.change("workspace.hold", { workspace: box.id, held: true });
    isMeasuredOnly = false;
  }
  for (const id of archivedNow) desk.unarchive(id);
  archivedNow.clear();
  for (const agent of AGENTS) await setPool(agent, true);
  await until(() => box.isFollowed);
  await until(async () => {
    const idle = threads.every(({ id }) => desk.runs(id).every(({ status }) => status !== "running" && status !== "queued"));
    const clear = threads.every(({ id }) => latestExecuted(desk.runs(id))?.failure === undefined);
    const held = (await broam.heldNames()).length === 0;
    return idle && clear && held;
  }, 20_000).catch((error: unknown) => {
    const summary = threads.map(({ id }) => `${id}: ${desk.story(id).join(",")} (${desk.model(id).instance})`).join("\n");
    assert.fail(`Did not settle: ${(error as Error).message}\n${summary}\nStory:\n${story.join("\n")}`);
  });

  // Independent oracle: every automated thread whose auto-move run started after the latest rejoin must report ThreadView.moved.
  for (const { id, isAuto } of threads) {
    if (!isAuto) continue;
    const since = runsAtRejoin.get(id) ?? 0;
    const ranAutoMove = desk.runs(id).slice(since).some(({ message, startedAt }) => message.startsWith("broam:auto-move:") && startedAt !== null);
    if (ranAutoMove) {
      await until(async () => (await serving.person("thread", { thread: { workspace: box.id, thread: id } })).moved !== null, 5000).catch(() => {
        wrong.push(`auto-moved thread ${id} reported moved: null after settling`);
      });
    }
  }

  // Verify no held run was continued twice by Broam (ignoring identical commandId retries!).
  for (const { id } of threads) {
    const distinct = [...new Map(desk.dispatched.filter(({ threadId, commandId }) => threadId === id && commandId.startsWith("broam:")).map((one) => [one.commandId, one])).values()];
    const byTargetRun = new Map<string, string[]>();
    for (const { commandId } of distinct) {
      const run = /^broam:(?:resume|message|auto-move|queue):(.+?)(?::msg)?$/u.exec(commandId)?.[1] ?? /^broam:(?:move|override):[^:]+:(.+?)(?::msg)?$/u.exec(commandId)?.[1];
      if (run === undefined) continue;
      const list = byTargetRun.getOrInsertComputed(run, () => []);
      list.push(commandId);
    }
    for (const [run, commands] of byTargetRun) {
      // Allow a resume + message fallback pair only when the resume was refused by T3 Code.
      const accepted = commands.filter((cmd) => desk.commands.get(cmd) === null);
      if (accepted.length > 1) wrong.push(`${id} went on twice after ${run}: ${accepted.join(", ")}`);
    }
  }

  // After halting Broam, TurnStore has no lingering waits.
  await serving.halt();
  const turnStore = serving.turns();
  try {
    assert.deepEqual(turnStore.waits(), [], `lingering waits after settling:\n${story.join("\n")}`);
  } finally {
    turnStore.close();
  }
  assert.deepEqual(wrong, [], `invariant violations:\n${wrong.join("\n")}\nStory:\n${story.join("\n")}`);
}
