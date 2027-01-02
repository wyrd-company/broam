import assert from "node:assert/strict";
import { suite, test } from "node:test";

import type { CloseAnswer } from "../src/interface/http-api.generated.ts";
import { HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { rules, type Serving } from "./serving.ts";
import { NatsStandIn } from "./stand-ins/nats.ts";
import { until } from "./until.ts";

const TAKES = 4;

/** The first four days of Claude's week, in which a thread of nobody's used 20% of it. */
function fourDays({ xolotl: { reads, log }, clock, box }: Serving): void {
  const { now } = clock;
  const { resetsAt, ...window } = reads.shift()!.windows[0]!;
  const began = resetsAt! - WEEK;
  const hours = 80;
  const used = (hour: number): number => Math.floor((20 * hour) / hours);
  reads.unshift(...Array.from({ length: hours + 1 }, (_, hour) => ({ at: began + hour * HOUR + MINUTE, provider: "claude", windows: [{ ...window, used: used(hour), resetsAt }] })));
  reads.push({ at: now - 30, provider: "claude", windows: [{ ...window, used: 20, resetsAt }] });
  for (let hour = 0; hour < hours; hour++) log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: (20 / hours) * TAKES });
  box.setThread({ id: "old", project: "docs", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
}

suite("a week in which an epic closes", () => {
  let nats: NatsStandIn;
  test("an epic closes via delegated grant, removes its NATS gate, settles its week, and reopens with its gate announced anew", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const later = async (seconds: Seconds, uses: Record<string, number> = {}): Promise<void> => {
      const last = serving.xolotl.reads.findLast(({ provider }) => provider === "claude")!;
      const [window] = last.windows;
      const isNew = window!.resetsAt! <= serving.clock.now + seconds;
      for (const [thread, percent] of Object.entries(uses)) {
        serving.xolotl.log.push({ at: serving.clock.now, client: "agents/build-box", session: sessionDigest("claude-code", desk.conversation(thread)), price: percent * TAKES });
      }
      const more = Object.values(uses).reduce((sum, percent) => sum + percent, 0);
      serving.clockOffset += seconds;
      serving.xolotl.reads.push({ at: serving.clock.now - 30, provider: "claude", windows: [{ ...window!, used: (isNew ? 0 : window!.used) + more, resetsAt: window!.resetsAt! + (isNew ? WEEK : 0) }] });
      await serving.broam.look();
    };

    desk.open("lead", "claude-code");
    assert.equal((await desk.over("lead", desk.send("lead"))).status, "completed");

    await serving.apply([
      {
        op: "budget.create",
        name: "Checkout",
        kind: "epic",
        share: 4,
        rules: rules(),
        "auto-close-grant": { kind: "thread", workspace: serving.box.id, thread: "lead" },
      },
      { op: "budget.update", budget: "bdg_unassigned", lends: false },
      { op: "budget.update", budget: broam.storefrontId, lends: false },
    ]);
    const epicId = serving.budgetId("Checkout");

    await serving.automation("PUT", "/v1/threads/{thread}/label", { "declared-epic": epicId }, { thread: "lead" });
    await later(INTERVAL, { lead: 5 });
    await until(() => nats.consumerState().get(epicId) === "closed");

    const closed = await serving.automation<CloseAnswer>("POST", "/v1/budgets/{budget}/close", { thread: "lead", rationale: "All tasks done" }, { budget: epicId });
    assert.equal(closed.outcome, "closed");

    await until(() => !nats.consumerState().has(epicId));
    assert.equal(nats.stream.filter(({ event }) => event.type === "broam.gate.removed" && "budget" in event && event.budget === epicId).length, 1);

    // Reopen the epic -> gate is announced anew.
    await serving.apply([{ op: "budget.reopen", budget: epicId, share: 4 }]);
    await until(() => nats.consumerState().has(epicId));
    assert.deepEqual(serving.said, []);
  }, (serving) => {
    nats = new NatsStandIn();
    [serving.events, serving.eventRetryMs] = [nats, 20];
    serving.learnsAs = 0.1;
    fourDays(serving);
  }));
});
