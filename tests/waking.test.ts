import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { suite, test } from "node:test";

import type { AdmittedDelegation, StartAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { Holding } from "./holding.ts";
import { until } from "./until.ts";

const CLAUDE = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const delegatedThreadId = (requestId: string): string => `thread:delegated-task:${encodeURIComponent(`command:mcp:ns-1:delegate-task:${encodeURIComponent(requestId)}`)}`;

suite("a start that waits for its thread to be woken, in the running service", () => {
  test("has its thread told once there is room, also after a restart, and belongs to the delegate that the thread then starts", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    desk.open("orchestrator", "claude-code");
    await desk.over("orchestrator", desk.send("orchestrator"));
    await broam.close();
    const body = { "request-id": "task-1", owner: "storefront", "work-type": "building", "for-thread": "orchestrator", delegated: true, models: [CLAUDE] } as const;
    const ask = (): Promise<StartAnswer> => serving.automation<StartAnswer>("POST", "/v1/starts", body);
    assert.equal((await ask()).status, "waiting");

    // The update to 0.3 turns what waits for a thread into what wakes it. Nothing in the interface of 0.2 asks for that.
    await serving.halt();
    const turns = new DatabaseSync(join(serving.dataDir(), "turns.db"));
    assert.equal(turns.prepare("UPDATE start SET status = 'queued' WHERE status = 'waiting' AND for_thread IS NOT NULL").run().changes, 1);
    turns.close();
    await serving.restart();
    await until(() => serving.box.isFollowed);
    assert.equal(desk.dispatched.length, 0, "there is no room yet");

    await broam.open();
    await until(() => desk.dispatched.length === 1);
    const [message] = desk.dispatched;
    assert.equal(message!.threadId, "orchestrator");
    assert.match(message!.commandId, /^broam:start:start-[0-9a-f]+:1$/u);
    assert.match(message!.text, /^The work that had to wait as task-1 can begin now, with provider instance claudeAgent and model claude-opus-5-6\./u);
    await until(() => desk.runs("orchestrator").length === 2 && desk.story("orchestrator").at(-1) === "completed");

    // The turn of the message is not the work: that is still to begin, and the same request says so.
    const admitted = (await ask()) as AdmittedDelegation;
    assert.deepEqual([admitted.status, admitted["thread-id"]], ["admitted", undefined]);
    const child = delegatedThreadId("task-1");
    desk.open(child, "claude-code", { parent: "orchestrator" });
    assert.equal((await desk.over(child, desk.send(child, { createdBy: "agent" }))).status, "completed");
    await until(async () => ((await ask()) as AdmittedDelegation)["thread-id"] === child);
    assert.deepEqual([desk.dispatched.length, serving.said], [1, []]);
  }));
});
