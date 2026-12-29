import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AdmittedDelegation, AdmittedStart, ErrorAnswer, StartAnswer, StartRequest, WaitingStart } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const CLAUDE_MODEL = { "provider-instance": "claudeAgent", model: "claude-opus-5-6" } as const;
const FABLE_MODEL = { "provider-instance": "claudeAgent", model: "claude-fable-5-1" } as const;
const CODEX_MODEL = { "provider-instance": "codex", model: "gpt-6.2-sol" } as const;
const ANTI_MODEL = { "provider-instance": "antigravity", model: "gemini-3.8-flash" } as const;

const delegatedThreadId = (requestId: string, namespace = "ns-1"): string => {
  const commandId = `command:mcp:${encodeURIComponent(namespace)}:delegate-task:${encodeURIComponent(requestId)}`;
  return `thread:delegated-task:${encodeURIComponent(commandId)}`;
};

/** Sets up Claude (7d + optional 7d-fable) and Codex (7d) readings on a manual-clock `Serving` starting at `MONDAY`. */
function setupManualPools(srv: Serving, options: { readonly claudeUsed?: number; readonly fableUsed?: number; readonly codexUsed?: number; readonly claudeShort?: number; readonly at?: Seconds } = {}): void {
  const at = options.at ?? MONDAY + 3 * DAY;
  const resetsAt = MONDAY + WEEK;
  srv.clock.now = at;
  srv.xolotl.availableFrom = MONDAY;
  srv.xolotl.reads.push({
    at: at - 60,
    provider: "claude",
    windows: [
      { name: "7d", used: options.claudeUsed ?? 0, resetsAt, length: WEEK },
      ...(options.fableUsed === undefined ? [] : [{ name: "7d-fable", used: options.fableUsed, resetsAt, length: WEEK }]),
      ...(options.claudeShort === undefined ? [] : [{ name: "5h", used: options.claudeShort, resetsAt: at + 2 * HOUR, length: 5 * HOUR }]),
    ],
  });
  srv.xolotl.reads.push({
    at: at - 60,
    provider: "codex",
    windows: [{ name: "7d", used: options.codexUsed ?? 0, resetsAt, length: WEEK }],
  });
}

/** Logs measured work on a manual-clock `Serving` so budgets have exact ordinary use and learned workPerPercent = 10. */
async function workOn(
  srv: Serving,
  provider: "claude" | "codex",
  from: Seconds,
  to: Seconds,
  entries: readonly { readonly thread: string; readonly percent: number; readonly model?: string; readonly client?: string }[],
  totalUsed: number,
  extraWindows: readonly { readonly name: string; readonly used: number; readonly resetsAt: Seconds; readonly length: Seconds }[] = [],
): Promise<void> {
  const resetsAt = MONDAY + WEEK;
  const count = Math.max(1, Math.floor((to - from) / INTERVAL));
  const agent = provider === "claude" ? "claude-code" : "codex";
  const prevRead = srv.xolotl.reads.findLast((one) => one.provider === provider)?.windows.find((w) => w.name === "7d")?.used ?? 0;
  for (let i = 0; i < count; i++) {
    const start = from + i * INTERVAL;
    for (const entry of entries) {
      srv.xolotl.log.push({
        at: start + 10,
        client: entry.client ?? "agents/build-box",
        provider,
        session: sessionDigest(agent, entry.thread),
        model: entry.model ?? (provider === "claude" ? "claude-opus-5-6" : "gpt-6.2-sol"),
        price: (entry.percent / count) * 10,
      });
    }
    const stepUsed = Math.floor(prevRead + ((totalUsed - prevRead) * (i + 1)) / count + 1e-9);
    srv.xolotl.reads.push({
      at: start + INTERVAL - MINUTE,
      provider,
      windows: [{ name: "7d", used: stepUsed, resetsAt, length: WEEK }, ...extraWindows],
    });
  }
  srv.clock.now = to;
  await srv.broam.look();
  await until(async () => (await srv.broam.look(), (await srv.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
}

const askStart = (srv: Serving, body: StartRequest, token = srv.token): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("POST", "/v1/starts", body, {}, 200, token);

const readStart = (srv: Serving, id: string, wait?: number, token = srv.token): Promise<StartAnswer> =>
  srv.automation<StartAnswer>("GET", "/v1/starts/{start}", undefined, { start: id }, 200, token, wait === undefined ? "" : `?wait=${wait}`);

const deleteStart = (srv: Serving, id: string, token = srv.token): Promise<void> =>
  srv.automation<void>("DELETE", "/v1/starts/{start}", undefined, { start: id }, 204, token);

suite("automated work asks before it starts (/v1/starts)", () => {
  test("idempotency by (workspace, request-id), workspace isolation, validation, unknown instances, and missing catalog guard", async () => {
    const catalogGate = Promise.withResolvers<void>();
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one);
      one.box.onSubscribeConfig = () => catalogGate.promise;
    });
    const box2 = await new T3CodeStandIn("docs-box").start();
    try {
      await srv.broam.look();

      // Before the T3 Code provider catalog arrives (hasCatalog === false), Broam must NOT falsely return 422 unknown-provider-instance.
      const beforeCatalog = (await askStart(srv, {
        "request-id": "early-1",
        owner: "storefront",
        "work-type": "building",
        models: [CODEX_MODEL],
      })) as AdmittedStart;
      assert.equal(beforeCatalog.status, "admitted");
      assert.equal(beforeCatalog.dispatch, "caller");
      assert.equal(beforeCatalog["thread-id"], `broam-${beforeCatalog.start.slice("start-".length)}`);
      assert.equal(beforeCatalog["command-id"], `broam-${beforeCatalog.start.slice("start-".length)}-command`);
      assert.equal(beforeCatalog["message-id"], `broam-${beforeCatalog.start.slice("start-".length)}-message`);

      // Release the provider catalog and wait for Broam to receive it.
      catalogGate.resolve();
      await until(async () => {
        const err = await fetch(`${srv.broam.url}/v1/starts`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` },
          body: JSON.stringify({ "request-id": "probe-unknown", owner: "storefront", "work-type": "building", models: [{ "provider-instance": "codex-2", model: "gpt-6.2-sol" }] }),
        });
        return err.status === 422;
      });

      // Unknown and disabled provider instances are refused with 422 unknown-provider-instance naming available instances.
      const unknownInst = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "bad-inst-1", owner: "storefront", "work-type": "building", models: [{ "provider-instance": "codex-2", model: "gpt-6.2-sol" }] },
        {},
        422,
      );
      assert.equal(unknownInst.error.code, "unknown-provider-instance");
      assert.match(unknownInst.error.message, /codex-2/u);
      assert.match(unknownInst.error.message, /claudeAgent/u);
      assert.match(unknownInst.error.message, /codex/u);

      const disabledInst = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "bad-inst-2", owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent_off", model: "claude-opus-5-6" }] },
        {},
        422,
      );
      assert.equal(disabledInst.error.code, "unknown-provider-instance");

      // Validation refusals use plain language (400 invalid-request).
      const noForThread = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "bad-del", owner: "storefront", "work-type": "building", delegated: true, models: [CLAUDE_MODEL] },
        {},
        400,
      );
      assert.equal(noForThread.error.code, "invalid-request");
      assert.match(noForThread.error.message, /for-thread/u);

      const delWithThread = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "bad-del-2", owner: "storefront", "work-type": "building", delegated: true, "for-thread": "t1", thread: "t2", models: [CLAUDE_MODEL] },
        {},
        400,
      );
      assert.equal(delWithThread.error.code, "invalid-request");

      const badOwner = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "bad-owner", owner: "unassigned", "work-type": "building", models: [CLAUDE_MODEL] },
        {},
        400,
      );
      assert.equal(badOwner.error.code, "invalid-request");

      for (const badWait of ["-1", "61", "abc", "1.5"]) {
        const bad = await srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: beforeCatalog.start }, 400, srv.token, `?wait=${badWait}`);
        assert.equal(bad.error.code, "invalid-request");
      }

      // Unauthenticated requests get 401 unknown-token.
      await srv.automation<ErrorAnswer>("POST", "/v1/starts", { "request-id": "no-auth", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }, {}, 401, "brm_invalid");

      // Idempotency: repeating (workspace, request-id) returns the exact same start even with different body fields, and across restarts.
      const repeat = await askStart(srv, { "request-id": "early-1", owner: "billing", "work-type": "review", models: [CLAUDE_MODEL] });
      assert.deepEqual(repeat, beforeCatalog);
      await srv.restart();
      const afterRestart = await askStart(srv, { "request-id": "early-1", owner: "storefront", "work-type": "building", models: [CODEX_MODEL] });
      assert.deepEqual(afterRestart, beforeCatalog);
      assert.deepEqual(await readStart(srv, beforeCatalog.start), beforeCatalog);

      // A second workspace using the exact same request-id gets its own distinct start, and cannot read or withdraw the first workspace's start.
      srv.xolotl.keys.set("xol_box2", "agents/docs-box");
      const token2 = (await srv.join(box2, "xol_box2")).token;
      const otherStart = (await askStart(srv, { "request-id": "early-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }, token2)) as AdmittedStart;
      assert.notEqual(otherStart.start, beforeCatalog.start);
      assert.notEqual(otherStart["thread-id"], beforeCatalog["thread-id"]);

      const crossRead = await srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: beforeCatalog.start }, 404, token2);
      assert.equal(crossRead.error.code, "unknown-start");
      const crossDel = await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: beforeCatalog.start }, 404, token2);
      assert.equal(crossDel.error.code, "unknown-start");
    } finally {
      await box2.stop();
      await srv.stop();
    }
  });

  test("picks the model on the provider furthest behind its line (even when named last), respects family pools, and spreads across providers via reservations", async () => {
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one, { claudeUsed: 0, fableUsed: 0, codexUsed: 0, at: MONDAY });
    });
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 20, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.thread("seed-c", { conversations: [{ driver: "claudeAgent", id: "seed-c" }] });
      await srv.thread("seed-x", { conversations: [{ driver: "codex", id: "seed-x" }] });

      // Halfway through the week (line = 10%): Claude has used 9% (behind by 1%), Codex has used 2% (behind by 8%).
      await workOn(srv, "claude", MONDAY, MONDAY + 3 * DAY, [{ thread: "seed-c", percent: 9, model: "claude-opus-5-6" }], 9, [{ name: "7d-fable", used: 9, resetsAt: MONDAY + WEEK, length: WEEK }]);
      await workOn(srv, "codex", MONDAY, MONDAY + 3 * DAY, [{ thread: "seed-x", percent: 2, model: "gpt-6.2-sol" }], 2);
      await srv.broam.look();

      // Naming Claude FIRST and Codex LAST still picks Codex because Storefront is furthest behind its line on Codex.
      const picked = (await askStart(srv, {
        "request-id": "behind-last",
        owner: "storefront",
        "work-type": "building",
        models: [CLAUDE_MODEL, CODEX_MODEL],
      })) as AdmittedStart;
      assert.equal(picked.status, "admitted");
      assert.deepEqual(picked.model, CODEX_MODEL);

      // When the first model on a provider is blocked (7d-fable share = 0%), picks the second unblocked model on that provider.
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d-fable", share: 0 }] });
      const fallbackSameProvider = (await askStart(srv, {
        "request-id": "fable-blocked",
        owner: "storefront",
        "work-type": "building",
        models: [FABLE_MODEL, CLAUDE_MODEL],
      })) as AdmittedStart;
      assert.equal(fallbackSameProvider.status, "admitted");
      assert.deepEqual(fallbackSameProvider.model, CLAUDE_MODEL);

      // Now open 7d-fable and give Claude and Codex equal distance except Claude gets a reservation first -> second start shifts to Codex!
      await srv.change("shares.save", {
        changes: [
          { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 20 },
          { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d-fable", share: 20 },
          { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 20 },
        ],
      });
      // Bring Codex up to 9% too so both providers have the same distance (after picked's 0.5% Codex reservation, Claude is 0.5% further behind).
      await workOn(srv, "codex", MONDAY + 3 * DAY, MONDAY + 3 * DAY + INTERVAL, [{ thread: "seed-x", percent: 7, model: "gpt-6.2-sol" }], 9);
      await srv.broam.look();

      // Claude has 9% + 0.5% (fallbackSameProvider) = 9.5%; Codex has 9% + 0.5% (picked) = 9.5% -> tied, so first listed (Claude) wins!
      const s1 = (await askStart(srv, { "request-id": "spread-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL, CODEX_MODEL] })) as AdmittedStart;
      assert.deepEqual(s1.model, CLAUDE_MODEL);
      // Now Claude has 10.0% (ordinary+reserved), Codex has 9.5% -> Codex is 0.5% further behind -> Codex wins!
      const s2 = (await askStart(srv, { "request-id": "spread-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL, CODEX_MODEL] })) as AdmittedStart;
      assert.deepEqual(s2.model, CODEX_MODEL);
    } finally {
      await srv.stop();
    }
  });

  test("waiting starts wake on GET ?wait=N when a budget opens, follow FIFO order, time out after 10 minutes without asking, and DELETE frees room with same IDs on re-ask", Holding.with(async (broam) => {
    const { serving: srv } = broam;
    await broam.close();

    // All models blocked -> waiting with deduplicated reasons across both providers and earliest reopening time.
    const w1 = (await askStart(srv, {
      "request-id": "wait-1",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as WaitingStart;
    assert.equal(w1.status, "waiting");
    assert.equal(w1.reasons.length, 2);
    assert.ok(w1.reasons.some(({ pool }) => pool === "claude/7d"));
    assert.ok(w1.reasons.some(({ pool }) => pool === "codex/7d"));
    assert.equal(w1.reopens.about, false);

    // Second start waits behind the first.
    const w2 = (await askStart(srv, {
      "request-id": "wait-2",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL],
    })) as WaitingStart;
    assert.equal(w2.status, "waiting");

    // Start a long-poll GET /v1/starts/{start}?wait=30 on w1, then open the budget: wakes automatically with nobody acting!
    const waitingCall = readStart(srv, w1.start, 30);
    await sleep(50);
    await broam.open();
    const admitted1 = (await waitingCall) as AdmittedStart;
    assert.equal(admitted1.status, "admitted");
    assert.equal(admitted1.start, w1.start);
    const admitted2 = (await readStart(srv, w2.start)) as AdmittedStart;
    assert.equal(admitted2.status, "admitted");

    // DELETE on an admitted unbegun start frees its reservation, returns 404 on GET/DELETE, and re-POSTing returns the SAME IDs!
    await deleteStart(srv, admitted1.start);
    await srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: admitted1.start }, 404);
    await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: admitted1.start }, 404);
    const reAsked = (await askStart(srv, {
      "request-id": "wait-1",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(reAsked.status, "admitted");
    assert.equal(reAsked.start, admitted1.start);
    assert.equal(reAsked["thread-id"], admitted1["thread-id"]);
    assert.equal(reAsked["command-id"], admitted1["command-id"]);
    assert.equal(reAsked["message-id"], admitted1["message-id"]);
  }));

  test("waiting start stops waiting after 10 minutes without asking, and asking again puts it back; measured-only admits waiting starts at once; GET ?wait=1 times out and wakes on DELETE or removal", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "workspace", workspace: srv.box.id }] } });

      const w = (await askStart(srv, { "request-id": "quiet-caller", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(w.status, "waiting");

      // GET ?wait=1 returns waiting after ~1 second when nothing opens.
      const beforeWait = Date.now();
      const timedOut = (await readStart(srv, w.start, 1)) as WaitingStart;
      assert.equal(timedOut.status, "waiting");
      assert.ok(Date.now() - beforeWait >= 900, "GET ?wait=1 waits until its timeout");

      // Advance clock 10 minutes without caller asking (keeping readings current), then open budget: must NOT be auto-admitted while caller is gone.
      srv.clock.now += 10 * MINUTE;
      srv.xolotl.reads.push({ at: srv.clock.now - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + WEEK, length: WEEK }] });
      await srv.broam.look();
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 0.4 }] });
      // Another active caller takes the 0.4% room without the quiet caller blocking it!
      const active = (await askStart(srv, { "request-id": "active-caller", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(active.status, "admitted");

      // Now quiet caller asks again via GET: put back into waiting (blocked by active's 0.5% reservation)!
      const back = (await readStart(srv, w.start)) as WaitingStart;
      assert.equal(back.status, "waiting");

      // A long-poll on another waiting start wakes with 404 when DELETEd.
      const toDel = (await askStart(srv, { "request-id": "del-poller", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      const pollDel = srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: toDel.start }, 404, srv.token, "?wait=30");
      await sleep(40);
      await deleteStart(srv, toDel.start);
      assert.equal((await pollDel).error.code, "unknown-start");

      // Switching workspace to measured-only admits the waiting start at once!
      await srv.change("workspace.hold", { workspace: srv.box.id, held: false });
      const admitted = (await readStart(srv, w.start)) as AdmittedStart;
      assert.equal(admitted.status, "admitted");

      // Removing a workspace wakes any long-polling waiting start with 401 unknown-token.
      await srv.change("workspace.hold", { workspace: srv.box.id, held: true });
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 0 }] });
      const remWait = (await askStart(srv, { "request-id": "rem-poller", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      const pollRem = srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: remWait.start }, 401, srv.token, "?wait=30");
      await sleep(40);
      await srv.change("workspace.remove", { workspace: srv.box.id });
      assert.equal((await pollRem).error.code, "unknown-token");
    } finally {
      await srv.stop();
    }
  });

  test("two starts for the last room at the same moment never take the same room; person turn within share still passes; DELETE or 10-minute expiry frees it", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 9.4, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.thread("seed", { conversations: [{ driver: "claudeAgent", id: "seed" }] });
      // Use 9.0% of the 9.4% share -> 0.4% left, enough for ONE start (0.5% expected), NOT two!
      await workOn(srv, "claude", MONDAY, MONDAY + HOUR, [{ thread: "seed", percent: 9.0 }], 9);
      await srv.broam.look();

      // Send two starts at the exact same moment for the last 0.4%!
      const [a, b] = await Promise.all([
        askStart(srv, { "request-id": "race-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }),
        askStart(srv, { "request-id": "race-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, ["admitted", "waiting"], "exactly one of two concurrent starts takes the last room");
      const admitted = (a.status === "admitted" ? a : b) as AdmittedStart;
      const waiting = (a.status === "waiting" ? a : b) as WaitingStart;

      // A person's turn within share (9.0% < 9.4%) is NOT blocked by another start's reservation!
      srv.box.setThread({
        id: "person-within-share",
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-person", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-person", message: "msg-person" }],
        conversations: [{ driver: "claudeAgent", id: "conv-person" }],
      });
      const personHook = await srv.automation<{ readonly action: string }>("POST", "/v1/turns", {
        "coding-agent": "claude-code",
        conversation: "conv-person",
        thread: "person-within-share",
        model: "claude-opus-5-6",
        "waits-for": 2000,
      });
      assert.equal(personHook.action, "begin");
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-person")), false, "start reservation never blocks a person's turn within share");

      // A caller who never begins: after 10 minutes (with current readings) the unbegun reservation expires and frees the room for the waiting start!
      srv.clock.now += 10 * MINUTE;
      srv.xolotl.reads.push({ at: srv.clock.now - 60, provider: "claude", windows: [{ name: "7d", used: 9, resetsAt: MONDAY + WEEK, length: WEEK }] });
      await srv.broam.look();
      const nowAdmitted = (await readStart(srv, waiting.start)) as AdmittedStart;
      assert.equal(nowAdmitted.status, "admitted");

      // And withdrawing nowAdmitted frees the room for a third waiting start immediately!
      const third = (await askStart(srv, { "request-id": "race-3", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(third.status, "waiting");
      await deleteStart(srv, nowAdmitted.start);
      const thirdAfter = (await readStart(srv, third.start)) as AdmittedStart;
      assert.equal(thirdAfter.status, "admitted");

      // Keep the original admitted start's IDs intact: retrying it returns the same admitted answer, never a second start.
      assert.deepEqual(await askStart(srv, { "request-id": admitted["request-id"], owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }), admitted);
    } finally {
      await srv.stop();
    }
  });

  test("expected usage uses median of 5 finished threads (vs 0.5% default), and waiting starts reduce a lender's spare once per pool", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 20, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 30, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      await srv.change("lending.save", { budget: "beta", lends: false });
      // Create 5 finished review threads (> 1 day idle) using [1%, 1.5%, 2.0%, 2.5%, 3.0%] on claude-opus-5-6 -> median = 2.0%!
      const percents = [1.0, 1.5, 2.0, 2.5, 3.0];
      for (let i = 0; i < percents.length; i++) {
        const id = `fin-rev-${i}`;
        await srv.thread(id, { conversations: [{ driver: "claudeAgent", id }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "review" }, { thread: id });
      }
      await srv.thread("beta-s", { conversations: [{ driver: "claudeAgent", id: "beta-s" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "beta", "work-type": "building" }, { thread: "beta-s" });
      await workOn(srv, "claude", MONDAY, MONDAY + HOUR, percents.map((percent, i) => ({ thread: `fin-rev-${i}`, percent })), 10);
      // Advance 3.5 days so the 5 review threads are finished (> 1 day idle), and Beta does 8% -> Beta has spare!
      await workOn(srv, "claude", MONDAY + HOUR, MONDAY + 3 * DAY + 12 * HOUR, [{ thread: "beta-s", percent: 8.0 }], 18);
      await srv.broam.look();

      // Alpha has ~9.6% used of 20%. Give Alpha share 11.0% -> ~1.4% left.
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: null, share: 11.0 }] });
      // Review start reserves median 2.0% -> 9.6 + 2.0 = 11.6 >= 11.0 -> 1st review start admitted, 2nd review start WAITS (even though 0.5% default would have fit 3)!
      const rev1 = (await askStart(srv, { "request-id": "med-rev-1", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(rev1.status, "admitted");
      const rev2 = (await askStart(srv, { "request-id": "med-rev-2", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(rev2.status, "waiting", "learned median reservation of 2.0% fills the ~1.4% remaining room");
      await deleteStart(srv, rev1.start);
      await deleteStart(srv, rev2.start);

      // Building has < 5 finished threads -> falls back to 0.5% default -> 3 starts fit in ~1.4% (9.6, 10.1, 10.6 -> 3 admitted, 4th waits)!
      const bldStarts: AdmittedStart[] = [];
      for (let i = 1; i <= 3; i++) {
        const one = (await askStart(srv, { "request-id": `def-bld-${i}`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
        assert.equal(one.status, "admitted");
        bldStarts.push(one);
      }
      assert.equal((await askStart(srv, { "request-id": "def-bld-4", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })).status, "waiting");
      for (const one of bldStarts) await deleteStart(srv, one.start);

      // Waiting start in Beta (listing TWO Claude models) reduces Beta's lendable spare ONCE (by 2.0% median for review, not 4.0%)!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: null, share: 9.5 }] });
      await srv.change("lending.save", { budget: "beta", lends: true });
      const loanBefore = (await srv.person("overview", {})).division.budgets.find((b) => b.id === "alpha")!.pools[0]!.own.loan!;
      // Block Beta's review start by type cap on review (9% < ~9.6% used -> waits on review) so Beta's review start counts in waitingOn!
      await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 9 }] });
      const betaWait = (await askStart(srv, {
        "request-id": "beta-wait-dedup",
        owner: "beta",
        "work-type": "review",
        models: [CLAUDE_MODEL, FABLE_MODEL],
      })) as WaitingStart;
      assert.equal(betaWait.status, "waiting");
      await until(async () => {
        const loanAfter = (await srv.person("overview", {})).division.budgets.find((b) => b.id === "alpha")!.pools[0]!.own.loan!;
        // At 3.5d (passed^2 = 0.25), deducting 2.0% once from Beta's spare drops open-now by ~0.5% (not ~1.0% for two models) and by-the-reset by ~2.0%!
        const openDrop = loanBefore["open-now"] - loanAfter["open-now"];
        const resetDrop = loanBefore["by-the-reset"] - loanAfter["by-the-reset"];
        return Math.abs(openDrop - 0.5) < 0.15 && Math.abs(resetDrop - 2.0) < 0.3;
      });
    } finally {
      await srv.stop();
    }
  });

  test("two starts that share the last of one loan both run through their hooks while a third waits, and waiting starts count for borrowing turns", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 31, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Gamma", product: null, share: 10, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      await srv.change("lending.save", { budget: "beta", lends: false });
      // Seed 5 finished review threads (> 1 day idle) at 0.75% each (3.75% total under Alpha) so expected usage for review is 0.75%.
      for (let i = 0; i < 5; i++) {
        const id = `alpha-rev-${i}`;
        await srv.thread(id, { conversations: [{ driver: "claudeAgent", id }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "review" }, { thread: id });
      }
      for (const owner of ["alpha", "beta", "gamma"]) {
        await srv.thread(`${owner}-seed`, { conversations: [{ driver: "claudeAgent", id: `${owner}-seed` }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: `${owner}-seed` });
      }
      // First hour: 5 review threads do 0.75% each (3.75% total) + alpha-seed 0.25% = 4% total.
      await workOn(srv, "claude", MONDAY, MONDAY + HOUR, [
        ...Array.from({ length: 5 }, (_, i) => ({ thread: `alpha-rev-${i}`, percent: 0.75 })),
        { thread: "alpha-seed", percent: 0.25 },
      ], 4);
      // Rest of 3.5d: Alpha adds 6.6% (total ~10.2%, borrowed ~0.2%, load ~0.02), Gamma does 10.0% (load 0), Beta does 12.4% (heading ~25.6%, spare ~5.4%, lends ~1.35%).
      // Total used = 33.0%. Once Beta lends, canBorrow ≈ 1.15% (>= STEP 1.0): fits TWO 0.75% review starts (1.15 -> 0.40 -> 0), THIRD waits!
      await workOn(srv, "claude", MONDAY + HOUR, MONDAY + 3 * DAY + 12 * HOUR, [
        { thread: "alpha-seed", percent: 6.6 },
        { thread: "gamma-seed", percent: 10.0 },
        { thread: "beta-seed", percent: 12.4 },
      ], 33);
      await srv.broam.look();

      // Alpha registers a waiting start while Beta is not lending.
      const wFirst = (await askStart(srv, { "request-id": "borrow-1", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(wFirst.status, "waiting");

      // Turn Beta's lending on: Gamma has lower load (0 < 0.02), so ONLY because Alpha has the waiting start in going.held does Alpha get the turn!
      await srv.change("lending.save", { budget: "beta", lends: true });
      const admittedAlpha = (await readStart(srv, wFirst.start)) as AdmittedStart;
      assert.equal(admittedAlpha.status, "admitted", "waiting start wins borrowing turn for Alpha over idle Gamma with lower load");

      // Second start takes the remaining ~0.40% -> admitted (reserves 0.75%, bringing total reserved to 1.50% >= 1.15%)!
      const secondAlpha = (await askStart(srv, { "request-id": "borrow-2", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(secondAlpha.status, "admitted", "second start shares the last of the loan");
      // Third start sees openNow === 0 -> waits!
      const thirdAlpha = (await askStart(srv, { "request-id": "borrow-3", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(thirdAlpha.status, "waiting", "third start waits once the loan is fully reserved");

      // Restart Broam between admission and runs! Both reservations AND the third waiting start survive the restart!
      await srv.restart();
      await until(() => srv.box.isFollowed);

      // Even after restart, a fourth start is STILL blocked by the surviving reservations!
      const fourthAlpha = (await askStart(srv, { "request-id": "borrow-4", owner: "alpha", "work-type": "review", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(fourthAlpha.status, "waiting", "surviving reservations still block a fourth start after restart");

      // Both admitted starts now begin their runs in T3 Code and ask at the hook: BOTH pass via their surviving reservations!
      for (const [idx, admitted] of [admittedAlpha, secondAlpha].entries()) {
        const runId = `run-loan-${idx + 1}`;
        const conv = `conv-loan-${idx + 1}`;
        srv.box.setThread({
          id: admitted["thread-id"],
          project: "shop",
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          runs: [{ id: runId, status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: admitted["message-id"] }],
          conversations: [{ driver: "claudeAgent", id: conv }],
        });
        const hookAnswer = await srv.automation<{ readonly action: string }>("POST", "/v1/turns", {
          "coding-agent": "claude-code",
          conversation: conv,
          thread: admitted["thread-id"],
          model: "claude-opus-5-6",
          "waits-for": 2000,
        });
        assert.equal(hookAnswer.action, "begin");
        assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", conv)), false, `admitted loan start ${idx + 1} passes its hook without being held`);
      }

      // Meanwhile, an un-admitted turn in Alpha is STILL refused by Xolotl hold because openNow === 0!
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-extra" });
      srv.box.setThread({
        id: "alpha-extra",
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-extra", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-extra", message: "msg-extra" }],
        conversations: [{ driver: "claudeAgent", id: "conv-extra" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-extra", thread: "alpha-extra", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-extra")), true, "un-admitted turn cannot take room reserved by starts");
    } finally {
      await srv.stop();
    }
  });

  test("waiting start counts for whose turn it is to borrow immediately on the first pass after a restart", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 55, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Gamma", product: null, share: 10, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      for (const owner of ["alpha", "beta", "gamma"]) {
        await srv.thread(`${owner}-s`, { conversations: [{ driver: "claudeAgent", id: `${owner}-s` }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: `${owner}-s` });
      }
      await srv.thread("unassigned-s", { conversations: [{ driver: "claudeAgent", id: "unassigned-s" }] });
      // At 5d: Beta lends ~2.06%, Alpha borrowed 1.02% (load 0.102), Gamma borrowed 0 (load 0) -> canBorrow ≈ 1.04% (>= STEP 1.0),
      // while Claude's 5h window is at 96% and resets at 5d + 2m (so neither budget gets a borrowing turn yet, and Alpha's start waits).
      const shortResetsAt = MONDAY + 5 * DAY + 2 * MINUTE;
      await workOn(
        srv,
        "claude",
        MONDAY,
        MONDAY + 5 * DAY,
        [
          { thread: "alpha-s", percent: 11.02 },
          { thread: "gamma-s", percent: 10.0 },
          { thread: "beta-s", percent: 36.4 },
          { thread: "unassigned-s", percent: 0.58 },
        ],
        58,
        [{ name: "5h", used: 96, resetsAt: shortResetsAt, length: 5 * HOUR }],
      );
      await srv.broam.look();

      const w = (await askStart(srv, { "request-id": "restart-borrow-alpha", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(w.status, "waiting");

      // Halt Broam, advance 3 minutes past the 5h reset (< WAITING_FOR 10m), and restart WITHOUT calling look():
      // Service.start's very first pass must see Alpha's waiting start in startup `going.held` and give Alpha (NOT idle Gamma with load 0!) the borrowing turn!
      await srv.halt();
      srv.clock.now = MONDAY + 5 * DAY + 3 * MINUTE;
      await srv.restart();

      const after = (await readStart(srv, w.start)) as AdmittedStart;
      assert.equal(after.status, "admitted", "Alpha's waiting start wins the borrowing turn on the first pass after restart");
    } finally {
      await srv.stop();
    }
  });

  test("reservation shrinks by its run's charges, protects against budget only (never reserve, type-cap, other provider, or late run), and ends once the ending interval is counted", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 2 }] });
      await srv.thread("seed", { conversations: [{ driver: "claudeAgent", id: "seed" }] });
      await workOn(srv, "claude", MONDAY, MONDAY + HOUR, [{ thread: "seed", percent: 9.0 }], 9.0);
      await srv.broam.look();

      // Admit start 1 (0.5% reserved -> 9.0 + 0.5 = 9.5 < 10).
      const s1 = (await askStart(srv, { "request-id": "shrink-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      // Admit start 2 (0.5% reserved -> 9.5 + 0.5 = 10.0 >= 10).
      const s2 = (await askStart(srv, { "request-id": "shrink-2", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s2.status, "admitted");
      // Start 3 waits (9.0 + 1.0 = 10.0 >= 10).
      const s3 = (await askStart(srv, { "request-id": "shrink-3", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s3.status, "waiting");

      // Start 1 begins its run and finishes using only 0.1% in the next interval.
      const runStart = srv.clock.now;
      const conv1 = "conv-shrink-1";
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s1", status: "running", askedAt: runStart * 1000, startedAt: runStart * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv1, message: s1["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: conv1 }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv1, thread: s1["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", conv1)), false);

      // End run-s1 and advance one interval so its ending interval is counted: s1's 0.5% reservation ends, replaced by 0.1% real charge -> 9.1 + 0.5 (s2) = 9.6 < 10 -> s3 is ADMITTED!
      const runEnd = runStart + 30;
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s1", status: "completed", askedAt: runStart * 1000, startedAt: runStart * 1000, endedAt: runEnd * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv1, message: s1["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: conv1 }],
      });
      await workOn(srv, "claude", runStart, runStart + INTERVAL, [{ thread: conv1, percent: 0.1 }], 9.1);
      await srv.broam.look();
      assert.equal((await readStart(srv, s3.start)).status, "admitted", "ending interval counted frees s1's remaining reservation and admits s3");

      // Test cheating caller: start admitted on Codex, but caller starts run on Claude (whose budget is closed at 0%) -> hook MUST refuse!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 0 }] });
      const codexStart = (await askStart(srv, { "request-id": "cheat-provider", owner: "storefront", "work-type": "building", models: [CODEX_MODEL] })) as AdmittedStart;
      assert.equal(codexStart.status, "admitted");
      assert.deepEqual(codexStart.model, CODEX_MODEL);
      srv.box.setThread({
        id: codexStart["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-cheat", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-cheat", message: codexStart["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-cheat" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-cheat", thread: codexStart["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-cheat")), true, "Codex reservation never bypasses Claude's closed budget");

      // Test type-cap closing between admission and run: reservation bypasses budget ONLY, never type-cap!
      const capStart = (await askStart(srv, { "request-id": "cap-race", owner: "storefront", "work-type": "review", models: [CODEX_MODEL] })) as AdmittedStart;
      assert.equal(capStart.status, "admitted");
      await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 0 }] });
      srv.box.setThread({
        id: capStart["thread-id"],
        project: "shop",
        model: { instance: "codex", model: "gpt-6.2-sol" },
        runs: [{ id: "run-cap", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "codex", model: "gpt-6.2-sol" }, conversation: "conv-cap", message: capStart["message-id"] }],
        conversations: [{ driver: "codex", id: "conv-cap" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "codex", conversation: "conv-cap", model: "gpt-6.2-sol", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("codex", "conv-cap")), true, "reservation never bypasses a closed type cap");

      // Test late run after 10-minute expiry: expired reservation is NOT resurrected and budget blocks it!
      const lateStart = (await askStart(srv, { "request-id": "late-start", owner: "storefront", "work-type": "building", models: [CODEX_MODEL] })) as AdmittedStart;
      assert.equal(lateStart.status, "admitted");
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 0 }] });
      srv.clock.now += 11 * MINUTE;
      await srv.broam.look();
      srv.box.setThread({
        id: lateStart["thread-id"],
        project: "shop",
        model: { instance: "codex", model: "gpt-6.2-sol" },
        runs: [{ id: "run-late", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "codex", model: "gpt-6.2-sol" }, conversation: "conv-late", message: lateStart["message-id"] }],
        conversations: [{ driver: "codex", id: "conv-late" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "codex", conversation: "conv-late", model: "gpt-6.2-sol", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("codex", "conv-late")), true, "run beginning after 10-minute reservation expiry is decided like any other turn");
    } finally {
      await srv.stop();
    }
  });

  test("delegated start for a held orchestrator wakes when orchestrator gets an override, matches T3 Code clientRequestId, refuses a lying parent, and never covers non-delegated starts", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    desk.open("orch-1", "claude-code");
    desk.open("other-orch", "claude-code");
    await broam.close();

    // Hold the orchestrator thread.
    const heldRun = desk.send("orch-1");
    assert.equal((await desk.over("orch-1", heldRun)).failure?.class, "usage_limit");
    await broam.isHeld("orch-1");

    // 1. Delegated start for held orchestrator waits while no override exists.
    const delWait = (await askStart(srv, {
      "request-id": "del-task-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-1",
      delegated: true,
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as WaitingStart;
    assert.equal(delWait.status, "waiting");

    // 2. Non-delegated start naming the same for-thread also waits.
    const nonDelWait = (await askStart(srv, {
      "request-id": "non-del-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-1",
      delegated: false,
      models: [CLAUDE_MODEL],
    })) as WaitingStart;
    assert.equal(nonDelWait.status, "waiting");

    // 3. Person grants an override on the orchestrator -> delegated start wakes and is admitted with dispatch: "delegation" and NO IDs; non-delegated start stays waiting!
    const waitingDel = readStart(srv, delWait.start, 30);
    await sleep(40);
    await srv.change("override.grant", { thread: { workspace: srv.box.id, thread: "orch-1" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    const admittedDel = (await waitingDel) as AdmittedDelegation;
    assert.equal(admittedDel.status, "admitted");
    assert.equal(admittedDel.dispatch, "delegation");
    assert.equal("thread-id" in admittedDel, false);
    assert.equal("command-id" in admittedDel, false);
    assert.equal("message-id" in admittedDel, false);

    assert.equal((await readStart(srv, nonDelWait.start)).status, "waiting", "for-thread override never covers a non-delegated start");

    // 4. Honest delegate thread with T3 Code's clientRequestId thread ID and parent=orch-1 runs under the override and takes the start's label!
    const childId = delegatedThreadId("del-task-1");
    desk.open(childId, "claude-code", { parent: "orch-1" });
    const childRun = desk.send(childId, { createdBy: "agent" });
    assert.equal((await desk.over(childId, childRun)).status, "completed");
    assert.match(desk.notes.get(childRun) ?? "", /3% of Claude's week/u);
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: childId } })).label["work-type"].value === "review");

    // 5. Lying delegated start naming for-thread=orch-1, whose real T3 Code parent is other-orch (no override) -> first turn REFUSED!
    const lying = (await askStart(srv, {
      "request-id": "del-lying",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-1",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(lying.status, "admitted");
    const lyingChild = delegatedThreadId("del-lying");
    desk.open(lyingChild, "claude-code", { parent: "other-orch" });
    const lyingRun = desk.send(lyingChild, { createdBy: "agent" });
    assert.equal((await desk.over(lyingChild, lyingRun)).failure?.class, "usage_limit", "delegate whose real parent has no override gains nothing");
    assert.equal((await srv.person("thread", { thread: { workspace: srv.box.id, thread: lyingChild } })).label["work-type"].value, null, "delegate with wrong parent does not take the start's label");

    // A delegated start admitted on a reservation also refuses a thread whose real parent does not match for-thread.
    await broam.shareOn("codex/7d", 10);
    const delRes = (await askStart(srv, {
      "request-id": "del-res-lying",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-1",
      delegated: true,
      models: [CODEX_MODEL],
    })) as AdmittedDelegation;
    assert.equal(delRes.status, "admitted");
    await broam.shareOn("codex/7d", 0);
    const lyingResChild = delegatedThreadId("del-res-lying");
    desk.open(lyingResChild, "codex", { parent: "other-orch" });
    const lyingResRun = desk.send(lyingResChild, { createdBy: "agent" });
    assert.equal((await desk.over(lyingResChild, lyingResRun)).failure?.class, "usage_limit", "delegate whose real parent mismatches for-thread gets no reservation");

    // 6. Delegate started with multi-provider models auto-moves to Codex if a wake continuing its run is held on Claude after override withdrawal!
    await srv.change("override.withdraw", { override: (await srv.person("overview", {})).overrides[0]!.id });
    await broam.shareOn("codex/7d", 10);
    const heldChildWake = await desk.wake(childId);
    assert.equal((await desk.over(childId, heldChildWake)).failure?.class, "usage_limit");
    await until(() => desk.model(childId).instance === "codex" && desk.runs(childId).at(-1)?.status === "completed");
    assert.equal(desk.runs(childId).at(-1)?.status, "completed");
    assert.deepEqual(srv.said, []);
  }));

  test("thread reuse, synchronous start labeling without worker wait, undo guard after begin, workflows in overview, and PR #44 auto-move join", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    // Add an epic budget that is OPEN while workspace-covered Storefront is CLOSED (0%), proving first-turn hook uses the start's owner synchronously!
    await srv.change("budget.add", { budget: { name: "Checkout", owner: "storefront/checkout", product: "storefront", share: 10, covers: [] } });
    // Storefront's own slice is now 0% (10% total - 10% Checkout), while Checkout has 10%!
    const wfStart = (await askStart(srv, {
      "request-id": "wf-run-1",
      owner: "storefront/checkout",
      "work-type": "building",
      workflow: "nightly-build",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(wfStart.status, "admitted");

    // Overview lists the workflow with the workspace and owner of its last start.
    const ov1 = await srv.person("overview", {});
    assert.deepEqual(ov1.workflows, [{ workspace: { id: srv.box.id, name: srv.box.name }, workflow: "nightly-build", owner: "storefront/checkout" }]);

    // Before the run begins, the thread is NOT labelled yet, so a cover change on the workspace can still be undone!
    const editChangeId = randomUUID();
    await srv.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] }, editChangeId);
    // Start has not run yet -> undo succeeds!
    const undoOk = await srv.asked("change.undo", { "change-id": randomUUID(), undo: editChangeId });
    assert.ok(undoOk.result !== undefined, "unbegun start does not label thread or block undo");

    // Make another cover change, THEN begin the start's run: thread is admitted under Checkout (not closed Storefront!) AND gets labelled, blocking undo!
    const editChangeId2 = randomUUID();
    await srv.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] }, editChangeId2);
    desk.open(wfStart["thread-id"], wfStart.model["provider-instance"] === "claudeAgent" ? "claude-code" : "codex");
    const run1 = desk.send(wfStart["thread-id"], { messageId: wfStart["message-id"] });
    assert.equal((await desk.over(wfStart["thread-id"], run1)).status, "completed");

    await until(async () => {
      const view = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: wfStart["thread-id"] } });
      return view.result?.label.owner.value === "storefront/checkout" && view.result.label["work-type"].value === "building";
    });
    const undoBlocked = await srv.asked("change.undo", { "change-id": randomUUID(), undo: editChangeId2 });
    assert.equal(undoBlocked.refused?.code, "cannot-undo", "begun start's thread label stands in the way of undoing a cover change");

    // Reuse the same thread via POST /v1/starts with a new workflow owner -> returns thread-id === existing thread, updates workflow owner in overview!
    const reuse = (await askStart(srv, {
      "request-id": "wf-run-2",
      owner: "storefront/checkout",
      "work-type": "review",
      workflow: "nightly-build",
      thread: wfStart["thread-id"],
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(reuse.status, "admitted");
    assert.equal(reuse["thread-id"], wfStart["thread-id"]);
    assert.notEqual(reuse["command-id"], wfStart["command-id"]);
    assert.notEqual(reuse["message-id"], wfStart["message-id"]);
    const run2 = desk.send(wfStart["thread-id"], { messageId: reuse["message-id"] });
    assert.equal((await desk.over(wfStart["thread-id"], run2)).status, "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: wfStart["thread-id"] } })).label["work-type"].value === "review");

    // Joined with PR #44 auto-move (unified start table): close Checkout on the current provider and send an automated turn -> automatically moves to the other listed provider!
    const currentInst = desk.model(wfStart["thread-id"]).instance;
    const currentPool = currentInst === "claudeAgent" ? "claude/7d" : "codex/7d";
    const otherInst = currentInst === "claudeAgent" ? "codex" : "claudeAgent";
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront/checkout" }, pool: currentPool, share: 0 }] });
    const heldAuto = desk.send(wfStart["thread-id"], { messageId: reuse["message-id"] });
    assert.equal((await desk.over(wfStart["thread-id"], heldAuto)).failure?.class, "usage_limit");
    await until(() => desk.model(wfStart["thread-id"]).instance === otherInst && desk.runs(wfStart["thread-id"]).at(-1)?.status === "completed");
    assert.equal(desk.runs(wfStart["thread-id"]).at(-1)?.status, "completed");

    // Removing the workspace hides its workflows; undoing restores them!
    const remId = randomUUID();
    await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
    assert.deepEqual((await srv.person("overview", {})).workflows, []);
    await srv.change("change.undo", { undo: remId });
    assert.equal((await srv.person("overview", {})).workflows.length, 1);
    assert.deepEqual(srv.said, []);
  }));

  test("ready-work launch-id: first workspace without the workflow takes nothing, second takes launch, another gets launch-taken, and command refusal gets new IDs keeping launch", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    const box2 = await new T3CodeStandIn("docs-box").start();
    try {
      await srv.broam.look();
      srv.xolotl.keys.set("xol_box2", "agents/docs-box");
      const token2 = (await srv.join(box2, "xol_box2")).token;
      await until(() => box2.isFollowed);

      // Budget is closed on Claude (0%) and open on Codex (20%): ready release is open ONLY on claude/7d!
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [] } });
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 20 }] });

      // Configure active workflow launch owned by box2 ("docs-box") for workflow "accessibility-pass", allowed on claude only, open allowance on claude/7d.
      srv.launch = (id) => {
        if (id === "launch-wf-1") {
          return {
            id,
            owner: "storefront",
            workflow: { workspace: box2.id, name: "accessibility-pass" },
            providers: ["claude"],
            openPools: new Set(["claude/7d"]),
          };
        }
        if (id === "launch-owner-1") {
          return {
            id,
            owner: "storefront",
            workflow: null,
            providers: null,
            openPools: new Set(["claude/7d"]),
          };
        }
        return null;
      };

      // Unknown launch-id -> 409 launch-over.
      const over = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "no-launch", "launch-id": "launch-gone", owner: "storefront", "work-type": "review", models: [CLAUDE_MODEL] },
        {},
        409,
      );
      assert.equal(over.error.code, "launch-over");

      // First workspace (box1) does NOT have the workflow -> 422 launch-mismatch and takes NOTHING!
      const wrongWs = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "launch-wf-1", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CLAUDE_MODEL] },
        {},
        422,
        srv.token,
      );
      assert.equal(wrongWs.error.code, "launch-mismatch");

      // Wrong owner or disallowed provider -> 422 launch-mismatch and takes NOTHING!
      const wrongProvider = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "launch-wf-1", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CODEX_MODEL] },
        {},
        422,
        token2,
      );
      assert.equal(wrongProvider.error.code, "launch-mismatch");
      assert.match(wrongProvider.error.message, /Claude/u);

      // Second workspace (box2) HAS the workflow -> admitted on Claude (passing over Codex even though Codex's budget has 20% room, because only Claude has the open release)!
      const wfAdmitted = (await askStart(
        srv,
        { "request-id": "launch-wf-1", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CODEX_MODEL, CLAUDE_MODEL] },
        token2,
      )) as AdmittedStart;
      assert.equal(wfAdmitted.status, "admitted");
      assert.deepEqual(wfAdmitted.model, CLAUDE_MODEL);

      // T3 Code refuses the command for good (e.g. exit 11): box2 asks again with the SAME launch-id and a NEW request-id!
      // Gets brand-new start/thread/command/message IDs, supersedes the old start, and keeps the launch!
      const retriedAfterRefusal = (await askStart(
        srv,
        { "request-id": "launch-wf-1-2", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CLAUDE_MODEL] },
        token2,
      )) as AdmittedStart;
      assert.equal(retriedAfterRefusal.status, "admitted");
      assert.notEqual(retriedAfterRefusal.start, wfAdmitted.start);
      assert.notEqual(retriedAfterRefusal["thread-id"], wfAdmitted["thread-id"]);
      assert.notEqual(retriedAfterRefusal["command-id"], wfAdmitted["command-id"]);
      assert.notEqual(retriedAfterRefusal["message-id"], wfAdmitted["message-id"]);
      // Old superseded start is gone (404 on GET, 409 on re-POST of old request-id).
      await srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: wfAdmitted.start }, 404, token2);
      await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "launch-wf-1", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CLAUDE_MODEL] },
        {},
        409,
        token2,
      );

      // Once a run carrying retriedAfterRefusal begins, another request-id for launch-wf-1 gets 409 launch-over!
      box2.setThread({
        id: retriedAfterRefusal["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-wf-2", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-wf-2", message: retriedAfterRefusal["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-wf-2" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-wf-2", thread: retriedAfterRefusal["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 }, {}, 200, token2);
      const afterBegun = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "launch-wf-1-3", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CLAUDE_MODEL] },
        {},
        409,
        token2,
      );
      assert.equal(afterBegun.error.code, "launch-over");

      // Owner ready launch: first valid workspace (box2) takes it; box1 gets 409 launch-taken naming "docs-box"!
      const ownerAdmitted = (await askStart(
        srv,
        { "request-id": "launch-owner-1", "launch-id": "launch-owner-1", owner: "storefront", "work-type": "building", models: [CODEX_MODEL, CLAUDE_MODEL] },
        token2,
      )) as AdmittedStart;
      assert.equal(ownerAdmitted.status, "admitted");
      assert.deepEqual(ownerAdmitted.model, CLAUDE_MODEL, "passes over Codex (no release) even though Codex's budget has 20% room");
      const taken = await srv.automation<ErrorAnswer>(
        "POST",
        "/v1/starts",
        { "request-id": "launch-owner-1", "launch-id": "launch-owner-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] },
        {},
        409,
        srv.token,
      );
      assert.equal(taken.error.code, "launch-taken");
      assert.match(taken.error.message, /docs-box/u);
    } finally {
      await box2.stop();
      await srv.stop();
    }
  });

  test("real broam-hook end-to-end: script asks at closed budget, waits, budget opens, starts with admitted IDs, and runs once", Holding.withCommand(async (broam, desk) => {
    const { serving: srv } = broam;
    await broam.close();

    const waiting = (await askStart(srv, {
      "request-id": "script-e2e-1",
      owner: "storefront",
      "work-type": "building",
      workflow: "ci-autofix",
      models: [CLAUDE_MODEL, ANTI_MODEL],
    })) as WaitingStart;
    assert.equal(waiting.status, "waiting");

    const poll = readStart(srv, waiting.start, 30);
    await sleep(50);
    await broam.shareOn("claude/7d", 10);
    const admitted = (await poll) as AdmittedStart;
    assert.equal(admitted.status, "admitted");
    assert.deepEqual(admitted.model, CLAUDE_MODEL);

    // Retry after a lost answer returns the exact same IDs so the caller never begins twice.
    assert.deepEqual(
      await askStart(srv, { "request-id": "script-e2e-1", owner: "storefront", "work-type": "building", workflow: "ci-autofix", models: [CLAUDE_MODEL, ANTI_MODEL] }),
      admitted,
    );

    desk.open(admitted["thread-id"], "claude-code");
    const run = desk.send(admitted["thread-id"], { messageId: admitted["message-id"] });
    assert.equal((await desk.over(admitted["thread-id"], run)).status, "completed");
    assert.equal(desk.runs(admitted["thread-id"]).length, 1);
    assert.deepEqual(srv.said, []);
  }));

  test("self-audit integration: delegated child waits for its hook instead of #takeRunning under Unassigned, and reused-thread start retires a pending auto move", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    // 1. Delegated start whose review type-cap closes before its child begins: even if T3 Code emits subscribeShell
    // with active run (hasBegun: false) BEFORE the hook asks, #takeRunning must NOT admit it under Unassigned!
    await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 10 }] });
    desk.open("orch-race", "claude-code");
    const delAdmitted = (await askStart(srv, {
      "request-id": "del-race-cap",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-race",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(delAdmitted.status, "admitted");
    // Close review type cap BEFORE the delegated child runs!
    await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 0 }] });

    const childId = delegatedThreadId("del-race-cap");
    const childConv = "conv-del-race";
    // Report the child thread via subscribeShell with active run (hasBegun: false) BEFORE its hook arrives!
    srv.box.setThread({
      id: childId,
      project: "shop",
      parent: "orch-race",
      model: { instance: "claudeAgent", model: "claude-opus-5-6" },
      runs: [{ id: "run-del-race", status: "running", askedAt: Date.now(), startedAt: null, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: childConv, message: "msg-del-race" }],
      conversations: [{ driver: "claudeAgent", id: childConv }],
    });
    await sleep(60);
    // Now the hook asks: must be refused by the closed review type cap (NOT already admitted by #takeRunning)!
    await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: childConv, thread: childId, model: "claude-opus-5-6", "waits-for": 2000 });
    assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", childConv)), true, "delegated child is held by closed type cap rather than pre-admitted by #takeRunning");

    // 2. Reused-thread start on a thread with an unconfirmed pending auto move retires the move instead of falsely setting ThreadView.moved!
    await srv.change("shares.save", { changes: [{ target: { kind: "type-cap", "work-type": "review" }, pool: null, share: 10 }] });
    await broam.shareOn("claude/7d", 10);
    await broam.shareOn("codex/7d", 0);
    const autoStart = (await askStart(srv, {
      "request-id": "move-retire-1",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(autoStart.status, "admitted");
    desk.open(autoStart["thread-id"], "claude-code");
    const r1 = desk.send(autoStart["thread-id"], { messageId: autoStart["message-id"] });
    assert.equal((await desk.over(autoStart["thread-id"], r1)).status, "completed");

    // Close Claude and open Codex, holding the auto-move dispatch before it starts a run so the move stays pending (`ranAt === null`)!
    let sawMoveDispatch = false;
    const origDispatch = srv.box.onDispatch;
    srv.box.onDispatch = (input) => {
      if (!sawMoveDispatch && input.messageId.startsWith("broam:auto-move:")) {
        sawMoveDispatch = true;
        return null;
      }
      return origDispatch(input);
    };
    await broam.shareOn("claude/7d", 0);
    await broam.shareOn("codex/7d", 10);
    const heldRun = desk.send(autoStart["thread-id"], { messageId: autoStart["message-id"] });
    assert.equal((await desk.over(autoStart["thread-id"], heldRun)).failure?.class, "usage_limit");
    await until(() => sawMoveDispatch);
    srv.box.onDispatch = origDispatch;

    // Now a fresh caller start reuses the SAME thread on Codex (NOT the move's message!): its run must retire the pending move and leave ThreadView.moved === null!
    const reuse = (await askStart(srv, {
      "request-id": "move-retire-2",
      owner: "storefront",
      "work-type": "building",
      thread: autoStart["thread-id"],
      models: [CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(reuse.status, "admitted");
    const reuseRun = desk.send(autoStart["thread-id"], { messageId: reuse["message-id"], model: { instance: "codex", model: "gpt-6.2-sol" } });
    assert.equal((await desk.over(autoStart["thread-id"], reuseRun)).status, "completed");
    await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: autoStart["thread-id"] } })).state === "free");
    const viewAfterReuse = await srv.person("thread", { thread: { workspace: srv.box.id, thread: autoStart["thread-id"] } });
    assert.equal(viewAfterReuse.moved, null, "reused-thread start retires pending auto move instead of falsely reporting moved");
    assert.deepEqual(srv.said, []);
  }));
});
