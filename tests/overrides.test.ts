import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { suite, test } from "node:test";

import type { NewBudget, OverrideGranted, PeopleAnswer, ThreadView, TurnCheck } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;
const INSTANCE = { "claude-code": { instance: "claudeAgent", model: "claude-opus-5-6", week: "Claude's week" }, codex: { instance: "codex", model: "gpt-6.2-sol", week: "Codex's week" }, antigravity: { instance: "antigravity", model: "gemini-3.8-flash", week: "Gemini's week" } } as const;

suite("overrides, as people and coding agents meet them", () => {
  const serving = (work: (broam: Serving) => Promise<void>) => async (): Promise<void> => {
    const broam = await Serving.start();
    try {
      await work(broam);
    } finally {
      await broam.stop();
    }
  };

  for (const agent of AGENTS) {
    test(`a signed-in person overrides a held thread in ${agent}, and it goes on at once with a press-derived message`, Holding.withCommand(async (broam, desk) => {
      const { serving: srv } = broam;
      const { instance, model, week } = INSTANCE[agent];
      await broam.close();
      desk.open("held-1", agent);
      const refused = desk.send("held-1");
      assert.equal((await desk.over("held-1", refused)).failure?.class, "usage_limit");
      await broam.isHeld("held-1");

      // Thread details and turn.check report the same blockers as the hook and offer override amounts.
      const view = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "held-1" } });
      assert.equal(view.state, "held");
      assert.deepEqual(view.model, { "provider-instance": instance, model });
      assert.deepEqual(view.blocked!.override!.amounts, [1, 3, 5]);
      assert.equal(view.blocked!.override!["reserve-left"], 10);

      const checked = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "held-1" }, project: "shop", "provider-instance": instance, model });
      assert.deepEqual(checked.blocked!.reasons, view.blocked!.reasons);
      assert.deepEqual(checked.blocked!.reopens, view.blocked!.reopens);

      // Granting an override releases the held thread at once with a message (never resume) derived from the press ID.
      const pressId = randomUUID();
      const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "held-1" }, "provider-instance": instance, model, amount: 3 }, pressId);
      assert.equal(granted["undo-until"], null);
      assert.equal(granted.override.amount, 3);
      assert.equal(granted.override.state, "open");
      assert.equal(granted.override.by, "Ana Lee");
      assert.equal(granted.override.title, "held-1");

      await until(() => desk.runs("held-1").length === 2 && desk.story("held-1").at(-1) === "completed");
      assert.equal(desk.dispatched.length, 1);
      const [dispatched] = desk.dispatched;
      assert.equal(dispatched!.commandId, `broam:override:${pressId}:${refused}`);
      assert.equal(dispatched!.messageId, `broam:override:${pressId}:${refused}:message`);
      assert.equal(dispatched!.manualContinuationOfRunId, undefined, "an override always sends a message, even when native resume exists");
      assert.equal(dispatched!.text, "This thread had to wait for its budget, and a person lets it go on. Carry on with what you were asked to do.");
      const expectedNote = `A person lets this thread use 3% of ${week} in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough.`;
      // The hook of Broam's message brings the current amount, and each later hooked turn while active brings it too.
      assert.equal(desk.notes.get(desk.runs("held-1")[1]!.id), expectedNote);
      const next = desk.send("held-1");
      assert.equal((await desk.over("held-1", next)).status, "completed");
      assert.equal(desk.notes.get(next), expectedNote);
      assert.deepEqual(await broam.heldNames(), []);
      // Undo is refused; only withdrawal ends an override early.
      const undoRefused = await srv.asked("change.undo", { "change-id": randomUUID(), undo: pressId });
      assert.equal(undoRefused.refused!.code, "cannot-undo");
      assert.deepEqual(srv.said, []);
    }));

    test(`a draft override in ${agent} tells the agent in the hook note on its first turn and each hooked turn while active`, Holding.with(async (broam, desk) => {
      const { serving: srv } = broam;
      const { instance, model, week } = INSTANCE[agent];
      await broam.close();

      // Draft is unknown to thread view, checked by turn.check without recording anything.
      const missing = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: "draft-1" } });
      assert.equal(missing.refused!.code, "not-found");
      const beforeCheck = await srv.person("overview", {});
      const checkBlocked = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "draft-1" }, project: "shop", "provider-instance": instance, model });
      assert.ok(checkBlocked.blocked !== null && checkBlocked.blocked.reasons.length === 1);
      assert.equal(checkBlocked.blocked.override!["minutes-for-each-percent"], null);
      assert.deepEqual((await srv.person("overview", {})).overrides, beforeCheck.overrides, "turn.check records nothing");
      assert.equal((await srv.asked("thread", { thread: { workspace: srv.box.id, thread: "draft-1" } })).refused!.code, "not-found");

      // Grant a custom amount (or no-limit for antigravity) before the thread exists.
      const amount = agent === "antigravity" ? ("no-limit" as const) : 2.5;
      const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "draft-1" }, "provider-instance": instance, model, amount });
      assert.equal(granted.override.title, null, "draft has no title yet");
      assert.equal(granted.override.amount, amount);
      const checkFree = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "draft-1" }, project: "shop", "provider-instance": instance, model });
      assert.equal(checkFree.blocked, null);

      // First turn and second turn both receive the hook note while the override is active.
      desk.open("draft-1", agent);
      const first = desk.send("draft-1");
      assert.equal((await desk.over("draft-1", first)).status, "completed");
      const expected = amount === "no-limit"
        ? `A person lets this thread use ${week} without a limit until the reset.`
        : `A person lets this thread use 2.5% of ${week} in all, beyond its budget. About 2.5% of that is left. Stop at a good point if it is not enough.`;
      assert.equal(desk.notes.get(first), expected);

      const second = desk.send("draft-1");
      assert.equal((await desk.over("draft-1", second)).status, "completed");
      assert.equal(desk.notes.get(second), expected);

      // Once T3 Code reported the thread, overview shows its real title and budget.
      await until(async () => (await srv.person("overview", {})).overrides[0]?.title === "draft-1");
      const listed = (await srv.person("overview", {})).overrides;
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.budget.id, "storefront");
      assert.deepEqual(srv.said, []);
    }));

    test(`one grant releases a ${agent} thread again when a short limit holds and resets across a restart`, Holding.with(async (broam, desk) => {
      const { serving: srv } = broam;
      const { instance, model, week } = INSTANCE[agent];
      const weekResetsAt = srv.clock.now + 3 * DAY + 17;
      let lastReadAt = srv.clock.now - 30;
      const setShort = async (used: number, shortResetsAt: number): Promise<void> => {
        const at = Math.max(srv.clock.now - 5, lastReadAt + 1);
        lastReadAt = at;
        if (agent === "antigravity") srv.box.setLimits({ readAt: at, windows: [{ id: "gemini-5h", minutes: 5 * 60, used, resetsAt: shortResetsAt }, { id: "gemini-weekly", minutes: WEEK / MINUTE, used: 10, resetsAt: weekResetsAt }] });
        else srv.xolotl.reads.push({ at, provider: agent === "codex" ? "codex" : "claude", windows: [{ name: "5h", used, resetsAt: shortResetsAt, length: 5 * HOUR }, { name: "7d", used: 10, resetsAt: weekResetsAt, length: WEEK }] });
        await srv.broam.look();
      };
      await broam.close();
      desk.open("twice", agent);
      const firstHeld = desk.send("twice");
      assert.equal((await desk.over("twice", firstHeld)).failure?.class, "usage_limit");
      await broam.isHeld("twice");

      const pressId = randomUUID();
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "twice" }, "provider-instance": instance, model, amount: 3 }, pressId);
      await until(() => desk.runs("twice").length === 2 && desk.story("twice").at(-1) === "completed");
      assert.equal(desk.dispatched[0]!.commandId, `broam:override:${pressId}:${firstHeld}`);

      // Short limit fills to 100% (provider-limit) and holds the next prompt while the 3% weekly grant stays open.
      await setShort(100, srv.clock.now + HOUR);
      const secondHeld = desk.send("twice");
      assert.equal((await desk.over("twice", secondHeld)).failure?.class, "usage_limit");
      await broam.isHeld("twice");

      // Restart Broam between the two releases, then reset the short limit while the grant is still open: the thread goes on once with new IDs.
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await setShort(0, srv.clock.now + 5 * HOUR);
      await until(() => desk.runs("twice").length === 4 && desk.story("twice").at(-1) === "completed");
      assert.deepEqual(desk.story("twice"), ["refused", "completed", "refused", "completed"]);
      assert.deepEqual(desk.dispatched.map(({ commandId }) => commandId), [`broam:override:${pressId}:${firstHeld}`, `broam:override:${pressId}:${secondHeld}`]);
      const expectedNote = `A person lets this thread use 3% of ${week} in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough.`;
      assert.equal(desk.notes.get(desk.runs("twice")[1]!.id), expectedNote);
      assert.equal(desk.notes.get(desk.runs("twice")[3]!.id), expectedNote);
      assert.deepEqual(srv.said, []);
    }));
  }

  test("a parent thread's override releases held child threads without command ID collisions and covers new children", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await broam.close();
    desk.open("parent", "claude-code");
    desk.open("child-1", "claude-code", { parent: "parent" });
    desk.open("child-2", "claude-code", { parent: "parent" });
    const heldRuns: string[] = [];
    for (const id of ["child-1", "child-2"]) {
      const heldRun = desk.send(id);
      heldRuns.push(heldRun);
      assert.equal((await desk.over(id, heldRun)).failure?.class, "usage_limit");
      await broam.isHeld(id);
    }

    const pressId = randomUUID();
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "parent" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 }, pressId);
    await until(() => desk.runs("child-1").length === 2 && desk.runs("child-2").length === 2 && desk.story("child-1").at(-1) === "completed" && desk.story("child-2").at(-1) === "completed");
    assert.deepEqual(desk.dispatched.map(({ commandId }) => commandId).sort(), heldRuns.map((heldRun) => `broam:override:${pressId}:${heldRun}`).sort());

    // A third child started afterwards is admitted under the parent's override and gets the hook note.
    desk.open("child-3", "claude-code", { parent: "parent" });
    const run = desk.send("child-3");
    assert.equal((await desk.over("child-3", run)).status, "completed");
    assert.match(desk.notes.get(run)!, /5% of Claude's week/u);
  }));

  test("a repeated press counts once: concurrently, after a restart, and after withdrawal", serving(async (broam) => {
    await broam.thread("t1");
    await broam.work(MONDAY + HOUR, { t1: 1 });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });

    const pressId = randomUUID();
    const payload = { "change-id": pressId, thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 };
    // Two identical presses arriving at the same time return the same grant and create one override.
    const [first, second] = await Promise.all([broam.person("override.grant", payload), broam.person("override.grant", payload)]);
    assert.deepEqual(second, first);
    assert.equal((await broam.person("overview", {})).overrides.length, 1);

    // After a restart, the same press ID still returns the exact same grant.
    await broam.restart();
    const afterRestart = await broam.person("override.grant", payload);
    assert.deepEqual(afterRestart, first);
    assert.equal((await broam.person("overview", {})).overrides.length, 1);

    // After withdrawing the override, repeating the original grant press still returns the original grant and creates no second override.
    const withdrawId = randomUUID();
    const withdrawn = await broam.change("override.withdraw", { override: first.override.id }, withdrawId);
    assert.deepEqual(withdrawn, { "undo-until": null });
    assert.deepEqual(await broam.change("override.withdraw", { override: first.override.id }, withdrawId), { "undo-until": null }, "retrying withdrawal is idempotent");
    assert.equal((await broam.asked("override.withdraw", { "change-id": randomUUID(), override: first.override.id })).refused!.code, "not-found", "withdrawing again with a new press is refused");
    assert.deepEqual(await broam.person("override.grant", payload), first);
    const listed = (await broam.person("overview", {})).overrides;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.state, "withdrawn");
  }));

  test("what an override uses draws down the reserve, stacks, ends on use or reset, and stays out of ordinary use", serving(async (broam) => {
    await broam.thread("t1");
    await broam.thread("t2", { project: "docs" });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.change("budget.add", { budget: { name: "Docs", product: null, share: 30, covers: [{ kind: "project", workspace: broam.box.id, project: "docs" }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "docs", lends: false });
    await broam.change("lending.save", { budget: "unassigned", lends: false });

    // Storefront uses its 10% share and closes.
    await broam.work(MONDAY + 10 * HOUR, { t1: 1, t2: 0.5 });
    const blocked = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(blocked.blocked!.reasons[0]!.kind, "budget");
    assert.ok(blocked.blocked!.override!["minutes-for-each-percent"]! > 0);

    // Grant 1%, then stack another 3% on the same thread.
    const first = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    const second = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });

    // Use 2.5%: first override (1%) is used up, second override (3%) has 1.5% used and stays open.
    await broam.work(MONDAY + 12.5 * HOUR, { t1: 1 });
    const page = await broam.person("overview", {});
    assert.equal(page.division.reserve.pools[0]!.left, 7.5, "2.5% drawn from 10% reserve");
    assert.deepEqual(page.overrides.map(({ id, state, pools }) => [id, state, pools[0]!.used]), [
      [second.override.id, "open", 1.5],
      [first.override.id, "used", 1],
    ]);
    // Still unblocked because 1.5% of the second override remains.
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);

    // Use 2% more: second override exhausts its remaining 1.5% (total 4% drawn from reserve -> 6% reserve left), and thread is blocked again.
    await broam.work(MONDAY + 14.5 * HOUR, { t1: 1 });
    const after = await broam.person("overview", {});
    assert.equal(after.division.reserve.pools[0]!.left, 6);
    assert.deepEqual(after.overrides.map(({ id, state, pools }) => [id, state, pools[0]!.used]), [
      [second.override.id, "used", 3],
      [first.override.id, "used", 1],
    ]);
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked!.reasons[0]!.kind, "budget");

    // Thread view shows its own overrides newest first, thread usage (rounded integer reading of 19% divided 14.5/19.5 = 14.1%), and blocked state.
    const view = await broam.person("thread", { thread: { workspace: broam.box.id, thread: "t1" } });
    assert.equal(view.state, "blocked");
    assert.equal(view.overrides.length, 2);
    assert.equal(view.used[0]!.thread, 14.1);

    // At the reset, the week ends and overrides of the old week end too.
    broam.clock.now = MONDAY + WEEK;
    const atReset = await broam.person("overview", {});
    assert.deepEqual(atReset.overrides, []);
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);
  }));

  test("turn.check resolves a draft's project budget, refuses provider-limit and no-weekly-pool overrides, and records nothing", serving(async (broam) => {
    // Only project "shop" is covered by Storefront (0% share); workspace itself is uncovered (Unassigned has 90%).
    await broam.thread("existing", { project: "shop" });
    await broam.work(MONDAY + HOUR, { existing: 1 });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });

    const checkShop = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "brand-new-draft" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(checkShop.blocked!.reasons[0]!.kind, "budget");
    const checkOther = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "brand-new-draft" }, project: "other", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(checkOther.blocked, null, "another project falls into Unassigned which is open");
    // Unjoined workspace is never blocked by turn.check.
    const checkUnjoined = await broam.person("turn.check", { thread: { workspace: "unjoined-env", thread: "draft" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(checkUnjoined.blocked, null);

    // No weekly pool for Codex yet -> override.grant refused with no-weekly-pool.
    const noPool = await broam.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: broam.box.id, thread: "existing" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 3 });
    assert.equal(noPool.refused!.code, "no-weekly-pool");

    // Provider at 100% -> turn.check shows override: null, and override.grant refuses with provider-limit.
    broam.read(100, broam.clock.now);
    await broam.broam.look();
    const fullCheck = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "existing" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(fullCheck.blocked!.reasons[0]!.kind, "provider-limit");
    assert.equal(fullCheck.blocked!.override, null);
    const fullGrant = await broam.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: broam.box.id, thread: "existing" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    assert.equal(fullGrant.refused!.code, "provider-limit");
  }));

  test("no agent, job, trigger, plugin, hook token, tampered or replayed call, or another server can grant an override", serving(async (broam) => {
    await broam.thread("t1");
    await broam.work(MONDAY + HOUR, { t1: 1 });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });

    const payload = { "change-id": randomUUID(), thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 };
    const callPeople = async (init: RequestInit, path = "/v1/people"): Promise<{ readonly status: number; readonly body: PeopleAnswer }> => {
      const response = await fetch(`${broam.broam.url}${path}`, init);
      return { status: response.status, body: (await response.json()) as PeopleAnswer };
    };
    const refused = async (init: RequestInit, expectedCode: string, path = "/v1/people"): Promise<void> => {
      const { status, body } = await callPeople(init, path);
      assert.equal(status, 200, `people calls always answer 200: ${JSON.stringify(body)}`);
      assert.ok("refused" in body, `expected refusal ${expectedCode}, got ${JSON.stringify(body)}`);
      assert.equal(body.refused.code, expectedCode);
    };

    // 1. Workspace / hook bearer token on /v1/people and / cannot grant an override.
    for (const path of ["/v1/people", "/"]) {
      await refused({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${broam.token}` }, body: JSON.stringify({ action: "override.grant", payload }) }, "unknown-kiroshi", path);
    }
    // 2. Automation interface has no override endpoint at all.
    const autoOverride = await fetch(`${broam.broam.url}/v1/overrides`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${broam.token}` }, body: JSON.stringify(payload) });
    assert.equal(autoOverride.status, 404);

    // 3. Another Kiroshi (untrusted signing key) and unsigned call.
    const rogue = new KiroshiStandIn();
    await rogue.start();
    try {
      await refused(rogue.signed("override.grant", payload), "unknown-kiroshi");
    } finally {
      await rogue.stop();
    }
    await refused({ method: "POST", headers: { "content-type": "application/json" }, body: broam.kiroshi.signed("override.grant", payload).body }, "unknown-kiroshi");

    // 4. Tampered signed call (changed amount or thread).
    const valid = broam.kiroshi.signed("override.grant", payload);
    await refused({ ...valid, body: valid.body.replace('"amount":3', '"amount":99') }, "unknown-kiroshi");
    await refused({ ...valid, body: valid.body.replace('"t1"', '"t2"') }, "unknown-kiroshi");

    // 5. Wrong plugin or connection.
    const baseCaller = (JSON.parse(valid.body) as { caller: Record<string, unknown> }).caller;
    await refused(broam.kiroshi.signed("override.grant", payload, { connection: "other.plugin.service" }), "other-caller");
    await refused(broam.kiroshi.signed("override.grant", payload, { caller: { ...baseCaller, pluginId: "other.plugin" } }), "other-caller");

    // 6. Agent, job, trigger origins, and non-controller places (e.g. plugin running on server or desktop).
    for (const origin of ["agent", "job", "trigger"]) {
      await refused(broam.kiroshi.signed("override.grant", payload, { caller: { ...baseCaller, origin } }), "not-a-person");
    }
    for (const place of ["server", "desktop", "workspace"]) {
      await refused(broam.kiroshi.signed("override.grant", payload, { caller: { ...baseCaller, place } }), "not-a-person");
    }

    // 7. Replayed call outside the 1-minute signing window.
    await refused(broam.kiroshi.signed("override.grant", payload, { sentAt: new Date(Date.now() - 61_000).toISOString() }), "wrong-time");
    await refused(broam.kiroshi.signed("override.grant", payload, { sentAt: new Date(Date.now() + 61_000).toISOString() }), "wrong-time");

    // 8. Missing or null amount grants nothing ("no-limit" is a word, never null).
    for (const badAmount of [null, 0, -1, 101, "unlimited", undefined]) {
      const badPayload = { ...payload, "change-id": randomUUID(), ...(badAmount === undefined ? {} : { amount: badAmount }) };
      if (badAmount === undefined) delete (badPayload as Record<string, unknown>)["amount"];
      await refused(broam.kiroshi.signed("override.grant", badPayload), "invalid-call");
    }

    // 9. Call for an unjoined server's thread is refused with not-found.
    await refused(broam.kiroshi.signed("override.grant", { ...payload, "change-id": randomUUID(), thread: { workspace: "other-server", thread: "t1" } }), "not-found");

    // 10. Nothing above created any override.
    assert.deepEqual((await broam.person("overview", {})).overrides, []);

    // 11. A person with no display name is recorded by their sign-in subject.
    const nameless = broam.kiroshi.signed("override.grant", { ...payload, "change-id": randomUUID() }, { caller: { ...baseCaller, user: { issuer: "https://id.example.com", subject: "sub-99", name: null } } });
    const ok = await callPeople(nameless);
    assert.ok("result" in ok.body);
    assert.equal((ok.body.result as unknown as OverrideGranted).override.by, "sub-99");
  }));

  test("an override for one server's thread does not cover another server's thread of the same ID, and withdrawal holds Codex again", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    const { box: box2, desk: desk2 } = await broam.another("second-box");
    await broam.close();
    desk.open("same-id", "codex");
    desk2.open("same-id", "codex");
    assert.equal((await desk.over("same-id", desk.send("same-id"))).failure?.class, "usage_limit");
    assert.equal((await desk2.over("same-id", desk2.send("same-id"))).failure?.class, "usage_limit");
    await broam.isHeld("same-id");

    // Grant override only for first workspace's "same-id".
    const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "same-id" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 3 });
    await until(() => desk.runs("same-id").length === 2 && desk.story("same-id").at(-1) === "completed");
    // Second workspace's "same-id" stays held and blocked!
    const otherCheck = await srv.person("turn.check", { thread: { workspace: box2.id, thread: "same-id" }, project: "shop", "provider-instance": "codex", model: "gpt-6.2-sol" });
    assert.ok(otherCheck.blocked !== null);
    assert.equal(desk2.runs("same-id").length, 1);

    // Withdrawing the override puts the idle Codex conversation back on hold.
    await srv.change("override.withdraw", { override: granted.override.id });
    await until(() => broam.isOnHold("same-id", "codex"));
    const nextCheck: TurnCheck = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "same-id" }, project: "shop", "provider-instance": "codex", model: "gpt-6.2-sol" });
    assert.ok(nextCheck.blocked !== null);
    const view: ThreadView = await srv.person("thread", { thread: { workspace: srv.box.id, thread: "same-id" } });
    assert.equal(view.overrides[0]!.state, "withdrawn");
  }));

  /** Four days in which a thread of the workspace used 30% of Claude's week. */
  const fourDays = ({ xolotl: { reads, log }, clock, box }: Serving): void => {
    const { now } = clock;
    const { resetsAt, ...window } = reads.shift()!.windows[0]!;
    const began = resetsAt! - WEEK;
    const hours = Math.floor((now - began) / HOUR) - 1;
    for (let hour = 0; hour < hours; hour++) {
      reads.push({ at: began + hour * HOUR + MINUTE, provider: "claude", windows: [{ ...window, used: Math.floor((30 * hour) / hours), resetsAt }] });
      log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: 1 });
    }
    reads.push({ at: now - 30, provider: "claude", windows: [{ ...window, used: 30, resetsAt }] });
    box.setThread({ id: "old", project: "shop", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
  };

  test("turn.check uses live loan claims, matching the hook", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).division.budgets[0]!.pools[0]!.own.used > 28));
    // Docs keeps its share; Unassigned has 10% and lends ~3.2%, minus what Storefront borrowed above 28%, leaving >1% open for a few claims of 0.5%.
    await srv.change("budget.add", { budget: { name: "Docs", product: null, share: 52, covers: [] } satisfies NewBudget });
    await srv.change("lending.save", { budget: "docs", lends: false });
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 28 }] });
    const open = (await srv.person("overview", {})).division.budgets.find(({ id }) => id === "storefront")!.pools[0]!.own.loan!["open-now"];
    assert.ok(open >= 1 && open < 3.5, `expected open loan room between 1% and 3.5%, got ${open}`);

    // Before claims exhaust the room, turn.check says a new thread can go.
    assert.equal((await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "borrower-last" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);

    // Concurrent runs claim 0.5% each until the loan room is exhausted; turn.check for borrower-last now says blocked, matching the hook!
    const needed = Math.ceil(open / 0.5);
    const runs: [string, string][] = [];
    for (let index = 1; index <= needed; index++) {
      const id = `borrower-${index}`;
      desk.open(id, "claude-code");
      const run = desk.send(id, { requests: [20, 20], tool: 2000 });
      runs.push([id, run]);
      await until(() => desk.run(id, run).hasWorked === true);
    }
    const checkDuring = await srv.person("turn.check", { thread: { workspace: srv.box.id, thread: "borrower-last" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.equal(checkDuring.blocked!.reasons[0]!.kind, "budget", "live claims block borrower-last in turn.check");
    desk.open("borrower-last", "claude-code");
    const refused = desk.send("borrower-last");
    assert.equal((await desk.over("borrower-last", refused)).failure?.class, "usage_limit", "hook agrees with turn.check and refuses borrower-last");
    for (const [id, run] of runs) await desk.over(id, run);
  }, fourDays));

  test("real hook end-to-end: first turn, held turn, Codex continuation without a hook, override, and the turn that continues", Holding.withCommand(async (broam, desk) => {
    const { serving: srv } = broam;
    // First turn goes ahead while budget is open.
    desk.open("flow", "codex");
    const first = desk.send("flow");
    assert.equal((await desk.over("flow", first)).status, "completed");

    // Budget closes: next turn is held.
    await broam.close();
    const second = desk.send("flow");
    assert.equal((await desk.over("flow", second)).failure?.class, "usage_limit");
    await broam.isHeld("flow");

    // A continuation in Codex runs no hook, and is still refused by the hold in Xolotl.
    const hooksBeforeResume = desk.hooks.filter((one) => one === "begin flow").length;
    const resumed = desk.resume("flow");
    assert.equal((await desk.over("flow", resumed)).failure?.class, "usage_limit");
    assert.equal(desk.hooks.filter((one) => one === "begin flow").length, hooksBeforeResume, "Codex continuation ran no hook");
    await broam.isHeld("flow");

    // Person grants an override: thread continues at once with an amount-free message whose hook brings the amount.
    const pressId = randomUUID();
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "flow" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 1 }, pressId);
    await until(() => desk.runs("flow").length === 4 && desk.story("flow").at(-1) === "completed");
    assert.deepEqual(desk.story("flow"), ["completed", "refused", "refused", "completed"]);
    assert.equal(desk.dispatched.at(-1)!.commandId, `broam:override:${pressId}:${resumed}`);
    assert.equal(desk.dispatched.at(-1)!.text, "This thread had to wait for its budget, and a person lets it go on. Carry on with what you were asked to do.");
    assert.equal(desk.notes.get(desk.runs("flow")[3]!.id), "A person lets this thread use 1% of Codex's week in all, beyond its budget. About 1% of that is left. Stop at a good point if it is not enough.");
    assert.deepEqual(srv.said, []);
  }));

  test("an override passes a short pool at 96%, and never passes a short pool at 100%", serving(async (broam) => {
    await broam.thread("t1");
    const shortResets = MONDAY + 5 * HOUR;
    const readShort = (used: number, at: number): void => {
      broam.clock.now = at;
      broam.xolotl.reads.push({ at, provider: "claude", windows: [{ name: "5h", used, resetsAt: shortResets, length: 5 * HOUR }, { name: "7d", used: 10, resetsAt: MONDAY + WEEK, length: WEEK }] });
    };
    readShort(96, MONDAY + MINUTE);
    await broam.broam.look();
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 50, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });

    const blocked96 = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.deepEqual(blocked96.blocked!.reasons.map(({ kind }) => kind), ["short-pool"]);
    assert.ok(blocked96.blocked!.override !== null);

    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);

    // At 100%, the short pool's own provider limit blocks even with the override, and override.grant is refused.
    readShort(100, MONDAY + 2 * MINUTE);
    await broam.broam.look();
    const blocked100 = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.deepEqual(blocked100.blocked!.reasons.map(({ kind }) => kind), ["provider-limit"]);
    assert.equal(blocked100.blocked!.override, null);
    assert.equal((await broam.asked("override.grant", { "change-id": randomUUID(), thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 })).refused!.code, "provider-limit");
  }));

  test("an override on two weekly pools keeps the first pool's recorded usage visible past reset, before and after settlement", serving(async (broam) => {
    await broam.thread("t1", { model: { instance: "claudeAgent", model: "claude-fable-5-2" } });
    const firstReset = MONDAY + 2 * DAY;
    const secondReset = MONDAY + WEEK;
    const readBoth = (mainUsed: number, fableUsed: number, at: number, mainReset = firstReset): void => {
      broam.xolotl.reads.push({ at, provider: "claude", windows: [{ name: "7d", used: mainUsed, resetsAt: mainReset, length: WEEK }, { name: "7d-fable", used: fableUsed, resetsAt: secondReset, length: WEEK }] });
    };
    // Initial interval so both pools are read and t1's conversation is linked to t1.
    broam.xolotl.log.push({ at: MONDAY + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 100 });
    readBoth(20, 20, MONDAY + INTERVAL - MINUTE);
    broam.clock.now = MONDAY + INTERVAL;
    await until(async () => (await broam.broam.look(), (await broam.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });

    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-fable-5-2", amount: 10 });
    assert.equal(granted.override.pools.length, 2);

    // Spend on both pools in the next interval under the override.
    broam.xolotl.log.push({ at: MONDAY + INTERVAL + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 20 });
    readBoth(24, 24, MONDAY + 2 * INTERVAL - MINUTE);
    broam.clock.now = MONDAY + 2 * INTERVAL;
    await broam.broam.look();

    const openOv = (await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)!;
    assert.equal(openOv.state, "open");
    const usedBeforeReset = openOv.pools.find(({ pool }) => pool.id === "claude/7d")!.used;
    assert.ok(usedBeforeReset > 0, `expected positive used on claude/7d before reset, got ${usedBeforeReset}`);

    // First pool passes its reset with no new reading yet (past reset, not settled); second pool is still open.
    broam.clock.now = firstReset + MINUTE;
    const pastResetOv = (await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)!;
    assert.equal(pastResetOv.state, "open", "override stays open on the second pool");
    assert.equal(pastResetOv.pools.find(({ pool }) => pool.id === "claude/7d")!.used, usedBeforeReset, "first pool keeps its recorded usage between reset and settlement");
    const pastResetThread = await broam.person("thread", { thread: { workspace: broam.box.id, thread: "t1" } });
    assert.equal(pastResetThread.overrides[0]!.pools.find(({ pool }) => pool.id === "claude/7d")!.used, usedBeforeReset);

    // A new reading settles the first pool: its recorded usage still stays the same.
    readBoth(1, 25, firstReset + INTERVAL - MINUTE, firstReset + WEEK);
    broam.clock.now = firstReset + INTERVAL;
    await broam.broam.look();
    const settledOv = (await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)!;
    assert.equal(settledOv.state, "open");
    assert.equal(settledOv.pools.find(({ pool }) => pool.id === "claude/7d")!.used, usedBeforeReset, "first pool keeps its recorded usage after settlement");
  }));

  test("amount accepts whole tenths from 0.1 to 100 or no-limit, refuses anything else as invalid-call, and names the granted amount verbatim", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await broam.close();
    const call = async (amount: unknown): Promise<{ readonly result?: unknown; readonly refused?: { readonly code: string } }> => {
      const response = await fetch(`${srv.broam.url}/v1/people`, srv.kiroshi.signed("override.grant", { "change-id": randomUUID(), thread: { workspace: srv.box.id, thread: "draft-amt" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount }));
      assert.equal(response.status, 200);
      return (await response.json()) as { readonly result?: unknown; readonly refused?: { readonly code: string } };
    };
    for (const bad of [0, -1, 0.004, 0.05, 0.15, 1.25, 100.1, null, "1"]) {
      assert.equal((await call(bad)).refused?.code, "invalid-call", `amount ${JSON.stringify(bad)} must be refused as invalid-call`);
    }
    const granted = await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "draft-amt" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 0.3 });
    assert.equal(granted.override.amount, 0.3);
    desk.open("draft-amt", "claude-code");
    const run = desk.send("draft-amt");
    assert.equal((await desk.over("draft-amt", run)).status, "completed");
    assert.deepEqual([...desk.notes.values()], ["A person lets this thread use 0.3% of Claude's week in all, beyond its budget. About 0.3% of that is left. Stop at a good point if it is not enough."]);
  }));

  test("hook notes stay current across top-ups while queued or between turns, lost hook replies, and native Codex continuations", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await broam.close();

    // 1. Held Claude thread gets 3%; while Broam's queued message waits, a 5% top-up arrives -> its hook brings 8%, and a 2% top-up before the next turn brings 10%.
    desk.open("topup", "claude-code");
    const held = desk.send("topup");
    assert.equal((await desk.over("topup", held)).failure?.class, "usage_limit");
    await broam.isHeld("topup");

    const queued = Promise.withResolvers<void>();
    const releaseRun = Promise.withResolvers<void>();
    const origDispatch = srv.box.onDispatch;
    let intercepted = false;
    srv.box.onDispatch = (command) => {
      if (command.threadId === "topup" && !intercepted) {
        intercepted = true;
        queued.resolve();
        void releaseRun.promise.then(() => origDispatch(command));
        return null;
      }
      return origDispatch(command);
    };
    try {
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "topup" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
      await queued.promise;
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "topup" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 });
      releaseRun.resolve();
      await until(() => desk.runs("topup").length === 2 && desk.story("topup").at(-1) === "completed");
    } finally {
      srv.box.onDispatch = origDispatch;
    }
    assert.equal(desk.dispatched.find((d) => d.threadId === "topup")!.text, "This thread had to wait for its budget, and a person lets it go on. Carry on with what you were asked to do.");
    assert.equal(desk.notes.get(desk.runs("topup")[1]!.id), "A person lets this thread use 8% of Claude's week in all, beyond its budget. About 8% of that is left. Stop at a good point if it is not enough.");

    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "topup" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2 });
    const afterTopup = desk.send("topup");
    assert.equal((await desk.over("topup", afterTopup)).status, "completed");
    assert.equal(desk.notes.get(afterTopup), "A person lets this thread use 10% of Claude's week in all, beyond its budget. About 10% of that is left. Stop at a good point if it is not enough.");

    // 2. A hook reply is lost in flight after Broam generated the note -> the next hooked turn still receives the current note.
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "lost-hook" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    desk.open("lost-hook", "claude-code");
    const dropped = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const upstream = await fetch(`${srv.broam.url}${req.url}`, { method: req.method ?? "POST", headers: { "content-type": "application/json", authorization: req.headers.authorization ?? "" }, body: Buffer.concat(chunks) });
      assert.match(await upstream.text(), /3% of Claude's week/u, "Broam generated the note before the reply was dropped");
      res.destroy();
    });
    await new Promise<void>((resolve) => dropped.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = dropped.address() as AddressInfo;
      await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` },
        body: JSON.stringify({ "coding-agent": "claude-code", thread: "lost-hook", conversation: "conv-lost", model: "claude-opus-5-6", "waits-for": 1500 }),
      }));
    } finally {
      dropped.close();
    }
    const nextAfterLoss = desk.send("lost-hook");
    assert.equal((await desk.over("lost-hook", nextAfterLoss)).status, "completed");
    assert.equal(desk.notes.get(nextAfterLoss), "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough.");

    // 3. Held Codex thread: native Codex Continue (no hook) runs after 0.1% is granted -> the next hooked Codex turn receives the 0.1% note.
    desk.open("codex-race", "codex");
    const codexHeld = desk.send("codex-race");
    assert.equal((await desk.over("codex-race", codexHeld)).failure?.class, "usage_limit");
    await broam.isHeld("codex-race");
    const origDispatch2 = srv.box.onDispatch;
    srv.box.onDispatch = (command) => (command.threadId === "codex-race" ? "busy" : origDispatch2(command));
    try {
      await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "codex-race" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 0.1 });
      await until(() => srv.xolotl.holds.held.length === 0);
      const continued = desk.resume("codex-race");
      assert.equal((await desk.over("codex-race", continued)).status, "completed");
      assert.equal(desk.notes.get(continued), undefined, "native Continue ran without a hook");
    } finally {
      srv.box.onDispatch = origDispatch2;
    }
    const nextCodex = desk.send("codex-race");
    assert.equal((await desk.over("codex-race", nextCodex)).status, "completed");
    assert.equal(desk.notes.get(nextCodex), "A person lets this thread use 0.1% of Codex's week in all, beyond its budget. About 0.1% of that is left. Stop at a good point if it is not enough.");

    // 4. Codex thread with an open weekly grant hits a full 5h short pool, compacts before its hook so Xolotl returns busy -> admitted turn still gets the override note.
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "codex-busy" }, "provider-instance": "codex", model: "gpt-6.2-sol", amount: 3 });
    srv.xolotl.reads.push({ at: srv.clock.now, provider: "codex", windows: [{ name: "5h", used: 100, resetsAt: srv.clock.now + HOUR, length: 5 * HOUR }, { name: "7d", used: 10, resetsAt: srv.clock.now + 3 * DAY, length: WEEK }] });
    await srv.broam.look();
    desk.open("codex-busy", "codex");
    const compacted = desk.send("codex-busy", { compacts: true });
    assert.equal((await desk.over("codex-busy", compacted)).status, "completed");
    assert.equal(desk.notes.get(compacted), "A person lets this thread use 3% of Codex's week in all, beyond its budget. About 3% of that is left. Stop at a good point if it is not enough.");
  }));

  test("hook, turn.check, and thread agree on the 10-minute freshness deadline: all block just before and admit just after while showing the figure age", serving(async (broam) => {
    await broam.thread("t1");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    await broam.work(MONDAY + 10 * HOUR, { t1: 1.2 });
    const freshAt = broam.clock.now;

    const askHook = async (conversation: string): Promise<{ readonly action: string }> => {
      const response = await fetch(`${broam.broam.url}/v1/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${broam.token}` },
        body: JSON.stringify({ "coding-agent": "claude-code", thread: "t1", conversation, model: "claude-opus-5-6", "waits-for": 1500 }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { readonly action: string };
    };
    const checkTurn = () =>
      broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    const readThread = () => broam.person("thread", { thread: { workspace: broam.box.id, thread: "t1" } });

    // Just before 10 minutes (9m59s): hook places a hold, and turn.check and thread both report the budget blocker.
    broam.clock.now = freshAt + 10 * MINUTE - 1;
    const beforeCheck = await checkTurn();
    const beforeThread = await readThread();
    assert.equal(beforeCheck.blocked?.reasons[0]?.kind, "budget", "turn.check blocks just before 10 minutes");
    assert.equal(beforeThread.state, "blocked", "thread blocks just before 10 minutes");
    assert.equal(beforeThread.blocked?.reasons[0]?.kind, "budget");
    await askHook("conv-before");
    assert.ok(broam.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-before")), "hook places a hold just before 10 minutes");

    // Just at/after 10 minutes (10m00s and 11m): hook places no hold, and turn.check and thread say nothing blocks while keeping the stale read-at timestamp.
    for (const age of [10 * MINUTE, 11 * MINUTE]) {
      broam.clock.now = freshAt + age;
      const afterCheck = await checkTurn();
      const afterThread = await readThread();
      assert.equal(afterCheck.blocked, null, `turn.check does not block at ${age}s`);
      assert.equal(afterCheck["read-at"], beforeCheck["read-at"], "turn.check keeps the figure age");
      assert.equal(afterThread.state, "free", `thread is free at ${age}s`);
      assert.equal(afterThread.blocked, null);
      assert.equal(afterThread.used[0]!["read-at"], beforeThread.used[0]!["read-at"], "thread keeps the figure age");
      const conv = `conv-after-${age}`;
      assert.deepEqual(await askHook(conv), { action: "begin" });
      assert.equal(broam.xolotl.holds.held.includes(sessionDigest("claude-code", conv)), false, `hook places no hold at ${age}s`);
    }
  }));

  test("an early reset on one pool moves later intervals to the next week and ends the override there while keeping it open on the other pool", serving(async (broam) => {
    await broam.thread("t1", { model: { instance: "claudeAgent", model: "claude-fable-5-2" } });
    const scheduledReset = MONDAY + WEEK;
    const readBoth = (mainUsed: number, fableUsed: number, at: number, mainReset = scheduledReset): void => {
      broam.xolotl.reads.push({ at, provider: "claude", windows: [{ name: "7d", used: mainUsed, resetsAt: mainReset, length: WEEK }, { name: "7d-fable", used: fableUsed, resetsAt: scheduledReset, length: WEEK }] });
    };
    // Initial interval so both pools are read and t1's conversation is linked.
    broam.xolotl.log.push({ at: MONDAY + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 100 });
    readBoth(20, 20, MONDAY + INTERVAL - MINUTE);
    broam.clock.now = MONDAY + INTERVAL;
    await until(async () => (await broam.broam.look(), (await broam.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });

    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-fable-5-2", amount: 20 });
    // Interval 1 under the override: both pools read and count it.
    broam.xolotl.log.push({ at: MONDAY + INTERVAL + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 10 });
    readBoth(22, 22, MONDAY + 2 * INTERVAL - MINUTE);
    broam.clock.now = MONDAY + 2 * INTERVAL;
    await broam.broam.look();

    // Interval 2: claude/7d is silent (no reading), so Broam carries forward and counts interval 2 under the override in the old week.
    broam.xolotl.log.push({ at: MONDAY + 2 * INTERVAL + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 20 });
    broam.xolotl.reads.push({ at: MONDAY + 3 * INTERVAL - MINUTE, provider: "claude", windows: [{ name: "7d-fable", used: 26, resetsAt: scheduledReset, length: WEEK }] });
    broam.clock.now = MONDAY + 3 * INTERVAL;
    await broam.broam.look();
    const usedBeforeMove = (await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)!.pools.find(({ pool }) => pool.id === "claude/7d")!.used;

    // Interval 3: a reading reveals claude/7d reset early at MONDAY + 2*INTERVAL, moving interval 2 into the new week, and Storefront spends >10% in the new week of claude/7d.
    const earlyReset = MONDAY + 2 * INTERVAL;
    broam.xolotl.log.push({ at: MONDAY + 3 * INTERVAL + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 20 });
    readBoth(4, 28, MONDAY + 4 * INTERVAL - MINUTE, earlyReset + WEEK);
    broam.clock.now = MONDAY + 4 * INTERVAL;
    await broam.broam.look();
    broam.xolotl.log.push({ at: MONDAY + 4 * INTERVAL + 60, client: "agents/build-box", session: sessionDigest("claude-code", "t1"), model: "claude-fable-5-2", price: 60 });
    readBoth(16, 34, MONDAY + 5 * INTERVAL - MINUTE, earlyReset + WEEK);
    broam.clock.now = MONDAY + 5 * INTERVAL;
    await broam.broam.look();

    // Interval 2 moved out of claude/7d's old week so the override's used on claude/7d decreased, and the override is ended on claude/7d (blocks as before) while still covering claude/7d-fable.
    const ov = (await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)!;
    assert.equal(ov.state, "open", "override remains open on claude/7d-fable");
    const usedAfterMove = ov.pools.find(({ pool }) => pool.id === "claude/7d")!.used;
    assert.ok(usedAfterMove < usedBeforeMove, `expected claude/7d used to drop after interval moved to next week (${usedAfterMove} < ${usedBeforeMove})`);
    const checkMainOnly = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" });
    assert.deepEqual(checkMainOnly.blocked?.reasons.map(({ kind, pool }) => [kind, pool]), [["budget", "claude/7d"]], "ended override on claude/7d gives nothing and blocks as before");
    const checkBoth = await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "t1" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-fable-5-2" });
    assert.deepEqual(checkBoth.blocked?.reasons.map(({ kind, pool }) => [kind, pool]), [["budget", "claude/7d"]], "claude/7d-fable stays covered by the override while claude/7d blocks");
  }));

  test("a used-up or withdrawn override is no longer named in the hook note, and differing per-pool grants name each pool separately", serving(async (broam) => {
    await broam.thread("t1");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    await broam.work(MONDAY + 10 * HOUR, { t1: 1 });

    const askHook = async (thread: string, model = "claude-opus-5-6"): Promise<{ readonly action: string; readonly note?: string }> => {
      const response = await fetch(`${broam.broam.url}/v1/turns`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${broam.token}` },
        body: JSON.stringify({ "coding-agent": "claude-code", thread, conversation: `conv-${randomUUID()}`, model, "waits-for": 1500 }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { readonly action: string; readonly note?: string };
    };

    // Stacked 1% + 3% -> note says 4% total, about 4% left.
    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    const second = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "t1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    assert.deepEqual(await askHook("t1"), { action: "begin", note: "A person lets this thread use 4% of Claude's week in all, beyond its budget. About 4% of that is left. Stop at a good point if it is not enough." });

    // Spend 1.5%: the 1% override is used up and drops out; the 3% override has 2.5% left.
    await broam.work(MONDAY + 11.5 * HOUR, { t1: 1 });
    assert.deepEqual(await askHook("t1"), { action: "begin", note: "A person lets this thread use 3% of Claude's week in all, beyond its budget. About 2.5% of that is left. Stop at a good point if it is not enough." });

    // Withdraw the remaining override and reopen the budget: with no override in force, there is no note.
    await broam.change("override.withdraw", { override: second.override.id });
    await broam.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 50 }] });
    assert.deepEqual(await askHook("t1"), { action: "begin" });

    // Differing per-pool grants name each pool's total and remaining amount separately.
    const resetsAt = broam.clock.now + 3 * DAY;
    broam.xolotl.reads.push({ at: broam.clock.now, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }, { name: "7d-fable", used: 20, resetsAt, length: WEEK }] });
    await broam.broam.look();
    await broam.thread("draft-pools", { model: { instance: "claudeAgent", model: "claude-fable-5-2" } });
    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "draft-pools" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2 });
    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "draft-pools" }, "provider-instance": "claudeAgent", model: "claude-fable-5-2", amount: 3 });
    assert.deepEqual(await askHook("draft-pools", "claude-fable-5-2"), { action: "begin", note: "A person lets this thread use 5% of Claude's week and 3% of Claude Fable's week in all, beyond its budget. About 5% of Claude's week and 3% of Claude Fable's week is left. Stop at a good point if it is not enough." });
  }));
});
