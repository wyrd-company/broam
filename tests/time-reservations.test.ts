import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { suite, test } from "node:test";

import type { StartAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

const CLAUDE = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;

suite("room of a short limit that is kept for a budget at a time, in the running service", () => {
  test("stops the turns and starts of every other budget while it lasts, and none once that time is over", async () => {
    const broam = await Serving.start();
    try {
      await broam.thread("one");
      await broam.thread("two", { project: "docs" });
      await broam.work(MONDAY + DAY, { one: 0.1 });
      for (const [name, project] of [["Storefront", "shop"], ["Docs", "docs"]] as const) {
        await broam.apply([{ op: "budget.create", name, kind: "ongoing", share: 30, rules: rules({ projects: [{ workspace: broam.box.id, project }] }) }]);
      }
      const storefront = broam.budgetId("Storefront");
      const docs = broam.budgetId("Docs");

      await broam.apply([
        {
          op: "reservation.upsert",
          budget: docs,
          name: "Mornings",
          providers: ["*"],
          "reserved-pct": 50,
          kind: "once",
          tz: "UTC",
          "start-at": new Date(broam.clock.now * 1000).toISOString(),
          "duration-min": 120,
          enabled: true,
        },
      ]);
      const until = broam.clock.now + 2 * HOUR;
      const week = { name: "7d", used: 3, resetsAt: MONDAY + WEEK, length: WEEK };
      const read = async (short: number): Promise<void> => {
        broam.clock.now += 1;
        broam.xolotl.reads.push({ at: broam.clock.now - 1, provider: "claude", windows: [week, { name: "5h", used: short, resetsAt: until + HOUR, length: 5 * HOUR }] });
        await broam.broam.look();
      };
      const blocked = async (project: string): Promise<readonly string[]> =>
        (await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: `new-in-${project}` }, project, "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked?.reasons.map(({ text }) => text) ?? [];
      let last = 0;
      const start = (owner: string): Promise<StartAnswer> => broam.automation("POST", "/v1/starts", { "request-id": `start-${++last}`, owner, "work-type": "building", models: [CLAUDE] });

      await read(44);
      assert.deepEqual([await blocked("shop"), await blocked("docs")], [[], []], "a turn begins below the 45% that are left for the others");
      const answer = await start(storefront);
      assert.equal(answer.status, "waiting", "a start does not, because what it is expected to use would go past them");
      assert.equal((await start(docs)).status, "admitted");

      await read(60);
      const [reason] = await blocked("shop");
      assert.match(reason!, /^Claude's 5-hour limit reserves 50% remaining for Docs until 2027-03-02 11:00 UTC$/u);
      assert.deepEqual(await blocked("docs"), []);
      const conversation = "conversation-in-shop";
      broam.box.setThread({ id: "in-shop", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversations: [{ driver: "claudeAgent", id: conversation }], runs: [{ id: "run-1", status: "running", askedAt: broam.clock.now * 1000, startedAt: broam.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation, message: "message-1" }] });
      await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation, thread: "in-shop", model: "claude-opus-5-6", "waits-for": 1500 });
      assert.ok(broam.xolotl.holds.held.includes(sessionDigest("claude-code", conversation)), "the hook says the same");

      broam.clock.now = until + INTERVAL;
      await read(60);
      assert.deepEqual(await blocked("shop"), []);
    } finally {
      await broam.stop();
    }
  });
});
