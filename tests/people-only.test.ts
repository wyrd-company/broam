import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";

import { payloadValidators } from "../src/interface/v0-2/definitions.ts";
import type { PeopleActions, PeopleAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { DAY, INTERVAL, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import type { Serving } from "./serving.ts";
import { until } from "./until.ts";

type Payload<Action extends keyof PeopleActions> = PeopleActions[Action]["payload"];
/** What a person can send for each action, in an order in which each can be done. An action that is not here does not compile. */
type Payloads = { readonly [Action in keyof PeopleActions]: () => Payload<Action> | Promise<Payload<Action>> };

const [CHECKOUT, SEARCH, CLAUDE] = ["docs/checkout-epic", "docs/search-epic", "claude/7d"];
const [ASKS, MOVES, GOES] = ["asks", "moves", "goes"];
const OPUS = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" };

/** Lets the conversation of the thread that is asked what it needs have used something, so that asking it has a price. */
function hasWorked(serving: Serving): void {
  // Readings of some seconds ago belong to the interval of now.
  serving.clockOffset += Math.max(0, 10 - (serving.clock.now % INTERVAL));
  const base = Math.floor(serving.clock.now / INTERVAL) * INTERVAL;
  const resetsAt = serving.clock.now + 3 * DAY + 17;
  serving.xolotl.availableFrom = base - 2 * INTERVAL;
  const used = (session: string, client: string, price: number) => ({ at: base - INTERVAL + 10, client, session, provider: "claude", model: OPUS.model, price });
  for (let index = 0; index < 4; index++) serving.xolotl.log.push(used(sessionDigest("claude-code", ASKS), "agents/build-box", 0.5));
  serving.xolotl.log.push(used("other-work", "agents/other", 18));
  serving.xolotl.reads.length = 0;
  for (const provider of ["claude", "codex"]) for (const [at, percent] of [[base - 2 * INTERVAL, 0], [base - 1, 20]] as const) serving.xolotl.reads.push({ at, provider, windows: [{ name: "7d", used: percent, resetsAt, length: WEEK }] });
}

suite("what is reserved for people", () => {
  test("a workspace can do nothing that a person can, whatever it sends and whoever it says it is", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    const ref = (thread: string) => ({ workspace, thread });
    const view = (thread: string) => serving.person("thread", { thread: ref(thread) });
    const heldRun = async (thread: string): Promise<string> => (await view(thread))["held-run"]!;
    const press = () => ({ "change-id": randomUUID() });
    const pressOn = async () => ({ ...press(), revision: (await serving.person("budgets", {})).division.revision });
    const budget = (name: string, owner: string, share: number) => ({ name, product: null, owner, share, covers: [] });

    // Three threads are held on Claude, and one of them can go on with Codex.
    desk.open(ASKS, "claude-code", { conversation: ASKS });
    assert.equal((await desk.over(ASKS, desk.send(ASKS))).status, "completed");
    await until(async () => (await serving.broam.look(), (await view(ASKS)).used.some(({ thread }) => thread > 0)));
    await serving.change("shares.save", { changes: [[CLAUDE, 0], ["codex/7d", 25]].map(([pool, share]) => ({ target: { kind: "budget", budget: "storefront" }, pool: pool as string, share: share as number })) });
    for (const thread of [ASKS, MOVES, GOES]) {
      if (thread !== ASKS) desk.open(thread, "claude-code");
      assert.equal((await desk.over(thread, desk.send(thread))).failure?.class, "usage_limit");
      await broam.isHeld(thread);
    }
    await serving.change("budget.add", { budget: budget("Checkout", CHECKOUT, 10) });
    await serving.oldLimit("review", 25);
    const other = (await serving.change("ready.add", { item: { kind: "owner", owner: "docs/later-epic" } })).item;

    let [override, item, finish] = ["", "", ""];
    const shares = [{ target: { kind: "budget", budget: CHECKOUT }, pool: null, share: 15 }, { target: { kind: "reserve" }, pool: null, share: 8 }] as const;
    const payloads: Payloads = {
      "budgets": () => ({}),
      "budget": () => ({ budget: "storefront" }),
      "choices": () => ({}),
      "environments": () => ({}),
      "notifications": () => ({}),
      "report": () => ({ by: "budgets" }),
      "thread": () => ({ thread: ref(ASKS) }),
      "threads": () => ({ threads: [ref(ASKS)] }),
      "turn.check": () => ({ thread: ref(ASKS), project: "shop", ...OPUS }),
      "shares.preview": () => ({ changes: shares }),
      "budget.preview": () => ({ budget: budget("Search", SEARCH, 5) }),
      "need.ask": async () => ({ ...press(), thread: ref(ASKS), ...OPUS, "held-run": await heldRun(ASKS) }),
      "thread.move": async () => ({ ...press(), thread: ref(MOVES), "provider-instance": "codex", model: "gpt-6.2-sol", "held-run": await heldRun(MOVES) }),
      "label.preview": () => ({ thread: ref(GOES), owner: null }),
      "thread.label": async () => ({ ...press(), thread: ref(GOES), "work-type": "review", "whole-period": false, saw: (await view(GOES)).label }),
      "override.grant": async () => ({ ...press(), thread: ref(GOES), ...OPUS, amount: 1, "held-run": await heldRun(GOES) }),
      "override.withdraw": () => ({ ...press(), override }),
      "shares.save": async () => ({ ...(await pressOn()), changes: shares }),
      "budget.add": async () => ({ ...(await pressOn()), budget: budget("Search", SEARCH, 5) }),
      "budget.edit": async () => ({ ...(await pressOn()), budget: SEARCH, name: "Search relevance", covers: [] }),
      "budget.remove": async () => ({ ...(await pressOn()), budget: SEARCH }),
      "lending.save": async () => ({ ...(await pressOn()), budget: CHECKOUT, lends: false }),
      "limit.end": async () => ({ ...(await pressOn()), "work-type": "review" }),
      "ready.add": () => ({ ...press(), item: { kind: "owner", owner: CHECKOUT } }),
      "ready.order": () => ({ ...press(), item, side: "before", other }),
      "ready.remove": () => ({ ...press(), item: other }),
      "reset.expect": () => ({ ...press(), resets: [{ pool: CLAUDE, at: new Date((serving.clock.now + DAY) * 1000).toISOString() }] }),
      "promotion.save": () => ({ ...press(), pools: [CLAUDE], promotion: { factor: 2, until: new Date((serving.clock.now + DAY) * 1000).toISOString().replace(/\.\d+Z$/u, "Z") } }),
      "promotion.remove": () => ({ ...press(), pools: [CLAUDE] }),
      "epic.finish": async () => ({ ...(await pressOn()), epic: CHECKOUT }),
      "change.undo": () => ({ ...press(), undo: finish }),
      "epic.dismiss": async () => {
        finish = randomUUID();
        await serving.change("epic.finish", { epic: CHECKOUT }, finish);
        return { ...press(), finish };
      },
      "workspace.hold": async () => ({ ...(await pressOn()), workspace, held: false }),
      "workspace.remove": async () => ({ ...(await pressOn()), workspace }),
    };
    assert.deepEqual(Object.keys(payloads).sort(), [...payloadValidators().keys()].sort(), "every action that Broam has");

    /** What only people change, without what is measured meanwhile. */
    const reserved = async (): Promise<unknown> => {
      const { division, finished, ready, overrides, workspaces, "thread-groups": groups, "ready-revision": readyRevision } = await serving.overview();
      return {
        revision: division.revision,
        budgets: division.budgets.map(({ id, name, share, lends, "never-borrows": neverBorrows, covers, pools }) => [id, name, share, lends, neverBorrows, covers, pools.map((one) => one.share)]),
        reserve: [division.reserve.share, division.reserve.pools.map(({ share }) => share)],
        limits: (await serving.person("notifications", {})).notifications.filter(({ kind }) => kind === "old-limit").map(({ limit }) => limit),
        resets: division.pools.map((pool) => pool["expected-reset"]),
        promotions: division.pools.map(({ promotion }) => promotion),
        ready: [readyRevision, ready.map(({ id }) => id)],
        finished,
        overrides: overrides.map(({ id, amount, state }) => [id, amount, state]),
        workspaces: workspaces.map(({ id, held, "covered-by": budgetOf }) => [id, held, budgetOf]),
        groups,
        threads: await Promise.all([ASKS, MOVES, GOES].map(async (thread) => { const { label, model, state, "held-run": run, moved, blocked } = await view(thread); return { label, model, state, run, moved, need: blocked?.need ?? null }; })),
      };
    };
    const person = { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "248289761001", name: "Ana Lee" } };
    const send = async (path: string, request: RequestInit): Promise<string | undefined> => {
      const answer = (await (await fetch(`${serving.broam.url}${path}`, request)).json()) as PeopleAnswer;
      return "refused" in answer ? answer.refused.code : undefined;
    };
    /** What becomes of what a person did, before the next is tried. */
    const settled: Partial<Record<keyof PeopleActions, () => Promise<void>>> = {
      "need.ask": () => until(async () => !["asking", undefined].includes((await view(ASKS)).blocked?.need?.state)),
      "thread.move": () => broam.isHeld(MOVES, false),
      "override.grant": () => broam.isHeld(GOES, false),
    };

    for (const action of Object.keys(payloads) as (keyof PeopleActions)[]) {
      const payload = await payloads[action]();
      const before = await reserved();
      // Its token makes it no person, and neither does saying so.
      const call = { connection: "wyrd.broam.service", sentAt: new Date().toISOString(), caller: person, action, payload };
      for (const path of ["/v1/people", "/"]) assert.equal(await send(path, { method: "POST", headers: { authorization: `Bearer ${serving.token}`, "content-type": "application/json" }, body: JSON.stringify(call) }), "unknown-kiroshi", action);
      // Nor does a call through Kiroshi that an agent, a job or a trigger began, also in a person's name.
      for (const changed of [{ origin: "agent" }, { origin: "job" }, { origin: "trigger" }, { place: "agent" }]) assert.equal(await send("/v1/people", serving.kiroshi.signed(action, payload, { caller: { ...person, ...changed } })), "not-a-person", `${action} ${JSON.stringify(changed)}`);
      assert.deepEqual(await reserved(), before, action);

      // From a person, the same is done.
      const { result, refused } = await serving.asked(action, payload);
      assert.equal(refused, undefined, `${action}: ${JSON.stringify(refused)}`);
      if (action === "override.grant") override = (result as PeopleActions["override.grant"]["result"]).override.id;
      if (action === "ready.add") item = (result as PeopleActions["ready.add"]["result"]).item;
      if (action === "epic.finish") finish = (payload as Payload<"epic.finish">)["change-id"];
      await settled[action]?.();
    }
  }, hasWorked));
});
