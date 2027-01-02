import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import type { ErrorAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR } from "../src/pools/types.ts";
import { rules, Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

const CLAUDE = "claude/7d";
const at = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

suite("estimates and promotions in 0.3", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  const claude = async () => (await broam.person("budgets", {})).pacing.find(({ pool }) => pool === CLAUDE)!;

  test("PUT /v1/budgets/{budget}/estimate and legacy PUT /v1/owners/{product}/{epic}/estimate update epic progress and persist across restarts", async () => {
    await broam.thread("lead");
    await broam.work(MONDAY + DAY, { lead: 0.1 });

    await broam.apply([
      { op: "budget.create", name: "Checkout", kind: "epic", share: 20, "estimate-usd": 200, "tasks-total": 24, rules: rules() },
    ]);
    const epicId = broam.budgetId("Checkout");

    // Thread must belong to the epic before sending an estimate.
    await broam.automation("PUT", "/v1/threads/{thread}/label", { "declared-epic": epicId }, { thread: "lead" });

    // Update estimate via 0.3 route.
    await broam.automation("PUT", "/v1/budgets/{budget}/estimate", { thread: "lead", "estimate-usd": 250, "tasks-total": 24, "tasks-done": 12 }, { budget: epicId });
    const updated = (await broam.person("budgets", {})).budgets.find((b) => b.id === epicId)!;
    assert.equal(updated.epic?.["estimate-usd"], 250);
    assert.equal(updated.epic?.["tasks-done"], 12);

    // Register direct legacy alias and update via legacy route.
    const db = new DatabaseSync(join(broam.dataDir(), "broam.db"));
    try {
      db.prepare("INSERT INTO budget_alias (legacy_owner, budget_id, is_direct) VALUES (?, ?, 1)").run("storefront/checkout", epicId);
    } finally {
      db.close();
    }
    await broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", {
      name: "Checkout",
      tasks: 24,
      "finished-tasks": 24,
      work: [{ provider: "claude", "work-type": "building", usd: 200, "finished-usd": 200 }],
    }, { product: "storefront", epic: "checkout" }, 204);
    await broam.restart();
    const after = (await broam.person("budgets", {})).budgets.find((b) => b.id === epicId)!;
    assert.equal(after.epic?.["tasks-done"], 24);

    // Missing alias returns 404; unauthenticated returns 401.
    const missing = await broam.automation<ErrorAnswer>("PUT", "/v1/owners/{product}/{epic}/estimate", {
      work: [{ provider: "claude", "work-type": "building", usd: 10 }],
    }, { product: "storefront", epic: "unknown" }, 404);
    assert.equal(missing.error.code, "no-epic-budget");
    assert.equal(await fetch(`${broam.broam.url}/v1/owners/a/b/estimate`, { method: "PUT", body: "{}" }).then(({ status }) => status), 401);
  });

  test("a promotion that a person records is idempotent, undoable, and expires at its end time", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + 2 * DAY, { one: 0.25 });
    const [id, promotion] = [randomUUID(), { factor: 2, until: at(MONDAY + 4 * DAY) }];
    await broam.change("promotion.set", { pools: [CLAUDE], promotion }, id);
    assert.deepEqual((await claude()).promotion, promotion);

    await broam.change("promotion.set", { pools: [CLAUDE], promotion: { ...promotion, factor: 3 } });
    await broam.change("promotion.set", { pools: [CLAUDE], promotion }, id);
    assert.equal((await claude()).promotion!.factor, 3, "the first press again changes nothing");
    assert.match((await broam.asked("change.undo", { "change-id": randomUUID(), undo: id })).refused!.message, /Something newer/u);

    await broam.restart();
    const removal = randomUUID();
    await broam.change("promotion.remove", { pools: [CLAUDE] }, removal);
    assert.equal((await claude()).promotion, null);
    assert.equal((await broam.asked("promotion.remove", { "change-id": randomUUID(), pools: [CLAUDE] })).refused!.code, "not-found");
    await broam.change("change.undo", { undo: removal });
    assert.equal((await claude()).promotion!.factor, 3);

    const code = async (pool: string, until: number): Promise<string | undefined> =>
      (await broam.asked("promotion.set", { "change-id": randomUUID(), pools: [pool], promotion: { factor: 2, until: at(until) } })).refused?.code;
    assert.deepEqual([await code("claude/5h", MONDAY + 4 * DAY), await code(CLAUDE, MONDAY + DAY)], ["not-found", "invalid-call"]);
    broam.clock.now = MONDAY + 4 * DAY;
    await broam.broam.look();
    assert.equal((await claude()).promotion, null, "it is over");
  });
});
