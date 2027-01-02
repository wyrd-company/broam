import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, suite, test } from "node:test";

import type { ErrorAnswer, EstimateRequest, Estimate, PlannedEpic } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, HOUR } from "../src/pools/types.ts";
import { Serving } from "./serving.ts";
import { MONDAY } from "./told.ts";

const CLAUDE = "claude/7d";
const CHECKOUT = "storefront/checkout";
const at = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

suite("what planning and people say of the time to come", () => {
  let broam: Serving;
  beforeEach(async () => {
    broam = await Serving.start();
  });
  afterEach(() => broam.stop());

  /** Work of $10 takes a percent of the week, as in `Serving.work`. */
  const submit = (request: EstimateRequest, path = CHECKOUT): Promise<void> => {
    const [product, epic] = path.split("/");
    return broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", request, { product: product!, epic: epic! }, 204);
  };
  const refused = (request: unknown, status: number, path = CHECKOUT): Promise<ErrorAnswer> => {
    const [product, epic] = path.split("/");
    return broam.automation("PUT", "/v1/owners/{product}/{epic}/estimate", request, { product: product!, epic: epic! }, status);
  };
  const line = (type: string, usd: number, finished = 0) => ({ provider: "claude", "work-type": type, usd, "finished-usd": finished }) as const;
  const planned = async (): Promise<readonly (PlannedEpic & { readonly estimate: Estimate })[]> => (await broam.overview()).planned as never;
  const estimate = async (): Promise<Estimate | null> => (await broam.person("budgets", {})).division.budgets.find(({ id }) => id === CHECKOUT)!.estimate;
  const claude = async () => (await broam.person("budgets", {})).division.pools[0]!;
  const near = (actual: number | null | undefined, expected: number, within = 1): void => assert.ok(typeof actual === "number" && Math.abs(actual - expected) <= within, `${actual} is not about ${expected}`);

  test("an epic is planned, gets the share that it needs, and is followed until its tasks are done", async () => {
    for (const thread of ["build", "check", "steer", "loose"]) await broam.thread(thread);
    await broam.work(MONDAY + HOUR, {}, { learns: false });
    await submit({ name: "Checkout", tasks: 24, work: [line("building", 200), line("review", 100)] });
    assert.deepEqual((await planned()).map(({ owner, name, estimate: { pools, ...rest } }) => [owner, name, rest, pools]), [[CHECKOUT, "Checkout", { tasks: 24, "finished-tasks": 0, "offers-share": null }, []]], "without a learned figure there is no percentage");

    await broam.work(MONDAY + DAY, { loose: 0.5 });
    const [one] = await planned();
    const [on] = one!.estimate.pools;
    near(on!.needs, 30);
    assert.equal((await broam.person("budgets", {})).division.pools[0]!.forecast, null, "it needs no forecast, which there is none of before a day was measured");
    assert.deepEqual([on!.pool, on!.estimated, on!["still-needs"], on!.short, on!.used, one!.estimate["offers-share"]], [CLAUDE, on!.needs, on!.needs, on!.needs, [], on!.needs]);
    // A product with 20% has only that for its epics.
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 20, covers: [] } });
    assert.equal((await planned())[0]!.estimate["offers-share"], 20);
    await broam.change("budget.add", { budget: { name: "Checkout", product: "storefront", owner: CHECKOUT, share: 20, covers: [] } });
    assert.deepEqual([await planned(), (await estimate())!["offers-share"]], [[], null], "it has a budget now, and no more fits");

    const label = (thread: string, type?: string): Promise<unknown> => broam.automation("PUT", "/v1/threads/{thread}/label", { owner: CHECKOUT, ...(type === undefined ? {} : { "work-type": type }) }, { thread });
    await Promise.all([label("build", "building"), label("check", "review"), label("steer")]);
    await broam.work(MONDAY + 2 * DAY, { build: 0.3, check: 0.1, steer: 0.05 });
    await submit({ name: "Checkout", tasks: 24, "finished-tasks": 12, work: [line("building", 200, 110), line("review", 100, 120)] });
    const now = (await estimate())!;
    const [half] = now.pools;
    assert.deepEqual([now.tasks, now["finished-tasks"], half!.used.map((part) => part["work-type"])], [24, 12, ["building", "review", null]]);
    near(half!["still-needs"], 9);
    const used = half!.used.reduce((sum, part) => sum + part.used, 0);
    const own = (await broam.person("budgets", {})).division.budgets.find(({ id }) => id === CHECKOUT)!.pools[0]!.own;
    near(used, own.used, 0.05);
    near(half!.needs, used + half!["still-needs"], 0.05);
    near(half!.short, Math.max(0, half!.needs - 20), 0.05);
    // At its pace it would come to 65, and it needs no more than what is left.
    near(own.forecast, half!.needs, 0.2);

    await submit({ name: "Checkout", tasks: 24, "finished-tasks": 24, work: [line("building", 200, 200), line("review", 100, 100)] });
    const [done] = (await estimate())!.pools;
    assert.deepEqual([done!["still-needs"], done!.short], [0, 0]);
    await broam.restart();
    assert.deepEqual((await estimate())!["finished-tasks"], 24, "a restart keeps it");
  });

  test("an estimate that cannot be compared with a budget is refused, and the one before it stays", async () => {
    await broam.work(MONDAY + HOUR, {});
    await submit({ work: [line("building", 10)] });
    const codes = [];
    for (const work of [[{ provider: "codex", "work-type": "building", usd: 1 }], [line("building", 5), { provider: "claude", model: "glm-5.2-air", "work-type": "x", usd: -1 }], []]) codes.push((await refused({ work }, work.length === 1 ? 422 : 400)).error.code);
    assert.deepEqual(codes, ["model-without-pool", "invalid-request", "invalid-request"]);
    assert.equal((await refused({ work: [line("building", 5)] }, 400, "storefront/Not a path")).error.code, "invalid-request");
    assert.deepEqual((await planned()).map(({ owner, name }) => [owner, name]), [[CHECKOUT, "checkout"]]);
    assert.deepEqual(await fetch(`${broam.broam.url}/v1/owners/a/b/estimate`, { method: "PUT", body: "{}" }).then(({ status }) => status), 401);
  });

  test("a promotion that a person records changes the forecast, once however often it is sent, and is taken back", async () => {
    await broam.thread("one");
    await broam.work(MONDAY + 2 * DAY, { one: 0.25 });
    const before = await claude();
    near(before.forecast, 42);
    const [id, promotion] = [randomUUID(), { factor: 2, until: at(MONDAY + 4 * DAY) }];
    await broam.change("promotion.save", { pools: [CLAUDE], promotion }, id);
    const after = await claude();
    assert.deepEqual(after.promotion, promotion);
    // Three days at twice the pace come to 18 more.
    near(after.forecast! - before.forecast!, 18);
    await broam.change("promotion.save", { pools: [CLAUDE], promotion: { ...promotion, factor: 3 } });
    await broam.change("promotion.save", { pools: [CLAUDE], promotion }, id);
    assert.equal((await claude()).promotion!.factor, 3, "the first press again changes nothing");
    assert.match((await broam.asked("change.undo", { "change-id": randomUUID(), undo: id })).refused!.message, /Something newer/u);

    await broam.restart();
    const removal = randomUUID();
    await broam.change("promotion.remove", { pools: [CLAUDE] }, removal);
    assert.deepEqual([(await claude()).promotion, (await claude()).forecast], [null, before.forecast]);
    assert.equal((await broam.asked("promotion.remove", { "change-id": randomUUID(), pools: [CLAUDE] })).refused!.code, "not-found");
    await broam.change("change.undo", { undo: removal });
    assert.equal((await claude()).promotion!.factor, 3);

    const code = async (pool: string, until: number): Promise<string | undefined> => (await broam.asked("promotion.save", { "change-id": randomUUID(), pools: [pool], promotion: { factor: 2, until: at(until) } })).refused?.code;
    assert.deepEqual([await code("claude/5h", MONDAY + 4 * DAY), await code(CLAUDE, MONDAY + DAY)], ["not-found", "invalid-call"]);
    broam.clock.now = MONDAY + 4 * DAY;
    await broam.broam.look();
    assert.equal((await claude()).promotion, null, "it is over");
  });
});
