import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { suite, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { StartAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, WEEK } from "../src/pools/types.ts";
import { Starts } from "../src/starts/starts.ts";
import { Database } from "../src/store/database.ts";
import { Turns } from "../src/turns/turns.ts";
import { rules, Serving } from "./serving.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const CODEX = { instance: "codex", model: "gpt-6.2-sol" };

interface Load {
  readonly workspaces: number;
  /** Idle Codex threads in use lately, in each workspace. */
  readonly idle: number;
  /** Admitted starts for which nobody named an owner. */
  readonly starts: number;
}

/** Broam with much around it: one budget that everything falls in, with room and with an open ready release, so that each decision reads what was set aside. */
async function serving({ workspaces, idle, starts }: Load): Promise<{ readonly srv: Serving; readonly boxes: readonly T3CodeStandIn[]; readonly stop: () => Promise<void> }> {
  const fill = (box: T3CodeStandIn): void => {
    for (let index = 0; index < idle; index++) box.threads.set(`${box.name}-${index}`, { id: `${box.name}-${index}`, project: "shop", ranAt: MONDAY + DAY - HOUR, model: CODEX });
  };
  const srv = await Serving.start(false, (one) => {
    one.clock.now = MONDAY + DAY;
    one.togetherMs = undefined;
    one.xolotl.availableFrom = MONDAY;
    one.xolotl.reads.push({ at: MONDAY + DAY - 60, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + WEEK, length: WEEK }] });
    fill(one.box);
  });
  const others = await Promise.all(Array.from({ length: workspaces - 1 }, (_, index) => new T3CodeStandIn(`box-${index}`).start()));
  const boxes = [srv.box, ...others];
  const stop = async (): Promise<void> => {
    await srv.stop();
    await Promise.all(others.map((box) => box.stop()));
  };
  try {
    for (const box of others) {
      fill(box);
      srv.xolotl.keys.set(`xol_${box.name}`, `agents/${box.name}`);
      await srv.join(box, `xol_${box.name}`);
    }
    await srv.broam.look();
    await srv.apply([{ op: "budget.create", name: "Storefront", kind: "ongoing", share: 90, rules: rules({ workspaces: boxes.map(({ id }) => id) }) }]);
    const storefront = srv.budgetId("Storefront");
    for (let index = 0; index < starts; index++) {
      const { status } = await srv.automation<StartAnswer>("POST", "/v1/starts", { "request-id": `start-${index}`, project: "shop", "work-type": "building", models: [{ "provider-instance": "codex", model: CODEX.model }] });
      assert.equal(status, "admitted");
    }
    await srv.halt();
    const turns = srv.turns();
    turns.addRelease({ item: "ready-1", work: { kind: "owner", owner: storefront }, limit: { provider: "codex", account: "codex-1", window: "7d" }, amount: 2, at: srv.clock.now, idleSince: srv.clock.now, launch: "launch-1", launchNumber: 1, launches: false });
    turns.close();
    await srv.restart();
    await srv.broam.look();
    // Whoever is followed again has given all of its threads and the list of its provider instances, and what follows from that is done.
    await until(() => boxes.every((box) => box.isFollowed && box.isSubscribed("subscribeServerConfig")));
    await until(async () => (await Promise.all(boxes.map((box) => srv.asked("thread", { thread: { workspace: box.id, thread: `${box.name}-0` } })))).every(({ result }) => result !== undefined));
    await sleep(300);
  } catch (error) {
    await stop();
    throw error;
  }
  return { srv, boxes, stop };
}

/** How often each table is read while something is done at once, by its name. */
function readsOf(context: TestContext, work: () => void): Map<string, number> {
  const reads = new Map<string, number>();
  const mocked = (["all", "get"] as const).map((name) => {
    const read = Database.prototype[name] as (this: Database, sql: string, ...values: never[]) => unknown;
    return context.mock.method(Database.prototype, name, function (this: Database, sql: string, ...values: never[]) {
      const table = /\bFROM (\w+)/u.exec(sql)?.[1] ?? sql;
      reads.set(table, (reads.get(table) ?? 0) + 1);
      return read.call(this, sql, ...values);
    });
  });
  try {
    work();
  } finally {
    for (const { mock } of mocked) mock.restore();
  }
  return reads;
}

suite("reviews with much around Broam", () => {
  test("a review reads what is set, claimed and released as often with many workspaces, idle threads and starts as with few", async (context) => {
    /** What belongs to one thread or one start is read for each. Everything else is not. */
    const shared = ["setting", "workspace", "client_key", "claim", "start", "release", "run_span", "pending_send"];
    const read = async (load: Load): Promise<Map<string, number>> => {
      const { srv, stop } = await serving(load);
      try {
        const reads = readsOf(context, () => srv.broam.checkGates());
        const threads = load.workspaces * load.idle;
        assert.ok((reads.get("label_event") ?? 0) >= threads, `it looked at each of ${threads} idle threads: ${JSON.stringify([...reads])}`);
        assert.ok(["claim", "start", "release"].every((table) => (reads.get(table) ?? 0) > 0), "and at what is set aside");
        return new Map(shared.map((table) => [table, reads.get(table) ?? 0]));
      } finally {
        await stop();
      }
    };
    const [few, many] = [await read({ workspaces: 2, idle: 2, starts: 2 }), await read({ workspaces: 8, idle: 12, starts: 20 })];
    assert.deepEqual(many, few);
  });

  test("reports of provider instances that come together lead to one review, none is lost, and one with nothing new leads to none", async (context) => {
    const { boxes, stop } = await serving({ workspaces: 3, idle: 1, starts: 1 });
    try {
      /** What every review of held threads found. */
      const found: string[][] = [];
      const ofStarts = context.mock.method(Starts.prototype, "review");
      const review = Turns.prototype.review;
      context.mock.method(Turns.prototype, "review", function (this: Turns, freed?: boolean) {
        found.push(boxes.map(({ id }) => this.instancesOf(id).find(({ instance }) => instance === "codex")!.name));
        return review.call(this, freed);
      });
      for (let round = 0; round < 10; round++) for (const box of boxes) box.pushProviders();
      await sleep(300);
      assert.deepEqual([found, ofStarts.mock.callCount()], [[], 0], "nothing was new");

      for (let round = 0; round < 10; round++) {
        for (const box of boxes) {
          box.providerOverrides.set("codex", { displayName: `Codex ${round}` });
          box.pushProviders();
        }
        await sleep(5);
      }
      await until(() => found.at(-1)?.every((name) => name === "Codex 9") === true);
      // On a machine that is very busy, the last ones can come after the first review.
      assert.ok(found.length <= 3, `30 reports led to ${found.length} reviews`);
      assert.equal(ofStarts.mock.callCount(), found.length, "waiting starts are looked at as well");

      const before = found.length;
      boxes[1]!.providerOverrides.set("codex", { status: "error" });
      boxes[1]!.pushProviders();
      await until(() => found.length > before);
    } finally {
      await stop();
    }
  });
});
