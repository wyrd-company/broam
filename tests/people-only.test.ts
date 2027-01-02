import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";

import { payloadValidators } from "../src/interface/definitions.ts";
import type { PeopleActions, PeopleAnswer } from "../src/interface/http-api.generated.ts";
import { DAY, INTERVAL, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { rules, type Serving } from "./serving.ts";
import { until } from "./until.ts";

type Payload<Action extends keyof PeopleActions> = PeopleActions[Action]["payload"];
/** What a person can send for each 0.3 action, in an order in which each can be done. An action that is not here does not compile. */
type Payloads = { readonly [Action in keyof PeopleActions]: () => Payload<Action> | Promise<Payload<Action>> };

const CLAUDE = "claude/7d";
const [ASKS, GOES] = ["asks", "goes"];
const OPUS = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" };

/** Lets the conversation of the thread that is asked what it needs have used something, so that asking it has a price. */
function hasWorked(serving: Serving): void {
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
    const pressOn = async () => ({ ...press(), revision: (await serving.person("budgets", {}))["division-revision"] });

    // Open a proposer thread before filling Claude so Desk tracks its runs when subscriber wakeups arrive.
    desk.open("proposer", "claude-code");
    assert.equal((await desk.over("proposer", desk.send("proposer"))).status, "completed");
    // Two threads are held on Claude.
    desk.open(ASKS, "claude-code", { conversation: ASKS });
    assert.equal((await desk.over(ASKS, desk.send(ASKS))).status, "completed");
    await until(async () => (await serving.broam.look(), (await view(ASKS))["spent-7d-usd"] > 0));
    await broam.fill("claude", 92);
    for (const thread of [ASKS, GOES]) {
      if (thread !== ASKS) desk.open(thread, "claude-code");
      assert.equal((await desk.over(thread, desk.send(thread))).failure?.class, "usage_limit");
      await broam.isHeld(thread);
    }

    // Stage an agent proposal so change-set.tweak and change-set.dismiss can be exercised.
    const propForTweak = await serving.automation<{ "change-set": { id: string; revision: number } }>("POST", "/v1/change-sets", {
      thread: "proposer",
      rationale: "Proposal to tweak",
      operations: [{ op: "budget.create", name: "Checkout", kind: "epic", share: 10, rules: rules() }],
    });
    const propForDismiss = await serving.automation<{ "change-set": { id: string; revision: number } }>("POST", "/v1/change-sets", {
      thread: "proposer",
      rationale: "Proposal to dismiss",
      operations: [{ op: "budget.create", name: "Dismissed", kind: "epic", share: 5, rules: rules() }],
    });

    let [override, savedId, savedRev, tweakedId, tweakedRev, undoId] = ["", "", 0, "", 0, ""];
    const payloads: Payloads = {
      "budgets": () => ({}),
      "budget": () => ({ budget: broam.storefrontId }),
      "choices": () => ({}),
      "environments": () => ({}),
      "notifications": () => ({}),
      "report": () => ({}),
      "audit": () => ({}),
      "thread": () => ({ thread: ref(ASKS) }),
      "threads": () => ({}),
      "turn.check": () => ({ thread: ref(ASKS), project: "shop", ...OPUS }),
      "change-sets": () => ({}),
      "change-set.preview": () => ({ operations: [{ op: "budget.create", name: "Previewed", kind: "ongoing", share: 5, rules: rules() }] }),
      "change-set.save": () => ({ ...press(), rationale: "Draft", operations: [{ op: "budget.create", name: "Drafted", kind: "ongoing", share: 5, rules: rules() }] }),
      "change-set.withdraw": () => ({ ...press(), "change-set-id": savedId }),
      "change-set.tweak": () => ({
        ...press(),
        "change-set-id": propForTweak["change-set"].id,
        "expected-cs-revision": propForTweak["change-set"].revision,
        rationale: "Tweaked",
        operations: [{ op: "budget.create", name: "Checkout", kind: "epic", share: 12, rules: rules() }],
      }),
      "change-set.apply": async () => ({
        ...press(),
        "change-set-id": tweakedId,
        "expected-cs-revision": tweakedRev,
        "expected-division-revision": (await serving.person("budgets", {}))["division-revision"],
      }),
      "change-set.dismiss": () => ({ ...press(), "change-set-id": propForDismiss["change-set"].id, "expected-cs-revision": propForDismiss["change-set"].revision, note: "Not now" }),
      "need.ask": async () => ({ ...press(), thread: ref(ASKS), ...OPUS, "held-run": await heldRun(ASKS) }),
      "override.grant": async () => ({ ...press(), thread: ref(GOES), ...OPUS, amount: { kind: "usd", usd: 10 }, "held-run": await heldRun(GOES) }),
      "override.withdraw": () => ({ ...press(), override }),
      "expected-reset.set": () => ({ ...press(), resets: [{ pool: CLAUDE, at: new Date((serving.clock.now + DAY) * 1000).toISOString().replace(/\.\d+Z$/u, "Z") }] }),
      "expected-reset.remove": () => ({ ...press(), pools: [CLAUDE] }),
      "promotion.set": () => ({ ...press(), pools: [CLAUDE], promotion: { factor: 2, until: new Date((serving.clock.now + DAY) * 1000).toISOString().replace(/\.\d+Z$/u, "Z") } }),
      "promotion.remove": () => ({ ...press(), pools: [CLAUDE] }),
      "change.undo": () => ({ ...press(), undo: undoId }),
      "workspace.hold": () => ({ ...press(), workspace, held: false }),
      "workspace.remove": () => ({ ...press(), workspace }),
    };
    assert.deepEqual(Object.keys(payloads).sort(), [...payloadValidators().keys()].sort(), "every 0.3 action that Broam has");

    /** What only people change, without what is measured meanwhile. */
    const reserved = async (): Promise<unknown> => {
      const { "division-revision": revision, budgets, pacing, ready, overrides, workspaces, "thread-groups": groups, "closed-budgets": closed } = await serving.overview();
      return {
        revision,
        budgets: budgets.map(({ id, name, share, lends, "never-borrows": neverBorrows }) => [id, name, share, lends, neverBorrows]),
        resets: pacing.map((pool) => pool["expected-reset"]),
        promotions: pacing.map(({ promotion }) => promotion),
        ready: ready.map(({ id }) => id),
        closed: closed.map(({ id }) => id),
        overrides: overrides.map(({ id, amount, state }) => [id, amount, state]),
        workspaces: workspaces.map(({ id, held, budget }) => [id, held, budget]),
        groups,
        threads: await Promise.all([ASKS, GOES].map(async (thread) => {
          const { model, state, "held-run": run, blocked } = await view(thread);
          return { model, state, run, need: blocked?.need ?? null };
        })),
      };
    };
    const person = { origin: "person", place: "controller", pluginId: "wyrd.broam", user: { issuer: "https://id.example.com", subject: "248289761001", name: "Ana Lee" } };
    const send = async (path: string, request: RequestInit): Promise<string | undefined> => {
      const answer = (await (await fetch(`${serving.broam.url}${path}`, request)).json()) as PeopleAnswer;
      return "refused" in answer ? answer.refused.code : undefined;
    };
    const settled: Partial<Record<keyof PeopleActions, () => Promise<void>>> = {
      "need.ask": () => until(async () => !["asking", undefined].includes((await view(ASKS)).blocked?.need?.state)),
      "override.grant": () => broam.isHeld(GOES, false),
    };

    for (const action of Object.keys(payloads) as (keyof PeopleActions)[]) {
      const payload = await payloads[action]();
      const before = await reserved();
      const call = { connection: "wyrd.broam.service", sentAt: new Date().toISOString(), caller: person, action, payload };
      for (const path of ["/v1/people", "/"]) {
        assert.equal(await send(path, { method: "POST", headers: { authorization: `Bearer ${serving.token}`, "content-type": "application/json" }, body: JSON.stringify(call) }), "unknown-kiroshi", action);
      }
      for (const changed of [{ origin: "agent" }, { origin: "job" }, { origin: "trigger" }, { place: "agent" }]) {
        assert.equal(await send("/v1/people", serving.kiroshi.signed(action, payload, { caller: { ...person, ...changed } })), "not-a-person", `${action} ${JSON.stringify(changed)}`);
      }
      assert.deepEqual(await reserved(), before, action);

      const { result, refused } = await serving.asked(action, payload);
      assert.equal(refused, undefined, `${action}: ${JSON.stringify(refused)}`);
      if (action === "change-set.save") {
        const cs = (result as PeopleActions["change-set.save"]["result"])["change-set"];
        [savedId, savedRev] = [cs.id, cs.revision];
      }
      if (action === "change-set.tweak") {
        const cs = (result as PeopleActions["change-set.tweak"]["result"])["change-set"];
        [tweakedId, tweakedRev] = [cs.id, cs.revision];
      }
      if (action === "override.grant") override = (result as PeopleActions["override.grant"]["result"]).override.id;
      if (action === "promotion.remove") undoId = (payload as Payload<"promotion.remove">)["change-id"];
      await settled[action]?.();
    }
  }, hasWorked));
});
