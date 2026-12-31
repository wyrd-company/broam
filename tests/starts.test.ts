import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AdmittedDelegation, AdmittedStart, BudgetList, ErrorAnswer, StartAnswer, StartRequest, TurnAnswer, WaitingStart } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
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

/** Lets time pass in which nobody uses anything, and Broam still knows how things stand. */
const later = async (srv: Serving, seconds: Seconds): Promise<void> => {
  srv.clock.now += seconds;
  srv.xolotl.reads.push({ at: srv.clock.now - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + WEEK, length: WEEK }] });
  await srv.broam.look();
};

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

      // A model that T3 Code has no name for is refused before anything is kept, also beside others, so the same request ID can be sent again.
      const fable = (await askStart(srv, { "request-id": "models-0", owner: "storefront", "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-fable-5-1" }] })) as AdmittedStart;
      assert.equal(fable.status, "admitted");
      const ofModels = (models: StartRequest["models"], status = 200) => srv.automation<ErrorAnswer & AdmittedStart>("POST", "/v1/starts", { "request-id": "models-1", owner: "storefront", "work-type": "building", models }, {}, status);
      const unknown = await ofModels([CODEX_MODEL, { "provider-instance": "claudeAgent", model: "opus-5.6" }], 422);
      assert.deepEqual(unknown.error, { code: "unknown-model", message: 'claudeAgent has no model "opus-5.6". It has claude-opus-5-6 and claude-fable-5-1. Correct it and ask again with the same request ID.' });
      assert.match((await ofModels([{ "provider-instance": "codex", model: "gpt" }, { "provider-instance": "antigravity", model: "gemini-high" }], 422)).error.message, /^codex has no model "gpt"\. It has .*\. antigravity has no model "gemini-high"\. It has /u);
      assert.deepEqual((await ofModels([CLAUDE_MODEL])).model, CLAUDE_MODEL);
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
        { "request-id": "bad-owner", owner: "Storefront", "work-type": "building", models: [CLAUDE_MODEL] },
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
    assert.equal(w1.reopens!.about, false);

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

  test("a start that lost its place goes behind those that wait when it is asked for again, by its ID or with the same request, and keeps its ID", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      const ask = (id: string): Promise<StartAnswer> => askStart(srv, { "request-id": id, owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] });
      const [first, second] = [await ask("first"), await ask("second")];
      await later(srv, 10 * MINUTE);
      const third = await ask("third");
      // Both come back within the same second, and one that asks in time keeps its place.
      assert.deepEqual([(await readStart(srv, first.start)).start, (await ask("second")).start], [first.start, second.start]);
      await later(srv, 5 * MINUTE);
      for (const { start } of [second, first, third]) assert.equal((await readStart(srv, start)).status, "waiting");

      // Room for one start at a time: half a percent each.
      const order: string[] = [];
      for (const share of [0.5, 1, 1.5]) {
        await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share }] });
        for (const [name, { start }] of Object.entries({ first, second, third })) if (!order.includes(name) && (await readStart(srv, start)).status === "admitted") order.push(name);
      }
      assert.deepEqual(order, ["third", "first", "second"]);
    } finally {
      await srv.stop();
    }
  });

  test("a start for ready work that lost its place goes behind another workspace's for the same launch, which then has it", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    const other = await new T3CodeStandIn("docs-box").start();
    try {
      await srv.broam.look();
      srv.xolotl.keys.set("xol_docs", "agents/docs-box");
      const { token } = await srv.join(other, "xol_docs");
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      let isOpen = false;
      srv.launch = (id) => ({ id, owner: "storefront", workflow: null, providers: null, openPools: new Map(isOpen ? [["claude/7d", "release-1"]] : []) });
      const ask = (id: string, by: string): Promise<StartAnswer> => askStart(srv, { "request-id": id, "launch-id": "launch-1", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL] }, by);
      const [mine, theirs] = [await ask("mine", srv.token), await ask("theirs", token)];
      assert.deepEqual([mine.status, theirs.status], ["waiting", "waiting"]);
      await later(srv, 5 * MINUTE);
      assert.equal((await readStart(srv, theirs.start, undefined, token)).status, "waiting");
      await later(srv, 5 * MINUTE);
      assert.equal((await readStart(srv, mine.start)).status, "waiting");
      isOpen = true;
      assert.equal((await srv.automation<ErrorAnswer>("GET", "/v1/starts/{start}", undefined, { start: mine.start }, 409)).error.code, "launch-taken");
      const begins = await readStart(srv, theirs.start, undefined, token);
      assert.deepEqual([begins.status, begins.start], ["admitted", theirs.start]);
    } finally {
      await srv.stop();
      await other.stop();
    }
  });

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

  test("of several starts that wait for the last room, one look at them all admits only as many as fit", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0.4, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      // Each is expected to use 0.5%, so there is room for one more as long as anything is left.
      const ask = (id: string, named: boolean): Promise<StartAnswer> => askStart(srv, { "request-id": id, ...(named ? { owner: "storefront" } : { project: "shop" }), "work-type": "building", models: [CLAUDE_MODEL] });
      const first = await ask("first", true);
      assert.equal(first.status, "admitted");
      const waiting = [await ask("second", true), await ask("third", false), await ask("fourth", true)];
      assert.deepEqual(waiting.map(({ status }) => status), ["waiting", "waiting", "waiting"]);
      const statuses = async (): Promise<string[]> => Promise.all(waiting.map(async ({ start }) => (await readStart(srv, start)).status));
      await deleteStart(srv, first.start);
      assert.deepEqual(await statuses(), ["admitted", "waiting", "waiting"]);
      await deleteStart(srv, waiting[0]!.start);
      assert.deepEqual(await Promise.all(waiting.slice(1).map(async ({ start }) => (await readStart(srv, start)).status)), ["admitted", "waiting"]);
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

  test("a start on a provider that was never read begins, and says that nobody knows whether there is room", async () => {
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one);
      one.xolotl.reads.splice(0, Infinity, ...one.xolotl.reads.filter(({ provider }) => provider !== "codex"), { at: one.clock.now - 1, provider: "codex", windows: [] });
    });
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 0, covers: [] } });
      const list = await srv.automation<{ readonly "unread-providers": readonly { readonly provider: { readonly id: string } }[] }>("GET", "/v1/budgets");
      assert.deepEqual(list["unread-providers"].map(({ provider }) => provider.id), ["codex"]);
      const ask = (id: string, model: typeof CODEX_MODEL | typeof CLAUDE_MODEL): Promise<StartAnswer> => askStart(srv, { "request-id": id, owner: "alpha", "work-type": "building", models: [model] });
      assert.equal((await ask("on-claude", CLAUDE_MODEL)).status, "waiting", "its budget has no share");
      const admitted = (await ask("on-codex", CODEX_MODEL)) as AdmittedStart;
      assert.deepEqual([admitted.status, admitted["is-unread"]], ["admitted", true]);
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

  test("a start whose project a person moved takes its new budget's turn to borrow at once, and on the first pass after a restart", async () => {
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one, { at: MONDAY });
      one.box.projects.set("store", "store");
    });
    const now = MONDAY + 5 * DAY;
    const read = (short: number): void => void srv.xolotl.reads.push({ at: srv.clock.now, provider: "claude", windows: [{ name: "7d", used: 55, resetsAt: MONDAY + WEEK, length: WEEK }, { name: "5h", used: short, resetsAt: now + 2 * MINUTE, length: 5 * HOUR }] });
    const cover = (budget: string, ...projects: string[]) => srv.change("budget.edit", { budget, name: `${budget[0]!.toUpperCase()}${budget.slice(1)}`, covers: projects.map((project) => ({ kind: "project", workspace: srv.box.id, project })) });
    try {
      await srv.broam.look();
      for (const [name, share] of [["Alpha", 10], ["Beta", 55], ["Gamma", 10]] as const) await srv.change("budget.add", { budget: { name, product: null, share, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      for (const owner of ["alpha", "beta", "gamma"]) {
        await srv.thread(`${owner}-s`, { conversations: [{ driver: "claudeAgent", id: `${owner}-s` }] });
        await srv.automation("PUT", "/v1/threads/{thread}/label", { owner, "work-type": "building" }, { thread: `${owner}-s` });
      }
      await srv.thread("unassigned-s", { conversations: [{ driver: "claudeAgent", id: "unassigned-s" }] });
      await workOn(srv, "claude", MONDAY, now, [{ thread: "alpha-s", percent: 11.02 }, { thread: "gamma-s", percent: 10 }, { thread: "beta-s", percent: 33.4 }, { thread: "unassigned-s", percent: 0.58 }], 55);
      await cover("alpha", "store");
      const ask = (id: string, rest: Partial<StartRequest>): Promise<StartAnswer> => askStart(srv, { "request-id": id, "work-type": "building", models: [CLAUDE_MODEL], ...rest });
      const moves = await readStart(srv, (await ask("moves", { project: "store" })).start);
      assert.deepEqual([moves.status, moves.owner], ["admitted", "alpha"], "on Alpha's loan");
      const waits = await ask("gamma-1", { owner: "gamma" });
      assert.deepEqual([waits.status, (await readStart(srv, waits.start)).status], ["waiting", "waiting"], "while Alpha has its turn");
      // Beta has room of its own, so nobody has the turn any more.
      await cover("beta", "store");
      assert.equal((await readStart(srv, waits.start)).status, "admitted");

      // The same with a restart between the change and the next pass, which another limit holds up here.
      await deleteStart(srv, waits.start);
      await cover("alpha", "store");
      srv.clock.now += MINUTE;
      read(96);
      await srv.broam.look();
      const later = await ask("gamma-2", { owner: "gamma" });
      assert.equal(later.status, "waiting");
      await cover("beta", "store");
      await srv.halt();
      // Within the five minutes for which a budget keeps its turn for a start that has not begun.
      srv.clock.now = now + 3 * MINUTE;
      await srv.restart();
      assert.equal((await readStart(srv, later.start)).status, "admitted");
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

  test("a model is refused only when T3 Code does not have it now, by every name that it takes, on every provider", async () => {
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one);
      const levels = { optionDescriptors: [{ id: "thinking", label: "Thinking", type: "select", role: "reasoning", options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] };
      one.box.providerOverrides.set("claudeAgent", { models: [{ slug: "claude-opus-5-6", name: "Claude Opus 5.6", aliases: ["opus"] }] });
      one.box.providerOverrides.set("antigravity", { models: [{ slug: "gemini-3.8-flash", name: "Gemini 3.8 Flash", capabilities: levels }] });
      one.box.providerOverrides.set("cursor", { models: [{ slug: "cursor-model", name: "Cursor" }] });
      one.box.providerOverrides.set("codex", { models: [] });
    });
    const { box } = srv;
    let last = 0;
    const ask = async (instance: string, model: string): Promise<string> => {
      const answer = await fetch(`${srv.broam.url}/v1/starts`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${srv.token}` }, body: JSON.stringify({ "request-id": `model-${++last}`, owner: "storefront", "work-type": "building", models: [{ "provider-instance": instance, model }] }) });
      const said = (await answer.json()) as AdmittedStart & ErrorAnswer;
      return answer.status === 200 ? said.model.model : said.error.code;
    };
    try {
      await until(async () => (await ask("claudeAgent", "Opus")) === "claude-opus-5-6");
      box.lookedAt.length = 0;
      assert.deepEqual([await ask("antigravity", "gemini-3.8-flash-high"), await ask("codex", "gpt-7"), await ask("cursor", "cursor-model")], ["gemini-3.8-flash-high", "gpt-7", "cursor-model"], "a thinking level, an instance of which nobody knows what it has, and a provider that Broam does not measure");
      assert.deepEqual(box.lookedAt, [], "nothing is asked for a name that is there");
      assert.deepEqual([await ask("antigravity", "gemini-3.8-flash-typo"), await ask("cursor", "absent-model")], ["unknown-model", "unknown-model"]);
      assert.deepEqual(box.lookedAt, ["antigravity", "cursor"], "each is looked at once");

      // What came since T3 Code told of its list last is found when it is asked.
      box.providerOverrides.set("claudeAgent", { models: [{ slug: "claude-opus-6", name: "Claude Opus 6" }] });
      box.providerOverrides.set("claudeAgent_off", { enabled: true });
      assert.deepEqual([await ask("claudeAgent", "claude-opus-6"), await ask("claudeAgent_off", "claude-fable-5-1")], ["claude-opus-6", "claude-fable-5-1"]);

      // Without an answer nobody knows, and the start goes on as if there were no list.
      box.looking = new Promise(() => undefined);
      const began = Date.now();
      assert.equal(await ask("claudeAgent", "claude-opus-7"), "claude-opus-7");
      assert.ok(Date.now() - began < 4500, "within the time that a caller waits");
    } finally {
      await srv.stop();
    }
  });

  /** Two projects of one workspace: a budget covers `shop`, and another the workspace. */
  const covered = (work: (srv: Serving, tools: { readonly left: (budget: string) => Promise<number>; readonly cover: (budget: string, ...projects: string[]) => Promise<unknown>; readonly begin: (start: AdmittedStart, project: string, rest?: object) => Promise<void>; readonly labelOf: (thread: string) => Promise<unknown[]> }) => Promise<void>) => async (): Promise<void> => {
    const srv = await Serving.start(false, (one) => {
      setupManualPools(one);
      for (const project of ["shop", "docs"]) one.box.projects.set(project, project);
      one.box.setThread({ id: "in-shop", project: "shop" });
      one.box.setThread({ id: "in-docs", project: "docs" });
    });
    const names: Record<string, string> = { storefront: "Storefront", docs: "Docs" };
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 20, covers: [{ kind: "project", workspace: srv.box.id, project: "shop" }] } });
      await srv.change("budget.add", { budget: { name: "Docs", product: null, share: 10, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.broam.look();
      await work(srv, {
        left: async (budget) => (await srv.automation<BudgetList>("GET", "/v1/budgets")).budgets.find(({ id }) => id === budget)!.pools.find(({ pool }) => pool.id === "claude/7d")!.left!,
        cover: (budget, ...projects) => srv.change("budget.edit", { budget, name: names[budget]!, covers: projects.map((project) => (project === "*" ? { kind: "workspace", workspace: srv.box.id } : { kind: "project", workspace: srv.box.id, project })) }),
        begin: async (start, project, rest = {}) => {
          const [model, conversation] = [{ instance: "claudeAgent", model: "claude-opus-5-6" }, `conv-${start.start}`];
          srv.box.setThread({ id: start["thread-id"], project, model, runs: [{ id: `run-${start.start}`, status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model, conversation, message: start["message-id"] }], conversations: [{ driver: "claudeAgent", id: conversation }], ...rest });
          assert.equal((await srv.automation<TurnAnswer>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation, thread: start["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 })).action, "begin");
          await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: start["thread-id"] } })).label["work-type"].value === "building");
        },
        labelOf: async (thread) => {
          const { label, budget } = await srv.person("thread", { thread: { workspace: srv.box.id, thread } });
          return [label.owner, label["work-type"].from, budget.id];
        },
      });
    } finally {
      await srv.stop();
    }
  };
  const nobody = { "work-type": "building", models: [CLAUDE_MODEL] } as const;
  /** A start with a model that nobody has on a list yet, so that T3 Code is asked, and what the answer to that waits for. */
  const inQuestion = (srv: Serving) => {
    const looked = Promise.withResolvers<void>();
    srv.box.looking = looked.promise;
    srv.box.providerOverrides.set("claudeAgent", { models: [{ slug: "claude-opus-5-6", name: "Claude Opus 5.6" }, { slug: "claude-opus-6", name: "Claude Opus 6" }] });
    const ask = async (id: string, rest: Partial<StartRequest>, token = srv.token): Promise<{ readonly status: number; readonly body: AdmittedStart & ErrorAnswer }> => {
      const answer = await fetch(`${srv.broam.url}/v1/starts`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ "request-id": id, "work-type": "building", models: [{ "provider-instance": "claudeAgent", model: "claude-opus-6" }], ...rest }) });
      return { status: answer.status, body: (await answer.json()) as AdmittedStart & ErrorAnswer };
    };
    return { ask, answer: () => looked.resolve(), isAsked: (times: number) => until(() => srv.box.lookedAt.length === times) };
  };
  const whom = ({ owner, budget }: StartAnswer): unknown[] => [owner, budget.id, budget.name];

  test("a start without an owner is for what the thread, the delegating thread or the project is for, in this order", covered(async (srv, { cover }) => {
    const of = async (id: string, rest: Partial<StartRequest>): Promise<unknown[]> => whom(await askStart(srv, { "request-id": id, ...nobody, ...rest }));
    const [storefront, docs] = [["storefront", "storefront", "Storefront"], ["docs", "docs", "Docs"]];
    assert.deepEqual(await of("shop", { project: "shop" }), storefront);
    assert.deepEqual(await of("docs", { project: "docs" }), docs, "what covers the workspace");
    assert.deepEqual(await of("thread", { thread: "in-shop", project: "docs" }), storefront);
    assert.deepEqual(await of("delegate", { delegated: true, "for-thread": "in-shop", project: "docs" }), storefront);
    assert.deepEqual(await of("for", { "for-thread": "in-shop", project: "docs" }), docs, "a thread that nobody will record as the one that started it says nothing");
    assert.deepEqual(await of("named", { owner: "storefront/checkout", thread: "in-docs" }), ["storefront/checkout", "storefront", "Storefront"]);
    assert.deepEqual(await of("none", { owner: "unassigned", project: "shop" }), ["unassigned", "unassigned", "Unassigned"]);
    await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "docs" }, { thread: "in-shop" });
    assert.deepEqual(await of("labelled", { thread: "in-shop" }), docs, "its own label comes first, as for any thread");
    await cover("docs");
    assert.deepEqual(await of("nothing", { project: "docs" }), ["unassigned", "unassigned", "Unassigned"]);
    for (const [rest, message] of [[{}, "owner: Name the owner, or the thread or the project that says it."], [{ "for-thread": "in-shop" }, "owner: Name the owner, or the thread or the project that says it."], [{ delegated: true }, "for-thread: A delegated start must name the thread it is for."]] as const) {
      const { error } = await srv.automation<ErrorAnswer>("POST", "/v1/starts", { "request-id": "no", ...nobody, ...rest }, {}, 400);
      assert.deepEqual([error.code, error.message], ["invalid-request", message]);
    }
  }));

  test("a start without an owner sets no owner: what it set aside and its thread follow what a person has a budget cover, also after a restart", covered(async (srv, { left, cover, begin, labelOf }) => {
    const [of, by] = [await left("storefront"), await left("docs")];
    const start = (await askStart(srv, { "request-id": "one", ...nobody, project: "shop" })) as AdmittedStart;
    const aside = of - (await left("storefront"));
    assert.ok(aside > 0);
    // A person moves the project before the work begins.
    await cover("storefront");
    await cover("docs", "*", "shop");
    assert.deepEqual([await left("storefront"), await left("docs")], [of, by - aside]);
    await srv.restart();
    await srv.broam.look();
    assert.deepEqual([await left("storefront"), await left("docs")], [of, by - aside], "after a restart");
    await begin(start, "shop");
    assert.deepEqual(await labelOf(start["thread-id"]), [{ value: "docs", from: "project" }, "thread", "docs"]);
    // And again while it runs.
    await cover("docs", "*");
    await cover("storefront", "shop");
    assert.deepEqual(await labelOf(start["thread-id"]), [{ value: "storefront", from: "project" }, "thread", "storefront"]);
    assert.deepEqual([await left("storefront"), await left("docs")], [of - aside, by]);
    assert.deepEqual(await askStart(srv, { "request-id": "one", ...nobody, project: "shop" }), start, "its answer stays the one that it was decided for");
  }));

  test("what changes while T3 Code looks for a model counts: the cover, the same request, and ready work that is over", covered(async (srv, { cover }) => {
    srv.launch = (id) => (id === "launch-1" ? { id, owner: "docs", workflow: null, providers: null, openPools: new Map([["claude/7d", "release-1"]]) } : null);
    const { ask, answer, isAsked } = inQuestion(srv);
    const asked = [ask("one", { project: "shop" }), ask("one", { project: "shop" }), ask("launch-1", { "launch-id": "launch-1" })];
    await isAsked(3);
    await cover("docs", "*", "shop");
    srv.launch = () => null;
    answer();
    const [one, same, launch] = await Promise.all(asked);
    assert.deepEqual([one!.status, one!.body.status, ...whom(one!.body)], [200, "admitted", "docs", "docs", "Docs"]);
    assert.deepEqual(same, one, "one start");
    assert.deepEqual([launch!.status, launch!.body.error.code], [409, "launch-over"]);
  }));

  test("a workspace that a person removes while T3 Code looks for a model gets no start, and takes no launch with it", covered(async (srv) => {
    const other = await new T3CodeStandIn("docs-box").start();
    try {
      srv.xolotl.keys.set("xol_other", "agents/docs-box");
      const { token } = await srv.join(other, "xol_other");
      srv.launch = (id) => ({ id, owner: "docs", workflow: null, providers: null, openPools: new Map([["claude/7d", "release-1"]]) });
      const { ask, answer, isAsked } = inQuestion(srv);
      const asked = [ask("one", { project: "shop", workflow: "sweep" }), ask("launch-1", { "launch-id": "launch-1" })];
      await isAsked(2);
      const removal = randomUUID();
      await srv.change("workspace.remove", { workspace: srv.box.id }, removal);
      answer();
      assert.deepEqual((await Promise.all(asked)).map(({ status, body }) => [status, body.error.code]), [[401, "unknown-token"], [401, "unknown-token"]]);
      const taken = await askStart(srv, { "request-id": "launch-1", "launch-id": "launch-1", ...nobody }, token);
      assert.equal(taken.status, "admitted", "nobody has the launch");
      await srv.change("change.undo", { undo: removal });
      assert.equal((await srv.person("overview", {})).workflows.length, 0);
    } finally {
      await other.stop();
    }
  }));

  test("Broam can stop while T3 Code looks for a model, and the same request makes the start after that", covered(async (srv) => {
    const { ask, isAsked } = inQuestion(srv);
    const cut = ask("one", { project: "shop" }).then(() => "answered", () => "cut");
    await isAsked(1);
    const began = Date.now();
    await srv.halt();
    assert.ok(Date.now() - began < 2000, "it does not wait for that");
    assert.equal(await cut, "cut");
    srv.box.looking = Promise.resolve();
    await srv.restart();
    await until(() => srv.box.isFollowed);
    assert.equal((await ask("one", { project: "shop" })).body.status, "admitted");
    assert.deepEqual(srv.said, []);
  }));

  test("a named owner is the thread's own, and unassigned as well", covered(async (srv, { begin, labelOf }) => {
    for (const owner of ["docs", "unassigned"]) {
      const start = (await askStart(srv, { "request-id": owner, ...nobody, owner })) as AdmittedStart;
      await begin(start, "shop");
      assert.deepEqual(await labelOf(start["thread-id"]), [{ value: owner, from: "thread" }, "thread", owner]);
    }
  }));

  test("a start that waits without an owner is let in once a person has a budget with room cover its project", covered(async (srv, { cover }) => {
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 0 }] });
    const waits = await askStart(srv, { "request-id": "one", ...nobody, project: "shop" });
    assert.deepEqual([waits.status, ...whom(waits)], ["waiting", "storefront", "storefront", "Storefront"]);
    const poll = readStart(srv, waits.start, 20);
    await cover("storefront");
    const letIn = await poll;
    assert.deepEqual([letIn.status, ...whom(letIn)], ["admitted", "docs", "docs", "Docs"]);
    // The ready list goes by the last start of a workflow, also when what that is for changes while it waits, and never by one before it.
    const owner = async (): Promise<unknown> => (await srv.person("overview", {})).workflows.find(({ workflow }) => workflow === "sweep")?.owner;
    await cover("docs", "*");
    await cover("storefront", "shop");
    const sweeps = await askStart(srv, { "request-id": "two", ...nobody, project: "shop", workflow: "sweep" });
    assert.equal(sweeps.status, "waiting");
    await until(async () => (await owner()) === "storefront");
    await cover("storefront");
    assert.deepEqual(whom(await readStart(srv, sweeps.start)), ["docs", "docs", "Docs"]);
    await until(async () => (await owner()) === "docs");
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "docs" }, pool: null, share: 0 }] });
    await askStart(srv, { "request-id": "three", ...nobody, project: "docs", workflow: "sweep" });
    srv.clock.now += 1;
    await askStart(srv, { "request-id": "four", ...nobody, owner: "storefront", workflow: "sweep" });
    await until(async () => (await owner()) === "storefront");
    await cover("docs");
    await srv.broam.look();
    await sleep(50);
    assert.equal(await owner(), "storefront");
  }));

  test("a launch without an owner is for the owner whose work it is, and a workflow's for what covers its project", covered(async (srv, { begin, labelOf }) => {
    const launches: Record<string, string | null> = { "of-owner": null, "of-workflow": "tidy", "of-workflow-alone": "tidy" };
    srv.launch = (id) => (launches[id] === undefined ? null : { id, owner: "docs", workflow: launches[id] === null ? null : { workspace: srv.box.id, name: "tidy" }, providers: null, openPools: new Map([["claude/7d", "release-1"]]) });
    const launch = async (id: string, rest: Partial<StartRequest>): Promise<AdmittedStart> => (await askStart(srv, { "request-id": id, "launch-id": id, ...nobody, ...rest })) as AdmittedStart;
    const [owners, workflows, alone] = [await launch("of-owner", { project: "shop" }), await launch("of-workflow", { project: "shop", workflow: "tidy" }), await launch("of-workflow-alone", { workflow: "tidy" })];
    assert.deepEqual([owners, workflows, alone].map(({ status, owner }) => [status, owner]), [["admitted", "docs"], ["admitted", "storefront"], ["admitted", "docs"]]);
    for (const one of [owners, workflows, alone]) await begin(one, "shop");
    assert.deepEqual(await labelOf(owners["thread-id"]), [{ value: "docs", from: "thread" }, "thread", "docs"], "its release belongs to the threads with that label");
    assert.deepEqual(await labelOf(workflows["thread-id"]), [{ value: "storefront", from: "project" }, "thread", "storefront"]);
    assert.deepEqual(await labelOf(alone["thread-id"]), [{ value: "docs", from: "thread" }, "thread", "docs"]);
    // A workflow that nobody named an owner for can be marked as ready work, also one that counts for none.
    await askStart(srv, { "request-id": "plain", ...nobody, owner: "unassigned", workflow: "sweep" });
    await until(async () => (await srv.person("overview", {})).workflows.length === 2);
    assert.deepEqual((await srv.person("overview", {})).workflows.map(({ workflow, owner }) => [workflow, owner]).sort(), [["sweep", "unassigned"], ["tidy", "docs"]]);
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
            openPools: new Map([["claude/7d", "release-1"]]),
          };
        }
        if (id === "launch-owner-1") {
          return {
            id,
            owner: "storefront",
            workflow: null,
            providers: null,
            openPools: new Map([["claude/7d", "release-1"]]),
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

      // Another request ID of the same workspace gets the start that has the launch, as long as that can still begin.
      const twice = { "request-id": "launch-wf-1-2", "launch-id": "launch-wf-1", owner: "storefront", "work-type": "review", workflow: "accessibility-pass", models: [CLAUDE_MODEL] } as const;
      assert.deepEqual(await askStart(srv, twice, token2), wfAdmitted);

      // T3 Code refuses the command for good (e.g. exit 11): box2 withdraws the start and asks again with the SAME launch-id and a NEW request-id!
      // Gets brand-new start/thread/command/message IDs, and keeps the launch!
      await deleteStart(srv, wfAdmitted.start, token2);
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
      // Whoever still asks for the old one, by its ID or its request ID, is given the new one.
      assert.deepEqual(await readStart(srv, wfAdmitted.start, undefined, token2), retriedAfterRefusal);
      assert.deepEqual(await askStart(srv, { ...twice, "request-id": "launch-wf-1" }, token2), retriedAfterRefusal);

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

  test("ready work is begun by the first start that is admitted: one that waits takes nothing, the one that has it keeps its command until it is withdrawn, and one whose work was taken out is told so", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    const box2 = await new T3CodeStandIn("docs-box").start();
    try {
      await srv.broam.look();
      srv.xolotl.keys.set("xol_box2", "agents/docs-box");
      const token2 = (await srv.join(box2, "xol_box2")).token;
      await until(() => box2.isFollowed);
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [] } });
      let isThere = true;
      srv.launch = (id) => (isThere && id === "launch-1" ? { id, owner: "storefront", workflow: null, providers: null, openPools: new Map([["claude/7d", "release-1"]]) } : null);
      const ask = (request: string, model: typeof CLAUDE_MODEL | typeof CODEX_MODEL, token: string, status = 200): Promise<unknown> => srv.automation("POST", "/v1/starts", { "request-id": request, "launch-id": "launch-1", owner: "storefront", "work-type": "building", models: [model] }, {}, status, token);
      const code = (answer: unknown): string => (answer as ErrorAnswer).error.code;

      // Codex has nothing to spare, so the first workspace waits, and the second begins the work.
      const waiting = (await ask("launch-1", CODEX_MODEL, srv.token)) as WaitingStart;
      assert.equal(waiting.status, "waiting");
      const first = (await ask("launch-1", CLAUDE_MODEL, token2)) as AdmittedStart;
      assert.equal(first.status, "admitted");
      assert.equal(code(await srv.automation("GET", "/v1/starts/{start}", undefined, { start: waiting.start }, 409)), "launch-taken");
      assert.equal(code(await ask("launch-1", CLAUDE_MODEL, srv.token, 409)), "launch-taken");

      // However long ago that was, another request ID of its workspace gets the same command, which T3 Code begins once.
      srv.clock.now += 3 * HOUR;
      await srv.broam.look();
      assert.deepEqual(await ask("launch-1-b", CLAUDE_MODEL, token2), first);
      assert.equal(code(await ask("launch-1", CLAUDE_MODEL, srv.token, 409)), "launch-taken");
      // Only once its workspace has withdrawn it can another start have the launch.
      await srv.automation("DELETE", "/v1/starts/{start}", undefined, { start: first.start }, 204, token2);
      const second = (await ask("launch-1-b", CLAUDE_MODEL, token2)) as AdmittedStart;
      assert.equal(second.status, "admitted");
      assert.equal(new Set([first, second].flatMap((one) => [one["thread-id"], one["command-id"], one["message-id"]])).size, 6);

      // A person takes the work out while a start waits for it.
      await srv.automation("DELETE", "/v1/starts/{start}", undefined, { start: second.start }, 204, token2);
      const again = (await ask("launch-1-b", CODEX_MODEL, srv.token)) as WaitingStart;
      const poll = srv.automation("GET", "/v1/starts/{start}", undefined, { start: again.start }, 409, srv.token, "?wait=20");
      await sleep(50);
      isThere = false;
      srv.broam.checkGates();
      assert.equal(code(await poll), "launch-over");
      assert.equal(code(await srv.automation("GET", "/v1/starts/{start}", undefined, { start: again.start }, 409)), "launch-over");
      assert.equal(code(await ask("launch-1-b", CODEX_MODEL, srv.token, 409)), "launch-over");
    } finally {
      await box2.stop();
      await srv.stop();
    }
  });

  test("ready work stays with the workspace that has it while that asks for it, also after a day, and where its late thread could not be refused", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    const box2 = await new T3CodeStandIn("docs-box").start();
    try {
      await srv.broam.look();
      srv.xolotl.keys.set("xol_box2", "agents/docs-box");
      const token2 = (await srv.join(box2, "xol_box2")).token;
      await until(() => box2.isFollowed);
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [] } });
      srv.launch = (id) => ({ id, owner: "storefront", workflow: null, providers: null, openPools: new Map([["claude/7d", "release-1"]]) });
      const gets = async (expected: "admitted" | "launch-taken", launch: string, token: string, rest: Partial<StartRequest> = {}, why?: string): Promise<void> => {
        const answer = await srv.automation<StartAnswer | ErrorAnswer>("POST", "/v1/starts", { "request-id": launch, "launch-id": launch, owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL], ...rest }, {}, expected === "admitted" ? 200 : 409, token);
        assert.equal("error" in answer ? answer.error.code : answer.status, expected, why);
      };
      const pass = async (seconds: number): Promise<void> => {
        srv.clock.now += seconds;
        await srv.broam.look();
      };

      await gets("admitted", "asked", srv.token);
      await pass(20 * HOUR);
      await gets("admitted", "asked", srv.token);
      await pass(20 * HOUR);
      await gets("launch-taken", "asked", token2, {}, "its workspace asked for it less than a day ago");
      await pass(4 * HOUR);
      await gets("admitted", "asked", token2);
      await gets("launch-taken", "asked", srv.token);

      // T3 Code makes the ID of a delegate's thread, so nothing says which one is late.
      await gets("admitted", "delegated", srv.token, { delegated: true, "for-thread": "parent" });
      await gets("admitted", "measured", srv.token);
      await pass(2 * DAY);
      await gets("launch-taken", "delegated", token2);
      await srv.change("workspace.hold", { workspace: srv.box.id, held: false });
      await gets("launch-taken", "measured", token2);
      await srv.change("workspace.hold", { workspace: srv.box.id, held: true });
      await gets("admitted", "measured", token2);
    } finally {
      await box2.stop();
      await srv.stop();
    }
  });

  test("ready work is begun only with a model whose every weekly limit has a release, also one whose week has not begun", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one));
    try {
      srv.xolotl.reads.push({ at: srv.clock.now - 30, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + WEEK, length: WEEK }, { name: "7d-fable", used: 0, resetsAt: null, length: WEEK }] });
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Storefront", product: null, share: 0, covers: [] } });
      srv.launch = (id) => ({ id, owner: "storefront", workflow: null, providers: null, openPools: new Map([["claude/7d", "release-1"]]) });
      const body = { "launch-id": "launch-1", owner: "storefront", "work-type": "building" } as const;
      assert.equal((await askStart(srv, { ...body, "request-id": "fable", models: [FABLE_MODEL] })).status, "waiting");
      const other = (await askStart(srv, { ...body, "request-id": "both", models: [FABLE_MODEL, CLAUDE_MODEL] })) as AdmittedStart;
      assert.deepEqual([other.status, other.model], ["admitted", CLAUDE_MODEL]);
    } finally {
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

  test("PR 52 r5091548388: withdrawing a begun start refuses with 409 start-begun naming its thread and preserves its reservation until its final interval is counted", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // Room left on Alpha is 0.4%: Start 1 takes it (0.5% reserved) and begins its run.
      const s1 = (await askStart(srv, { "request-id": "begun-w-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const run1 = "run-begun-w-1";
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: run1, status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-bw-1", message: s1["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-bw-1" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-bw-1", thread: s1["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-bw-1")), false);

      // DELETE on the begun start is refused with 409 start-begun naming its thread, and frees nothing!
      const refused = await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: s1.start }, 409);
      assert.equal(refused.error.code, "start-begun");
      assert.ok(refused.error.message.includes(s1["thread-id"]), `409 message names thread: ${refused.error.message}`);

      // GET still returns 200 admitted with the same IDs, and Start 2 STILL waits because the room was not freed!
      assert.deepEqual(await readStart(srv, s1.start), s1);
      const s2 = (await askStart(srv, { "request-id": "begun-w-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting", "withdrawing a begun start must not free its room for another start");

      // Even after the run finishes, room stays held until the ending interval is counted; once counted (with 0% charged here), room opens for Start 2!
      const endAt = srv.clock.now;
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: run1, status: "completed", askedAt: endAt * 1000, startedAt: endAt * 1000, endedAt: endAt * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-bw-1", message: s1["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-bw-1" }],
      });
      await sleep(30);
      assert.equal((await readStart(srv, s2.start)).status, "waiting", "room stays held until ending interval is counted");

      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, s2.start)).status, "admitted", "room opens once ending interval is counted");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5091548594: reservation belongs to its run (not its thread) in charge shrinking on reused threads and in openNow on loans", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 55, covers: [] } });
      await srv.change("lending.save", { budget: "unassigned", lends: false });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("beta-seed", { conversations: [{ driver: "claudeAgent", id: "beta-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "beta", "work-type": "building" }, { thread: "beta-seed" });
      // 1 full day of usage so lending works; Alpha at 9.2% (0.8% left in share), Beta at 5.8% (total 15% exact).
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 3 * DAY, [
        { thread: "alpha-seed", percent: 9.2 },
        { thread: "beta-seed", percent: 5.8 },
      ], 15);
      await srv.change("lending.save", { budget: "beta", lends: false });

      // Part A: Reused thread with an earlier run in the same interval — unbegun reservation NEVER shrinks, and begun reservation shrinks only by its own time share!
      const reused = "reused-thread-1";
      const conv = reused;
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: reused });
      const intStart = srv.clock.now; // aligned on INTERVAL boundary (MONDAY + 3d)
      srv.clock.now = intStart + 10;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-earlier", status: "running", askedAt: (intStart + 10) * 1000, startedAt: (intStart + 10) * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-earlier" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);
      // Earlier run ends at +130 (120s active in [intStart, intStart+300)).
      srv.clock.now = intStart + 130;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-earlier", status: "completed", askedAt: (intStart + 10) * 1000, startedAt: (intStart + 10) * 1000, endedAt: (intStart + 130) * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-earlier" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);

      // Admit Start 1 reusing `reused` at +150 (0.5% reserved; Alpha has 0.8% left).
      srv.clock.now = intStart + 150;
      const s1 = (await askStart(srv, { "request-id": "reuse-unbegun", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      // Close [intStart, intStart+300) AND then let another run work 0.4% on `reused` in [intStart+300, intStart+600) (> s1.admittedAt, still < 10m!) while Start 1 is STILL unbegun!
      await workOn(srv, "claude", intStart, intStart + INTERVAL, [], 15);
      await workOn(srv, "claude", intStart + INTERVAL, intStart + 2 * INTERVAL, [{ thread: reused, percent: 0.4 }, { thread: "beta-seed", percent: 0.6 }], 16);
      // Alpha ordinary = 9.6%, share left = 0.4%. Unbegun Start 1 MUST still hold its full 0.5% (not shrunk to 0.1% by interval > admittedAt)!
      const s2WhileUnbegun = (await askStart(srv, { "request-id": "reuse-after-unbegun", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2WhileUnbegun.status, "waiting", "earlier run on reused thread must not shrink an unbegun reservation even in an interval starting after admission");

      // Now withdraw s1 and test BEGUN shared-interval time split!
      await deleteStart(srv, s1.start);
      await deleteStart(srv, s2WhileUnbegun.start);
      const int2 = srv.clock.now;
      // Earlier run runs [int2 + 0, int2 + 240] (240s), then Start 3 begins at int2 + 240 and runs past int2 + 300 (60s inside [int2, int2+300)).
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-earlier-2", status: "running", askedAt: int2 * 1000, startedAt: int2 * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-earlier-2" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);
      srv.clock.now = int2 + 240;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-earlier-2", status: "completed", askedAt: int2 * 1000, startedAt: int2 * 1000, endedAt: (int2 + 240) * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-earlier-2" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);

      // Give Alpha share = 10.5 (so after 0.6% interval usage, Alpha ordinary = 10.2%, leaving 0.3% share).
      // Own share of the 0.6% is 60 / (240 + 60) = 0.2 -> shrinks 0.5% reservation by 0.12% to 0.38% > 0.3% share left -> Start 4 MUST wait!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10.5 }] });
      const s3 = (await askStart(srv, { "request-id": "reuse-begun-split", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s3.status, "admitted");
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-earlier-2", status: "completed", askedAt: int2 * 1000, startedAt: int2 * 1000, endedAt: (int2 + 240) * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-earlier-2" },
          { id: "run-s3", status: "running", askedAt: (int2 + 240) * 1000, startedAt: (int2 + 240) * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s3["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: reused, model: "claude-opus-5-6", "waits-for": 2000 });
      // Close [int2, int2+300) with 0.6% on `reused` + 0.4% on `beta-seed` (total 17%) while run-s3 is STILL running!
      await workOn(srv, "claude", int2, int2 + INTERVAL, [{ thread: reused, percent: 0.6 }, { thread: "beta-seed", percent: 0.4 }], 17);
      const s4 = (await askStart(srv, { "request-id": "reuse-after-split", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s4.status, "waiting", "reservation shrinks only by own run's time share (0.12%), keeping 0.38% reserved against 0.3% share left");

      // Raise Alpha share to 10.65% (0.45% left: strictly between 0.38% shrunk reservation and 0.50% unshrunk!) -> proves s3 DID shrink by its 0.12% share in its starting interval!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10.65 }] });
      assert.equal((await readStart(srv, s4.start)).status, "admitted", "begun reservation shrunk by its own 0.12% time share in its starting interval, opening room at 0.45% share left");

      // Finish run-s3 and count its ending interval before Part B.
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s3", status: "completed", askedAt: (int2 + 240) * 1000, startedAt: (int2 + 240) * 1000, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s3["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);
      await deleteStart(srv, s4.start);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 17);

      // Part B: On a loan, neither `turn.check`/`roomOn` nor another run on the SAME thread can bypass an unbegun or begun start reservation in openNow!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10 }] });
      await srv.change("lending.save", { budget: "beta", lends: true });
      const ovLoan = await srv.person("overview", {});
      const openLoan = ovLoan.division.budgets.find((b) => b.id === "alpha")!.pools.find((p) => p.pool === "claude/7d")!.own.loan?.["open-now"] ?? 0;
      assert.ok(openLoan >= 1.5, `Alpha can borrow at least 1.5% (got ${openLoan})`);
      // Leave between 1.05% and 1.45% open before admitting `loanStart` on `reused`:
      // After `loanStart` (0.5%), real openNow is 0.55%..0.95% (< 1%, so `another-provider` MUST NOT be offered on `reused`!),
      // whereas excluding `loanStart` by thread would wrongly see >= 1.05% and offer Claude as another provider!
      const fillers: AdmittedStart[] = [];
      let rem = openLoan;
      while (rem > 1.5) {
        const f = (await askStart(srv, { "request-id": `loan-fill-${fillers.length}`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
        assert.equal(f.status, "admitted");
        fillers.push(f);
        rem -= 0.5;
      }
      const loanStart = (await askStart(srv, { "request-id": "loan-on-reused", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(loanStart.status, "admitted");
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "codex/7d", share: 0 }] });
      await srv.broam.look();

      // 1) While loanStart is UNBEGUN on `reused`, `turn.check` on `reused` (blocked on Codex) sees real openNow < 1% -> MUST NOT offer Claude!
      const checkUnbegun = await srv.person("turn.check", {
        thread: { workspace: srv.box.id, thread: reused },
        project: "shop",
        "provider-instance": "codex",
        model: "gpt-6.2-sol",
      });
      assert.equal(checkUnbegun.blocked?.["another-provider"], null, "unbegun reservation on thread is not excluded from openNow in turn.check/roomOn");

      // 2) Start's OWN run on `reused` begins and passes via its reservation!
      const startConv = "conv-loan-own";
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-loan-own", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: startConv, message: loanStart["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: startConv }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: startConv, thread: reused, model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", startConv)), false, "start's own run passes via its reservation");

      // 3) While `run-loan-own` is RUNNING on `reused`, `turn.check` on `reused` STILL sees openNow < 1% (does NOT exclude `run-loan-own` for the thread)!
      const checkBegun = await srv.person("turn.check", {
        thread: { workspace: srv.box.id, thread: reused },
        project: "shop",
        "provider-instance": "codex",
        model: "gpt-6.2-sol",
      });
      assert.equal(checkBegun.blocked?.["another-provider"], null, "begun reservation on thread is not excluded from openNow for other checks/runs on the same thread");

      // 4) Consume the remaining < 1% with fillers, and verify another turn (`run-person-2`) on `reused` is HELD on Claude!
      let remAfter = rem - 0.5;
      while (remAfter > 0.05) {
        const extra = (await askStart(srv, { "request-id": `loan-fill-extra-${fillers.length}`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
        assert.equal(extra.status, "admitted");
        fillers.push(extra);
        remAfter -= 0.5;
      }
      const personConv2 = "conv-person-reused-2";
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-person-2", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: personConv2, message: "msg-person-2" }],
        conversations: [{ driver: "claudeAgent", id: personConv2 }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: personConv2, thread: reused, model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", personConv2)), true, "different run on reused thread cannot bypass begun start reservation in openNow");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5091548801: once released never back — Broam judges begin expiry and run end strictly on its own clock despite skewed server clocks", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // 1a. Start 0 admitted at T0; Broam's clock advances to T0 + 10m + 5s (keep standing fresh at T0 + 5m, NO settle/review at +10m+5s!).
      // Close Alpha's share to 9.5% so Start 0's late run (with server clock 20s behind Broam's!) arrives BEFORE settleReservations runs and STILL gets refused!
      const t0 = srv.clock.now;
      const s0 = (await askStart(srv, { "request-id": "clock-exp-direct", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s0.status, "admitted");
      await workOn(srv, "claude", t0, t0 + INTERVAL, [], 20); // t0 + 300s (keeps standing current while s0 is still unbegun)
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 9.5 }] });
      srv.clock.now = t0 + 10 * MINUTE + 5; // 605s after s0 admission, standing.at = t0 + 300s (current!)
      const skewedBehind0 = (t0 + 10 * MINUTE - 15) * 1000;
      srv.box.setThread({
        id: s0["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-late-direct", status: "running", askedAt: skewedBehind0, startedAt: skewedBehind0, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-late-direct", message: s0["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-late-direct" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-late-direct", thread: s0["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-late-direct")), true, "matchRun refuses expired start strictly on Broam's clock even before settleReservations and with behind server clock");

      // 1b. Start 1 admitted at T1; Broam's clock advances past 10m -> Start 2 takes the last room -> Start 1's late run with behind server clock also fails!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10 }] });
      const t1 = srv.clock.now;
      const s1 = (await askStart(srv, { "request-id": "clock-exp-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      await workOn(srv, "claude", Math.floor(t1 / INTERVAL) * INTERVAL, Math.floor(t1 / INTERVAL) * INTERVAL + 2 * INTERVAL, [], 20);
      srv.clock.now = t1 + 10 * MINUTE + 5;

      const s2 = (await askStart(srv, { "request-id": "clock-exp-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s2.status, "admitted", "Start 2 takes the room released when Start 1 expired");

      // Close Alpha's share to 9.5% so Start 1 could only pass if it wrongly resurrected its released reservation!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 9.5 }] });
      const skewedBehindBegan = (t1 + 10 * MINUTE - 15) * 1000;
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-late-skew", status: "running", askedAt: skewedBehindBegan, startedAt: skewedBehindBegan, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-late-skew", message: s1["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-late-skew" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-late-skew", thread: s1["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-late-skew")), true, "released reservation never comes back even when server clock is behind Broam's");

      // 2. Start 2's run arrives within 10m on Broam's clock even when T3 Code's clock is 20s AHEAD (> 10m by server clock!) -> admitted!
      srv.clock.now = t1 + 10 * MINUTE + 595; // 590s after s2 admission (within 600s)
      const skewedAheadBegan = (srv.clock.now + 20) * 1000; // > 600s after s2 admission on server clock!
      srv.box.setThread({
        id: s2["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s2-skew", status: "running", askedAt: skewedAheadBegan, startedAt: skewedAheadBegan, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-s2-skew", message: s2["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-s2-skew" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-s2-skew", thread: s2["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-s2-skew")), false, "run arriving within 10m on Broam's clock keeps its reservation despite ahead server clock");

      // 3. When run-s2-skew ends just AFTER an interval boundary on Broam's clock with server clock 20s BEHIND (before boundary),
      // its reservation MUST stay live until Broam's ending interval is counted!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10 }] });
      const boundary = Math.ceil(srv.clock.now / INTERVAL) * INTERVAL;
      srv.clock.now = boundary + 5;
      const skewedBehindEnded = (boundary - 15) * 1000;
      srv.box.setThread({
        id: s2["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s2-skew", status: "completed", askedAt: skewedAheadBegan, startedAt: skewedAheadBegan, endedAt: skewedBehindEnded, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-s2-skew", message: s2["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-s2-skew" }],
      });
      await sleep(30);
      // Count interval ending at `boundary` (NOT the one ending at `boundary + INTERVAL`!).
      await workOn(srv, "claude", boundary - INTERVAL, boundary, [], 20);
      const s3 = (await askStart(srv, { "request-id": "clock-after-end", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s3.status, "waiting", "reservation stays held until Broam's own ending interval is counted, not server clock's earlier interval");
      await workOn(srv, "claude", boundary, boundary + INTERVAL, [], 20);
      assert.equal((await readStart(srv, s3.start)).status, "admitted", "reservation releases once Broam's ending interval is counted");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5091549459 & issue 54: deterministic IDs survive 5-week cleanup and empty store, workflows expire after 5 weeks, and weekly reset settles orphaned reservations", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    const inspectTurnStart = async (id: string): Promise<{ readonly reserved: Readonly<Record<string, number>> } | null> => {
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      let found: { readonly reserved: Readonly<Record<string, number>> } | null;
      try {
        const row = ts.start(id);
        found = row === null ? null : { reserved: row.reserved };
      } finally {
        ts.close();
      }
      await srv.restart();
      await until(() => srv.box.isFollowed);
      return found;
    };
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 20, covers: [] } });

      // 1. Create a workflow start and an orphaned running start (whose run never ends before weekly reset).
      const wf1 = (await askStart(srv, { "request-id": "det-wf-1", owner: "alpha", "work-type": "building", workflow: "nightly-5w", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(wf1.status, "admitted");
      await until(async () => (await srv.person("overview", {})).workflows.some((w) => w.workflow === "nightly-5w"));

      const orphan = (await askStart(srv, { "request-id": "orphan-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(orphan.status, "admitted");
      srv.box.setThread({
        id: orphan["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-orphan", status: "running", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-orphan", message: orphan["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-orphan" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-orphan", thread: orphan["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });

      // 2. Jump past weekly reset (Week 2): orphaned unended reservation must be settled to '{}' in turns.db!
      const week2 = MONDAY + WEEK + HOUR;
      srv.clock.now = week2;
      srv.xolotl.reads.push({ at: week2 - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + 2 * WEEK, length: WEEK }] });
      srv.xolotl.reads.push({ at: week2 - 60, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt: MONDAY + 2 * WEEK, length: WEEK }] });
      await srv.broam.look();
      assert.deepEqual((await inspectTurnStart(orphan.start))?.reserved, {}, "weekly reset durably clears orphaned unended start's reserved column");

      // 3. Jump 5 weeks + 1 hour past the starts: workflow disappears from overview, forget deletes start rows, and restart does not resurrect workflow!
      const after5w = MONDAY + 2 * DAY + 5 * WEEK + HOUR;
      srv.clock.now = after5w;
      srv.xolotl.availableFrom = after5w - HOUR;
      srv.xolotl.reads.push({ at: after5w - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: after5w + WEEK, length: WEEK }] });
      srv.xolotl.reads.push({ at: after5w - 60, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt: after5w + WEEK, length: WEEK }] });
      assert.equal((await srv.person("overview", {})).workflows.some((w) => w.workflow === "nightly-5w"), false, "workflow older than 5 weeks disappears from overview even before next pass");
      await srv.broam.look();
      assert.equal(await inspectTurnStart(wf1.start), null, "5-week forget deletes old start row from turns.db");
      assert.equal(await inspectTurnStart(orphan.start), null, "5-week forget deletes settled orphaned start row from turns.db");
      assert.equal((await srv.person("overview", {})).workflows.some((w) => w.workflow === "nightly-5w"), false, "restart syncPending does not resurrect workflow older than 5 weeks");

      // 4. Replay det-wf-1 AFTER 5-week cleanup -> exact same start ID, thread-id, command-id, and message-id!
      const afterCleanup = (await askStart(srv, { "request-id": "det-wf-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.deepEqual(
        { start: afterCleanup.start, threadId: afterCleanup["thread-id"], commandId: afterCleanup["command-id"], messageId: afterCleanup["message-id"] },
        { start: wf1.start, threadId: wf1["thread-id"], commandId: wf1["command-id"], messageId: wf1["message-id"] },
        "replay after 5-week cleanup derives identical IDs",
      );

      // 5. Delete turns.db completely (empty turn store), restart, and replay det-wf-1 -> STILL identical IDs!
      await srv.halt();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(join(srv.dataDir(), `turns.db${suffix}`), { force: true });
      await srv.restart();
      await until(() => srv.box.isFollowed);
      const afterEmpty = (await askStart(srv, { "request-id": "det-wf-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.deepEqual(
        { start: afterEmpty.start, threadId: afterEmpty["thread-id"], commandId: afterEmpty["command-id"], messageId: afterEmpty["message-id"] },
        { start: wf1.start, threadId: wf1["thread-id"], commandId: wf1["command-id"], messageId: wf1["message-id"] },
        "replay against empty turns.db derives identical IDs",
      );
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5091549055: delegated start replay returns thread-id as soon as Broam sees the delegate begin, surviving restarts", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    desk.open("orch-del", "claude-code");
    const first = (await askStart(srv, {
      "request-id": "del-replay-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-del",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(first.status, "admitted");
    assert.equal(first.dispatch, "delegation");
    assert.equal(first["thread-id"], undefined, "before delegate begins, answer has no thread-id");
    assert.equal("command-id" in first, false);
    assert.equal("message-id" in first, false);

    // Repeat before delegate begins: still no thread-id.
    const beforeBegin = (await askStart(srv, {
      "request-id": "del-replay-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-del",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(beforeBegin["thread-id"], undefined);

    // Delegate begins on T3 Code: repeated POST and GET now both return thread-id (with no command-id or message-id)!
    const childId = delegatedThreadId("del-replay-1");
    desk.open(childId, "claude-code", { parent: "orch-del" });
    const run = desk.send(childId, { createdBy: "agent" });
    assert.equal((await desk.over(childId, run)).status, "completed");

    const afterBeginPost = (await askStart(srv, {
      "request-id": "del-replay-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-del",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(afterBeginPost.start, first.start);
    assert.equal(afterBeginPost.dispatch, "delegation");
    assert.equal(afterBeginPost["thread-id"], childId, "repeated POST returns delegate's thread-id once seen");
    assert.equal("command-id" in afterBeginPost, false);
    assert.equal("message-id" in afterBeginPost, false);
    assert.deepEqual(await readStart(srv, first.start), afterBeginPost, "GET /v1/starts/{start} also returns delegate's thread-id");

    // Survives restart!
    await srv.halt();
    await srv.restart();
    await until(() => srv.box.isFollowed);
    const afterRestart = (await askStart(srv, {
      "request-id": "del-replay-1",
      owner: "storefront",
      "work-type": "review",
      "for-thread": "orch-del",
      delegated: true,
      models: [CLAUDE_MODEL],
    })) as AdmittedDelegation;
    assert.equal(afterRestart["thread-id"], childId, "delegated replay keeps thread-id after restart");
  }));

  test("PR 52 r5091549285: held run keeps the models of its own originating start regardless of newer unbegun or begun starts on the same thread", Holding.with(async (broam, desk) => {
    const { serving: srv } = broam;
    await srv.change("budget.add", { budget: { name: "Checkout", product: "storefront", share: 10, covers: [] } });
    // Storefront owns 10% (total 20 - 10 Checkout) on both pools initially; Checkout also has 10% on Claude.
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "storefront" }, pool: null, share: 20 },
        { target: { kind: "budget", budget: "storefront/checkout" }, pool: null, share: 10 },
      ],
    });

    // 1. Start 1 (Storefront, [Claude, Codex]) begins run-1 on thread-1, then closes Storefront's own slice on Claude AND Codex (keeping Checkout's 10% on Claude!).
    const s1 = (await askStart(srv, {
      "request-id": "r6-multi",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(s1.status, "admitted");
    desk.open(s1["thread-id"], "claude-code");
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 10 },
        { target: { kind: "budget", budget: "storefront/checkout" }, pool: "claude/7d", share: 10 }, // Storefront own = 0, Checkout = 10!
        { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 10 },
        { target: { kind: "budget", budget: "storefront/checkout" }, pool: "codex/7d", share: 10 },  // Storefront own = 0!
      ],
    });
    const run1 = desk.send(s1["thread-id"], { messageId: s1["message-id"] });
    // Note: s1 had a reservation, so run1 passes first; now wake after run1 (continuing s1!) is held on Storefront's closed Claude!
    assert.equal((await desk.over(s1["thread-id"], run1)).status, "completed");
    const heldWake = await desk.wake(s1["thread-id"]);
    assert.equal((await desk.over(s1["thread-id"], heldWake)).failure?.class, "usage_limit");
    await broam.isHeld(s1["thread-id"]);

    // Admit a SECOND start on the SAME thread listing ONLY Claude (under open Checkout) and leave it UNBEGUN!
    const s2Unbegun = (await askStart(srv, {
      "request-id": "r6-single-unbegun",
      owner: "storefront/checkout",
      "work-type": "building",
      thread: s1["thread-id"],
      models: [CLAUDE_MODEL],
    })) as AdmittedStart;
    assert.equal(s2Unbegun.status, "admitted");

    // Now open Codex for Storefront: heldWake belongs to Start 1 ([Claude, Codex]) and MUST move to Codex despite unbegun Start 2!
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 20 }] });
    await until(() => desk.model(s1["thread-id"]).instance === "codex" && desk.runs(s1["thread-id"]).at(-1)?.status === "completed");
    assert.equal(desk.model(s1["thread-id"]).instance, "codex", "unbegun single-provider start does not block earlier multi-provider run from moving");

    // 2. Mirror case: thread-2 had Start A ([Claude, Codex], begun) and then Start B ([Claude] only, begun as run-B).
    // When run-B's wake is held on Claude while Codex is open, it MUST stay on Claude (its own Start B listed only Claude)!
    await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 20 }] });
    const sA = (await askStart(srv, { "request-id": "r6-mirror-a", owner: "storefront", "work-type": "building", models: [CLAUDE_MODEL, CODEX_MODEL] })) as AdmittedStart;
    desk.open(sA["thread-id"], "claude-code");
    const rA = desk.send(sA["thread-id"], { messageId: sA["message-id"], model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over(sA["thread-id"], rA)).status, "completed");

    const sB = (await askStart(srv, { "request-id": "r6-mirror-b", owner: "storefront", "work-type": "building", thread: sA["thread-id"], models: [CLAUDE_MODEL] })) as AdmittedStart;
    const rB = desk.send(sA["thread-id"], { messageId: sB["message-id"], model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over(sA["thread-id"], rB)).status, "completed");

    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 10 },
        { target: { kind: "budget", budget: "storefront/checkout" }, pool: "claude/7d", share: 10 }, // Storefront own = 0 on Claude, 10 on Codex!
      ],
    });
    const heldWakeB = await desk.wake(sA["thread-id"]);
    assert.equal((await desk.over(sA["thread-id"], heldWakeB)).failure?.class, "usage_limit");
    await broam.isHeld(sA["thread-id"]);
    await sleep(500);
    assert.equal(desk.model(sA["thread-id"]).instance, "claudeAgent", "held run of single-provider Start B never borrows earlier Start A's Codex model");
  }));

  test("Issue 53: one FIFO order across review(), GET poll, repeated POST, and new POST whenever room opens", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // Helper: occupy Alpha's single 0.4% room with a holder start, queue A then B, advance clock silently past holder's 10m expiry (without review), and verify A always wins!
      const setupSilentOpening = async (tag: string): Promise<{ readonly a: WaitingStart; readonly b: WaitingStart }> => {
        const holder = (await askStart(srv, { "request-id": `${tag}-hold`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
        assert.equal(holder.status, "admitted");
        srv.clock.now += 1;
        const a = (await askStart(srv, { "request-id": `${tag}-a`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
        assert.equal(a.status, "waiting");
        srv.clock.now += 1;
        const b = (await askStart(srv, { "request-id": `${tag}-b`, owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
        assert.equal(b.status, "waiting");
        // Keep standing current and A & B active at +5m, then advance to +10m+5s so holder expires WITHOUT calling review()!
        srv.clock.now += 5 * MINUTE;
        srv.xolotl.reads.push({ at: srv.clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: MONDAY + WEEK, length: WEEK }] });
        await srv.broam.look();
        assert.equal((await readStart(srv, a.start)).status, "waiting");
        assert.equal((await readStart(srv, b.start)).status, "waiting");
        srv.clock.now += 5 * MINUTE + 5;
        return { a, b };
      };

      // 1. GET poll on B finds the opening -> A gets admitted first, B stays waiting!
      {
        const { a, b } = await setupSilentOpening("poll");
        const pollB = await readStart(srv, b.start);
        assert.equal(pollB.status, "waiting", "polling B first must not jump ahead of older waiting start A");
        const pollA = await readStart(srv, a.start);
        assert.equal(pollA.status, "admitted", "older waiting start A won the opening discovered by B's poll");
        await deleteStart(srv, a.start);
        await deleteStart(srv, b.start);
      }

      // 2. Repeated POST on B finds the opening -> A gets admitted first, B stays waiting!
      {
        const { a, b } = await setupSilentOpening("repeat");
        const repB = await askStart(srv, { "request-id": "repeat-b", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] });
        assert.equal(repB.status, "waiting", "repeating POST for B must not jump ahead of older waiting start A");
        assert.equal((await readStart(srv, a.start)).status, "admitted", "older waiting start A won the opening discovered by B's repeated POST");
        await deleteStart(srv, a.start);
        await deleteStart(srv, b.start);
      }

      // 3. Brand-new POST C finds the opening -> A gets admitted first, C stays waiting!
      {
        const { a, b } = await setupSilentOpening("newpost");
        const newC = await askStart(srv, { "request-id": "newpost-c", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] });
        assert.equal(newC.status, "waiting", "brand-new POST C must not jump ahead of older waiting start A");
        assert.equal((await readStart(srv, a.start)).status, "admitted", "older waiting start A won the opening discovered by new POST C");
        await deleteStart(srv, a.start);
        await deleteStart(srv, b.start);
        await deleteStart(srv, newC.start);
      }

      // 4. An unblocked start on Codex STILL passes while older start A remains blocked on Claude!
      const blockedA = (await askStart(srv, { "request-id": "hol-hold", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(blockedA.status, "admitted");
      const waitingClaude = (await askStart(srv, { "request-id": "hol-claude", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(waitingClaude.status, "waiting");
      const openCodex = (await askStart(srv, { "request-id": "hol-codex", owner: "alpha", "work-type": "building", models: [CODEX_MODEL] })) as AdmittedStart;
      assert.equal(openCodex.status, "admitted", "later unblocked Codex start passes ahead of blocked Claude start");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5092047364: delayed shell updates showing an older run over or idle never end an active run's reservation or run_span, while direct end or a later run does", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    const inspectDb = async (startId: string, threadId: string, runId: string) => {
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      try {
        return { start: ts.start(startId), span: ts.runSpansOfThread(srv.box.id, threadId).find(({ run }) => run === runId) ?? null };
      } finally {
        ts.close();
      }
    };
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // Reused thread runs an earlier run first.
      const reused = "reused-delayed-shell";
      const conv = "conv-delayed-shell";
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: reused });
      const tEarlierBegan = srv.clock.now * 1000;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-prev", status: "running", askedAt: tEarlierBegan, startedAt: tEarlierBegan, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);

      // Admit Start 1 for the last 0.4% room on the reused thread, then delay the ordered shell stream by 350ms while keeping thread detail reads immediate!
      srv.clock.now += 10;
      const s1 = (await askStart(srv, { "request-id": "delayed-s1", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const s2 = (await askStart(srv, { "request-id": "delayed-s2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");

      srv.box.listTakes = () => 350;
      const tEarlierEnd = srv.clock.now * 1000;
      // 1) Publish earlier run's completion (queued 350ms on shell stream),
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-prev", status: "completed", askedAt: tEarlierBegan, startedAt: tEarlierBegan, endedAt: tEarlierEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      // 2) Immediately publish Start 1's new run active (also delayed on shell stream, but visible immediately to hook's detail read!).
      srv.clock.now += 5;
      const tNewBegan = srv.clock.now * 1000;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-prev", status: "completed", askedAt: tEarlierBegan, startedAt: tEarlierBegan, endedAt: tEarlierEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" },
          { id: "run-s1", status: "running", askedAt: tNewBegan, startedAt: tNewBegan, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s1["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      // 3) Hook sees run-s1 FIRST via immediate detail read; DELETE returns 409 start-begun!
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: reused, model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(srv.xolotl.holds.held.includes(sessionDigest("claude-code", conv)), false);
      const delRefused = await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: s1.start }, 409);
      assert.equal(delRefused.error.code, "start-begun");

      // 4) Wait for BOTH delayed shell updates (run-prev completed, then run-s1 active) to arrive and process!
      await sleep(500);
      srv.box.listTakes = () => 0;

      // 5) Inspect persisted state: NEITHER start.runEndedAt NOR run_span.endedAt may have been set by the delayed older update!
      const afterDelay = await inspectDb(s1.start, reused, "run-s1");
      assert.equal(afterDelay.start?.runEndedAt, null, "delayed older shell update must not end start.runEndedAt");
      assert.equal(afterDelay.span?.endedAt, null, "delayed older shell update must not end run_span.endedAt");
      await srv.restart();
      await until(() => srv.box.isFollowed);

      // 6) Count an empty interval while run-s1 is STILL active: Start 2 MUST stay waiting!
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, s2.start)).status, "waiting", "waiter must not be admitted while active run's reservation is still live");

      // 7) Direct completion of run-s1 ends BOTH start and run_span, and counting its ending interval admits Start 2!
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-prev", status: "completed", askedAt: tEarlierBegan, startedAt: tEarlierBegan, endedAt: tEarlierEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" },
          { id: "run-s1", status: "completed", askedAt: tNewBegan, startedAt: tNewBegan, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s1["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(40);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      const s2Admitted = (await readStart(srv, s2.start)) as AdmittedStart;
      assert.equal(s2Admitted.status, "admitted", "Start 2 is admitted once run-s1 directly completes and its interval is counted");

      // 8) Start 2 begins run-s2 on its thread; when the shell list jumps straight to run-s3 without an intermediate run-s2 completion event, Broam inspects thread detail and ends run-s2 by its own completed state!
      const s3 = (await askStart(srv, { "request-id": "delayed-s3", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s3.status, "waiting");
      const tS2 = srv.clock.now * 1000;
      srv.box.setThread({
        id: s2Admitted["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-s2", status: "running", askedAt: tS2, startedAt: tS2, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-s2", message: s2Admitted["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-s2" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-s2", thread: s2Admitted["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      srv.clock.now += 15;
      const tS3 = srv.clock.now * 1000;
      let readS2 = false;
      const prevOnRead = srv.box.onRead;
      srv.box.onRead = (id) => {
        if (id === s2Admitted["thread-id"]) readS2 = true;
        return prevOnRead(id);
      };
      // Jump straight to run-s3 active while run-s2 is completed in thread detail!
      srv.box.setThread({
        id: s2Admitted["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-s2", status: "completed", askedAt: tS2, startedAt: tS2, endedAt: tS3 - 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-s2", message: s2Admitted["message-id"] },
          { id: "run-s3", status: "running", askedAt: tS3, startedAt: tS3, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-s2", message: "msg-later" },
        ],
        conversations: [{ driver: "claudeAgent", id: "conv-s2" }],
      });
      await until(() => readS2);
      srv.box.onRead = prevOnRead;
      await sleep(30);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, s3.start)).status, "admitted", "when shell list skips straight to run-s3, thread detail read ends run-s2 by its own final state and frees room after its interval");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5092036727: seen delegated start survives 5-week cleanup and archive while child exists, and goes when child is deleted or workspace is removed", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    const readRow = async (startId: string) => {
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      let row;
      try {
        row = ts.start(startId);
      } finally {
        ts.close();
      }
      await srv.restart();
      await until(() => srv.box.isFollowed);
      return row;
    };
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 30, covers: [] } });

      // 1. Seen delegated start + unseen delegated start + ordinary caller start (controls).
      const delSeen = (await askStart(srv, { "request-id": "del-keep-5w", owner: "alpha", "work-type": "review", "for-thread": "orch-5w", delegated: true, models: [CLAUDE_MODEL] })) as AdmittedDelegation;
      const delUnseen = (await askStart(srv, { "request-id": "del-unseen-5w", owner: "alpha", "work-type": "review", "for-thread": "orch-5w", delegated: true, models: [CLAUDE_MODEL] })) as AdmittedDelegation;
      const callerOld = (await askStart(srv, { "request-id": "caller-old-5w", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      const childId = delegatedThreadId("del-keep-5w");
      const beganMs = srv.clock.now * 1000;
      srv.box.setThread({
        id: childId,
        project: "shop",
        parent: "orch-5w",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-del-5w", status: "completed", askedAt: beganMs, startedAt: beganMs, endedAt: beganMs + 2000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-del-5w", message: "msg-del-5w", createdBy: "agent" }],
        conversations: [{ driver: "claudeAgent", id: "conv-del-5w" }],
      });
      await until(async () => ((await readStart(srv, delSeen.start)) as AdmittedDelegation)["thread-id"] === childId);

      // 2. Advance 5 weeks + 1 hour, run routine cleanup, restart: seen delegate MUST survive and still return thread-id!
      const after5w = MONDAY + 2 * DAY + 5 * WEEK + HOUR;
      srv.clock.now = after5w;
      srv.xolotl.availableFrom = after5w - HOUR;
      srv.xolotl.reads.push({ at: after5w - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: after5w + WEEK, length: WEEK }] });
      srv.xolotl.reads.push({ at: after5w - 60, provider: "codex", windows: [{ name: "7d", used: 0, resetsAt: after5w + WEEK, length: WEEK }] });
      await srv.broam.look();
      await srv.halt();
      await srv.restart();
      await until(() => srv.box.isFollowed);

      // Replay in a replacement provider session after 5-week cleanup STILL returns thread-id so caller never delegates again!
      const replayedPost = (await askStart(srv, { "request-id": "del-keep-5w", owner: "alpha", "work-type": "review", "for-thread": "orch-5w", delegated: true, models: [CLAUDE_MODEL] })) as AdmittedDelegation;
      assert.equal(replayedPost.start, delSeen.start);
      assert.equal(replayedPost.dispatch, "delegation");
      assert.equal(replayedPost["thread-id"], childId, "seen delegated start still returns child thread-id after 5-week cleanup and restart");
      assert.equal(((await readStart(srv, delSeen.start)) as AdmittedDelegation)["thread-id"], childId);

      // Controls: unseen delegated start and ordinary caller start WERE pruned by 5-week cleanup!
      assert.equal(await readRow(delUnseen.start), null, "unseen delegated start is still pruned at 5 weeks");
      assert.equal(await readRow(callerOld.start), null, "ordinary caller start is still pruned at 5 weeks");

      // 3. Archiving the child still keeps it (T3 Code still has the archived thread)!
      srv.box.setThread({
        id: childId,
        project: "shop",
        parent: "orch-5w",
        isArchived: true,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-del-5w", status: "completed", askedAt: beganMs, startedAt: beganMs, endedAt: beganMs + 2000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-del-5w", message: "msg-del-5w", createdBy: "agent" }],
        conversations: [{ driver: "claudeAgent", id: "conv-del-5w" }],
      });
      await sleep(50);
      assert.equal(((await readStart(srv, delSeen.start)) as AdmittedDelegation)["thread-id"], childId, "archived child thread still exists in T3 Code and keeps its delegated start");

      // 4. Deleting the child thread from T3 Code (live thread.removed + 404 on read) removes the delegated start row!
      srv.box.deleteThread(childId);
      await until(async () => {
        const res = await fetch(`${srv.broam.url}/v1/starts/${encodeURIComponent(delSeen.start)}`, { headers: { authorization: `Bearer ${srv.token}` } });
        return res.status === 404;
      }, 5000);
      assert.equal(await readRow(delSeen.start), null, "deleting child thread removes its delegated start row");

      // 5. Offline deletion (deleted while Broam was stopped) is also cleaned up on reconnect via isWhole inspection!
      const delOff = (await askStart(srv, { "request-id": "del-offline-del", owner: "alpha", "work-type": "review", "for-thread": "orch-5w", delegated: true, models: [CLAUDE_MODEL] })) as AdmittedDelegation;
      const offChild = delegatedThreadId("del-offline-del");
      srv.box.setThread({
        id: offChild,
        project: "shop",
        parent: "orch-5w",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-del-off", status: "completed", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: srv.clock.now * 1000 + 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-off", message: "msg-off", createdBy: "agent" }],
        conversations: [{ driver: "claudeAgent", id: "conv-off" }],
      });
      await until(async () => ((await readStart(srv, delOff.start)) as AdmittedDelegation)["thread-id"] === offChild);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 0);
      await srv.halt();
      srv.box.threads.delete(offChild);
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await until(async () => {
        const res = await fetch(`${srv.broam.url}/v1/starts/${encodeURIComponent(delOff.start)}`, { headers: { authorization: `Bearer ${srv.token}` } });
        return res.status === 404;
      }, 5000);
      assert.equal(await readRow(delOff.start), null, "child deleted while Broam was stopped has its delegated start removed after reconnect");

      // 6. Permanent workspace removal deletes a seen delegated start even while the child stays in T3 Code!
      const delWs = (await askStart(srv, { "request-id": "del-ws-rem", owner: "alpha", "work-type": "review", "for-thread": "orch-5w", delegated: true, models: [CLAUDE_MODEL] })) as AdmittedDelegation;
      const wsChild = delegatedThreadId("del-ws-rem");
      srv.box.setThread({
        id: wsChild,
        project: "shop",
        parent: "orch-5w",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-del-ws", status: "completed", askedAt: srv.clock.now * 1000, startedAt: srv.clock.now * 1000, endedAt: srv.clock.now * 1000 + 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-ws", message: "msg-ws", createdBy: "agent" }],
        conversations: [{ driver: "claudeAgent", id: "conv-ws" }],
      });
      await until(async () => ((await readStart(srv, delWs.start)) as AdmittedDelegation)["thread-id"] === wsChild);
      await srv.change("workspace.remove", { workspace: srv.box.id });
      srv.clock.now += 15 * MINUTE;
      srv.xolotl.reads.push({ at: srv.clock.now - 60, provider: "claude", windows: [{ name: "7d", used: 0, resetsAt: after5w + WEEK, length: WEEK }] });
      await srv.broam.look();
      await srv.halt();
      const tsAfterRem = new TurnStore(srv.dataDir());
      try {
        assert.equal(tsAfterRem.start(delWs.start), null, "permanent workspace removal deletes seen delegated start row");
      } finally {
        tsAfterRem.close();
      }
    } finally {
      await srv.stop();
    }
  });

  test("Issue 53 comment 8202471371: withdrawn start asked for again queues anew at the back of the line (later second and same second)", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // Case 1: Withdraw A, advance clock +5s, re-POST A -> B wins the next opening, A stays waiting!
      const hold1 = (await askStart(srv, { "request-id": "wq-hold-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(hold1.status, "admitted");
      srv.clock.now += 1;
      const a1 = (await askStart(srv, { "request-id": "wq-a-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a1.status, "waiting");
      srv.clock.now += 1;
      const b1 = (await askStart(srv, { "request-id": "wq-b-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(b1.status, "waiting");

      srv.clock.now += 5;
      await deleteStart(srv, a1.start);
      const a1Requeued = (await askStart(srv, { "request-id": "wq-a-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a1Requeued.status, "waiting");
      assert.equal(a1Requeued.start, a1.start, "re-queued start keeps deterministic start ID");

      await deleteStart(srv, hold1.start);
      assert.equal((await readStart(srv, b1.start)).status, "admitted", "older active waiter B wins over withdrawn-and-requeued A");
      assert.equal((await readStart(srv, a1.start)).status, "waiting", "withdrawn-and-requeued A stays waiting behind B");
      await deleteStart(srv, b1.start);
      await deleteStart(srv, a1.start);

      // Case 2: Exact SAME second (clock does NOT advance between queuing A, queuing B, withdrawing A, and re-POSTing A)!
      const hold2 = (await askStart(srv, { "request-id": "wq-hold-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(hold2.status, "admitted");
      const a2 = (await askStart(srv, { "request-id": "wq-a-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      const b2 = (await askStart(srv, { "request-id": "wq-b-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a2.status, "waiting");
      assert.equal(b2.status, "waiting");
      await deleteStart(srv, a2.start);
      const a2Requeued = (await askStart(srv, { "request-id": "wq-a-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(a2Requeued.status, "waiting");
      assert.equal(a2Requeued.start, a2.start);

      await deleteStart(srv, hold2.start);
      assert.equal((await readStart(srv, b2.start)).status, "admitted", "same-second withdraw+requeue still puts A behind B");
      assert.equal((await readStart(srv, a2.start)).status, "waiting", "A remains waiting behind B even when requeued in the same second");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 r5092322113: queued, cancelled-before-start, and unknown-status runs never end an active run or create spans, archived threads are read like any other, and deleted threads end active runs", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    const inspectDb = async (startId: string, threadId: string, runId: string) => {
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      let res;
      try {
        const spans = ts.runSpansOfThread(srv.box.id, threadId);
        res = { start: ts.start(startId), span: spans.find(({ run }) => run === runId) ?? null, spanIds: spans.map(({ run }) => run) };
      } finally {
        ts.close();
      }
      await srv.restart();
      await until(() => srv.box.isFollowed);
      return res;
    };
    const awaitDetailRead = async (threadId: string, trigger: () => void): Promise<void> => {
      let read = false;
      const prev = srv.box.onRead;
      srv.box.onRead = (id) => {
        if (id === threadId) read = true;
        return prev(id);
      };
      try {
        trigger();
        await until(() => read, 5000);
      } finally {
        srv.box.onRead = prev;
      }
      await sleep(30);
    };
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 20, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // 1. Alpha admits Start 1 on reused thread t-r3 (taking Alpha's last 0.4% room); Alpha Start Wait waits; Start 1 begins run-s1.
      const reused = "reused-r3-queued-cancel";
      const conv = "conv-r3";
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: reused });
      const s1 = (await askStart(srv, { "request-id": "r3-s1", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const sWait = (await askStart(srv, { "request-id": "r3-wait", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(sWait.status, "waiting");

      const t1 = srv.clock.now * 1000;
      const runS1 = { id: "run-s1", status: "running" as const, askedAt: t1, startedAt: t1, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s1["message-id"] };
      srv.box.setThread({ id: reused, project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" }, runs: [runS1], conversations: [{ driver: "claudeAgent", id: conv }] });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: reused, model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal((await srv.automation<ErrorAnswer>("DELETE", "/v1/starts/{start}", undefined, { start: s1.start }, 409)).error.code, "start-begun");

      // 2. Reviewer case 1: Beta admits a second start on the SAME thread and queues run-q behind active run-s1!
      const sBeta = (await askStart(srv, { "request-id": "r3-beta-queued", owner: "beta", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(sBeta.status, "admitted");
      srv.clock.now += 10;
      const tQ = srv.clock.now * 1000;
      await awaitDetailRead(reused, () => {
        srv.box.setThread({
          id: reused,
          project: "shop",
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          runs: [
            runS1,
            { id: "run-q", status: "queued", askedAt: tQ, startedAt: null, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: null, message: sBeta["message-id"] },
          ],
          conversations: [{ driver: "claudeAgent", id: conv }],
        });
      });

      const afterQueued = await inspectDb(s1.start, reused, "run-s1");
      assert.equal(afterQueued.start?.runEndedAt, null, "queued run behind active run must not end active start");
      assert.equal(afterQueued.span?.endedAt, null, "queued run behind active run must not end active run_span");
      assert.deepEqual(afterQueued.spanIds, ["run-s1"], "queued run creates no run_span");
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, sWait.start)).status, "waiting", "Alpha waiter stays waiting while run-s1 is still active behind queued run");

      // 3. Reviewer case 2: Cancel run-q before it starts AND add an unknown future status run behind active run-s1!
      srv.clock.now += 10;
      const tCanc = srv.clock.now * 1000;
      await awaitDetailRead(reused, () => {
        srv.box.setThread({
          id: reused,
          project: "shop",
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          runs: [
            runS1,
            { id: "run-q", status: "cancelled", askedAt: tQ, startedAt: null, endedAt: tCanc, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: null, message: sBeta["message-id"] },
            { id: "run-unknown", status: "paused_custom", askedAt: tCanc, startedAt: null, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: null, message: "msg-unknown" },
          ],
          conversations: [{ driver: "claudeAgent", id: conv }],
        });
      });

      const afterCancelled = await inspectDb(s1.start, reused, "run-s1");
      assert.equal(afterCancelled.start?.runEndedAt, null, "cancelled-before-start run behind active run must not end active start");
      assert.equal(afterCancelled.span?.endedAt, null, "cancelled-before-start run behind active run must not end active run_span");
      assert.deepEqual(afterCancelled.spanIds, ["run-s1"], "cancelled-before-start and unknown-status runs create no run_span");
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, sWait.start)).status, "waiting", "Alpha waiter still waits after cancelled-before-start run behind active run");

      // 4. Archived thread is read like any other: archiving t-r3 while run-s1 is active triggers a real detail read (since sBeta is still unbegun on it) and leaves run-s1 open until run-s1 gets its own final state!
      srv.clock.now += 10;
      await awaitDetailRead(reused, () => {
        srv.box.setThread({
          id: reused,
          project: "shop",
          isArchived: true,
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          runs: [
            runS1,
            { id: "run-q", status: "cancelled", askedAt: tQ, startedAt: null, endedAt: tCanc, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: null, message: sBeta["message-id"] },
          ],
          conversations: [{ driver: "claudeAgent", id: conv }],
        });
      });
      // Beta's cancelled-before-start run still never began even on the archived thread, so withdrawing sBeta succeeds with 204!
      await deleteStart(srv, sBeta.start);
      const afterArchive = await inspectDb(s1.start, reused, "run-s1");
      assert.equal(afterArchive.start?.runEndedAt, null, "archiving a thread with an active run must not end that run");
      assert.equal(afterArchive.span?.endedAt, null, "archiving a thread with an active run must not end its run_span");
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, sWait.start)).status, "waiting", "Alpha waiter still waits while archived thread's run is still active");

      // Finishing run-s1 on the archived thread ends run-s1 by its own final state and admits sWait once its ending interval is counted!
      srv.clock.now += 10;
      srv.box.setThread({
        id: reused,
        project: "shop",
        isArchived: true,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { ...runS1, status: "completed", endedAt: srv.clock.now * 1000 },
          { id: "run-q", status: "cancelled", askedAt: tQ, startedAt: null, endedAt: tCanc, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: null, message: sBeta["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(40);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      const sWaitAdmitted = (await readStart(srv, sWait.start)) as AdmittedStart;
      assert.equal(sWaitAdmitted.status, "admitted", "Alpha waiter is admitted once run-s1 reaches a final state on the archived thread and its interval is counted");

      // 5. Deleting a thread DOES end its active run and frees its room after its ending interval!
      const sAfterDel = (await askStart(srv, { "request-id": "r3-after-del", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(sAfterDel.status, "waiting");
      const tDel = srv.clock.now * 1000;
      srv.box.setThread({
        id: sWaitAdmitted["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-to-delete", status: "running", askedAt: tDel, startedAt: tDel, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-del", message: sWaitAdmitted["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: "conv-del" }],
      });
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-del", thread: sWaitAdmitted["thread-id"], model: "claude-opus-5-6", "waits-for": 2000 });
      srv.clock.now += 10;
      srv.box.deleteThread(sWaitAdmitted["thread-id"]);
      await sleep(40);
      await workOn(srv, "claude", srv.clock.now, srv.clock.now + INTERVAL, [], 20);
      assert.equal((await readStart(srv, sAfterDel.start)).status, "admitted", "deleting a thread ends its active run and admits the next waiter once its interval is counted");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 Round 6 r5093404954: a t3c start (default createdBy=user) on a reused thread with an owed question preserves owed and dispatches broam:asked:<n>", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    const { box } = srv;
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 20 },
        { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 20 },
      ],
    });
    const tid = "reused-owed-t3c";
    desk.open(tid, "claude-code", { conversation: "conv-reused-owed" });
    const first = desk.send(tid);
    assert.equal((await desk.over(tid, first)).status, "completed");
    await until(async () => (await srv.broam.look(), (await srv.person("thread", { thread: { workspace: box.id, thread: tid } })).used.some((u) => u.thread > 0)));

    // Close Claude (keeping Codex open), hold the thread on Claude, and finish a need.ask question -> state is `owed`.
    await broam.shareOn("claude/7d", 0);
    const heldRun = desk.send(tid);
    assert.equal((await desk.over(tid, heldRun)).failure?.class, "usage_limit");
    await broam.isHeld(tid);
    const viewBefore = await srv.person("thread", { thread: { workspace: box.id, thread: tid } });
    const askChangeId = randomUUID();
    const askMsg = `broam:need:${askChangeId}:${viewBefore["held-run"]!}:message`;
    await srv.change("need.ask", { thread: { workspace: box.id, thread: tid }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": viewBefore["held-run"]! }, askChangeId);
    await until(() => desk.runs(tid).some((r) => r.message === askMsg && r.endedAt !== null));

    // Admit a separate start on the SAME reused thread on open Codex and dispatch with t3c's default createdBy = "user"!
    const sCodex = (await askStart(srv, {
      "request-id": "r6-t3c-on-owed",
      owner: "storefront",
      "work-type": "building",
      thread: tid,
      models: [CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(sCodex.status, "admitted");
    // Omit createdBy so it uses T3 Code's / t3c's default "user", matching `t3c thread start`!
    const startRun = desk.send(tid, { messageId: sCodex["message-id"], model: { instance: "codex", model: "gpt-6.2-sol" } });
    assert.equal((await desk.over(tid, startRun)).status, "completed");
    await sleep(60);

    // Wait for Broam to dispatch `broam:asked:<n>` on open Codex (or once Claude opens): the owed question MUST NOT have been erased!
    await broam.shareOn("claude/7d", 20);
    await until(() => desk.runs(tid).some((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null), 10_000);
    const carryRun = desk.runs(tid).find((r) => r.message.startsWith("broam:asked:"))!;
    assert.equal(carryRun.status, "completed", "owed question survived t3c start with createdBy=user and dispatched broam:asked:<n>");
  }, (srv) => {
    srv.askHoldAfter = 120;
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    for (const i of [0, 1, 2, 3]) {
      srv.xolotl.log.push({ at: base - INTERVAL + 10 + i * 5, client: "agents/build-box", session: sessionDigest("claude-code", "conv-reused-owed"), provider: "claude", model: "claude-opus-5-6", price: 0.5 });
    }
    srv.xolotl.log.push({ at: base - INTERVAL + 10, client: "agents/other", session: "other-c", provider: "claude", model: "claude-opus-5-6", price: 18 });
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
  }));

  test("PR 52 Round 6 r5093405074: a held broam:asked:<n> carry-on keeps Start A's allowed models even after Start B ran between question and carry-on", Holding.with(async (broam, desk) => {
    const srv = broam.serving;
    const { box } = srv;
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    box.setLimits({ readAt: base - 1, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 20, resetsAt: srv.clock.now + 3 * DAY + 17 }] });
    await srv.change("shares.save", {
      changes: [
        { target: { kind: "budget", budget: "storefront" }, pool: "claude/7d", share: 20 },
        { target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 0 },
        { target: { kind: "budget", budget: "storefront" }, pool: "antigravity/gemini-weekly", share: 0 },
      ],
    });

    // 1. Start A lists [Claude, Codex]; runs on Claude, completes first turn, gets held on Claude on its follow-up run.
    const startA = (await askStart(srv, {
      "request-id": "r6-start-a",
      owner: "storefront",
      "work-type": "building",
      models: [CLAUDE_MODEL, CODEX_MODEL],
    })) as AdmittedStart;
    assert.equal(startA.status, "admitted");
    const tid = startA["thread-id"];
    desk.open(tid, "claude-code", { conversation: "conv-carry-models" });
    const rA1 = desk.send(tid, { messageId: startA["message-id"], model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    assert.equal((await desk.over(tid, rA1)).status, "completed");
    await until(async () => (await srv.broam.look(), (await srv.person("thread", { thread: { workspace: box.id, thread: tid } })).used.some((u) => u.thread > 0)));

    await broam.shareOn("claude/7d", 0);
    const rA2 = desk.resume(tid);
    assert.equal((await desk.over(tid, rA2)).failure?.class, "usage_limit");
    await broam.isHeld(tid);
    const vHeld = await srv.person("thread", { thread: { workspace: box.id, thread: tid } });
    const heldRun = vHeld["held-run"]!;

    // 2. Ask a question about Start A's held run -> question finishes and becomes `owed`.
    const askChangeId = randomUUID();
    const askMsg = `broam:need:${askChangeId}:${heldRun}:message`;
    await srv.change("need.ask", { thread: { workspace: box.id, thread: tid }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRun }, askChangeId);
    await until(() => desk.runs(tid).some((r) => r.message === askMsg && r.endedAt !== null));

    // 3. Admit Start B on the SAME thread listing [Claude, Antigravity] (agent-authored) and run it on open Antigravity between the question and its carry-on!
    await broam.shareOn("antigravity/gemini-weekly", 20);
    const startB = (await askStart(srv, {
      "request-id": "r6-start-b",
      owner: "storefront",
      "work-type": "building",
      thread: tid,
      models: [CLAUDE_MODEL, ANTI_MODEL],
    })) as AdmittedStart;
    assert.equal(startB.status, "admitted");
    assert.equal(startB.model["provider-instance"], "antigravity");
    // Pause any `broam:asked:` dispatch right before its hook runs so we can close Claude and hold the carry-on cleanly on Claude!
    await broam.shareOn("antigravity/gemini-weekly", 0);
    // Run Start B's already-admitted message on Antigravity (wait: reopen Antigravity for Start B's run, then close it after Start B finishes, with a tiny hold on asked dispatch).
    const holdCarryDispatch = Promise.withResolvers<void>();
    let sawCarryDispatch = false;
    desk.onDispatchedScript = (sent) => {
      if (sent.messageId.startsWith("broam:asked:")) {
        sawCarryDispatch = true;
        return { prepares: holdCarryDispatch.promise };
      }
      return {};
    };
    await broam.shareOn("antigravity/gemini-weekly", 20);
    const rB = desk.send(tid, { messageId: startB["message-id"], createdBy: "agent", model: { instance: "antigravity", model: "gemini-3.8-flash" } });
    assert.equal((await desk.over(tid, rB)).status, "completed");

    // Switch back to Claude via a person-free route? Even cleaner: wait for broam:asked: to dispatch (on open Antigravity or Claude),
    // actually since rB ran on Antigravity and Antigravity is open, broam:asked: dispatches on Antigravity unless Antigravity closes first!
    // Close Antigravity, open Claude so broam:asked: dispatches on Claude, then close Claude before carry-on's hook runs!
    await broam.shareOn("antigravity/gemini-weekly", 0);
    // Wait: if broam:asked: already dispatched while Antigravity was open, close Antigravity so it gets held on Antigravity, OR verify it never auto-moves to Antigravity!
    if (!sawCarryDispatch) {
      await broam.shareOn("claude/7d", 20);
      await until(() => sawCarryDispatch, 10_000);
      await broam.shareOn("claude/7d", 0);
    }
    // Release the preparing carry-on now that BOTH Claude and Antigravity (and Codex) are closed -> carry-on is held!
    holdCarryDispatch.resolve();
    await until(() => desk.runs(tid).some((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null), 10_000);
    const carryRun = desk.runs(tid).find((r) => r.message.startsWith("broam:asked:") && r.endedAt !== null)!;
    assert.equal(carryRun.failure?.class, "usage_limit", "carry-on run is held on closed provider");
    await broam.isHeld(tid);

    // If carry-on was held on Antigravity (because Antigravity was still open right as rB finished), note that BOTH Start A and Start B allow Claude,
    // while ONLY Start B allows Antigravity and ONLY Start A allows Codex!
    // Test 1: Open ONLY Antigravity (Start B's provider) while keeping Claude and Codex closed -> carry-on MUST NOT auto-move to Antigravity!
    if (desk.model(tid).instance !== "antigravity") {
      await broam.shareOn("antigravity/gemini-weekly", 20);
      await sleep(300);
      await srv.broam.look();
      assert.equal(
        desk.dispatched.some((d) => d.threadId === tid && d.commandId.startsWith("broam:auto-move:") && d.modelSelection?.instanceId === "antigravity"),
        false,
        "held broam:asked:<n> carry-on must NEVER auto-move to Start B's Antigravity model",
      );
    }

    // Test 2: Open Codex (Start A's provider) -> carry-on MUST auto-move to Codex!
    await broam.shareOn("codex/7d", 20);
    await until(() => desk.dispatched.some((d) => d.threadId === tid && d.commandId.startsWith("broam:auto-move:") && d.modelSelection?.instanceId === "codex"), 10_000);
    assert.equal(
      desk.dispatched.some((d) => d.threadId === tid && d.commandId.startsWith("broam:auto-move:") && d.modelSelection?.instanceId === "antigravity"),
      false,
      "carry-on never picked Start B's Antigravity model",
    );
  }, (srv) => {
    srv.askHoldAfter = 120;
    const base = Math.floor(srv.clock.now / INTERVAL) * INTERVAL;
    const resetsAt = srv.clock.now + 3 * DAY + 17;
    srv.xolotl.availableFrom = base - 2 * INTERVAL;
    for (const [agent, prov, model] of [["claude-code", "claude", "claude-opus-5-6"], ["codex", "codex", "gpt-6.2-sol"], ["antigravity", "cloudcode-pa.googleapis.com", "gemini-3.8-flash"]] as const) {
      for (const i of [0, 1, 2, 3]) {
        srv.xolotl.log.push({ at: base - INTERVAL + 10 + i * 5, client: "agents/build-box", session: sessionDigest(agent, "conv-carry-models"), provider: prov, model, price: 0.5 });
      }
      srv.xolotl.log.push({ at: base - INTERVAL + 10, client: "agents/other", session: `other-${agent}`, provider: prov, model, price: 18 });
    }
    srv.xolotl.reads.length = 0;
    for (const p of ["claude", "codex"]) {
      srv.xolotl.reads.push({ at: base - 2 * INTERVAL, provider: p, windows: [{ name: "7d", used: 0, resetsAt, length: WEEK }] });
      srv.xolotl.reads.push({ at: base - 1, provider: p, windows: [{ name: "7d", used: 20, resetsAt, length: WEEK }] });
    }
    srv.box.limits = { readAt: base - 2 * INTERVAL, windows: [{ id: "gemini-weekly", minutes: WEEK / MINUTE, used: 0, resetsAt }] };
  }));

  test("PR 52 Round 6 r5093405197: preparing start run across restart cancelled before starting creates no run_span and keeps runId null", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      await workOn(srv, "claude", MONDAY + 2 * DAY, MONDAY + 2 * DAY + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);

      // 1. Admit S1 taking Alpha's last 0.4% room; S2 waits.
      const s1 = (await askStart(srv, { "request-id": "r6-prep-1", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const s2 = (await askStart(srv, { "request-id": "r6-prep-2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");

      // 2. Stop Broam, put S1's run in status = "preparing" with startedAt = null (never begun!), and restart Broam.
      await srv.halt();
      const tPrep = srv.clock.now * 1000;
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{
          id: "run-prep-only",
          status: "preparing",
          askedAt: tPrep,
          startedAt: null,
          endedAt: null,
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          conversation: null,
          message: s1["message-id"],
        }],
      });
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await srv.broam.look();

      // 3. Cancel preparation before any hook or provider work!
      srv.clock.now += 15;
      srv.box.setThread({
        id: s1["thread-id"],
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{
          id: "run-prep-only",
          status: "cancelled",
          askedAt: tPrep,
          startedAt: null,
          endedAt: srv.clock.now * 1000,
          model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          conversation: null,
          message: s1["message-id"],
        }],
      });
      await sleep(50);
      await srv.broam.look();

      // 4. Inspect TurnStore: S1 must still have runId = null AND run_span must have ZERO rows for run-prep-only!
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      try {
        assert.equal(ts.start(s1.start)?.runId, null, "cancelled preparation must leave start.runId null");
        assert.deepEqual(ts.runSpansOfThread(srv.box.id, s1["thread-id"]), [], "cancelled preparation must create no run_span");
        assert.equal(ts.runSpans().some((one) => one.run === "run-prep-only"), false, "runSpans() must contain no row for cancelled preparation");
        assert.equal(ts.decided(srv.box.id, "run-prep-only"), null, "preparing run with no start evidence must not be pre-admitted");
      } finally {
        ts.close();
      }

      // 5. Restart Broam and withdraw S1 cleanly (204) -> S2 admits!
      await srv.restart();
      await until(() => srv.box.isFollowed);
      await deleteStart(srv, s1.start);
      assert.equal((await readStart(srv, s2.start)).status, "admitted", "withdrawing unbegun S1 after cancelled preparation admits S2");
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 Round 7 r5093613330: held and draft question spans classify from message ID in both look/hook orders, while refused and unasked questions draw zero reserve", async () => {
    const startAt = MONDAY + 2 * DAY;
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: startAt }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.change("shares.save", {
        changes: [
          { target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 10 },
          { target: { kind: "budget", budget: "alpha" }, pool: "codex/7d", share: 20 },
        ],
      });

      // Seed 7 threads on Claude with measured per-request prices so `need.ask` is offered on every one of them, while closing Alpha on Claude (10% used).
      const threads = ["r7-held-look-first", "r7-held-hook-first", "r7-draft-look-first", "r7-draft-hook-first", "r7-refused-open-draft", "r7-unasked-held", "r7-refused-provider-limit"] as const;
      const seedStart = startAt;
      const seedAt = seedStart + 10;
      for (const tid of threads) {
        const sess = sessionDigest("claude-code", `conv-${tid}`);
        for (let i = 0; i < 4; i++) {
          srv.xolotl.log.push({ at: seedAt + i * 5, client: "agents/build-box", session: sess, provider: "claude", model: "claude-opus-5-6", price: 0.35 });
        }
        await srv.thread(tid, {
          conversations: [{ driver: "claudeAgent", id: `conv-${tid}` }],
          runs: [{
            id: `seed-${tid}`,
            status: "completed",
            askedAt: seedAt * 1000,
            startedAt: seedAt * 1000,
            endedAt: (seedAt + 30) * 1000,
            model: { instance: "claudeAgent", model: "claude-opus-5-6" },
            conversation: `conv-${tid}`,
            message: `msg-seed-${tid}`,
          }],
        });
      }
      // Push Alpha on Claude to 10.0% (7 * 1.4 = 9.8 + 0.2 = 10.0%) and pool total to 20% over [seedStart, seedStart + INTERVAL).
      srv.xolotl.log.push({ at: seedAt, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-held-look-first"), provider: "claude", model: "claude-opus-5-6", price: 0.2 });
      srv.xolotl.log.push({ at: seedAt, client: "agents/other", session: "other-claude", provider: "claude", model: "claude-opus-5-6", price: 10 });
      const intervalStart = seedStart + INTERVAL;
      srv.clock.now = intervalStart;
      srv.xolotl.reads.push({ at: intervalStart - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: startAt + 5 * DAY, length: WEEK }] });
      await until(async () => {
        await srv.broam.look();
        for (const tid of threads) {
          const v = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: tid } });
          if (v.result === undefined || !v.result.used.some((u) => u.thread > 0)) return false;
        }
        return true;
      });

      // Park an admitted, undispatched start on open Codex on EVERY one of the 7 threads so every shell update triggers `Starts.#inspectThread`!
      for (const tid of threads) {
        const parked = (await askStart(srv, { "request-id": `park-${tid}`, owner: "alpha", "work-type": "building", thread: tid, models: [CODEX_MODEL] })) as AdmittedStart;
        assert.equal(parked.status, "admitted");
      }

      // Close Alpha on Claude (share = 0) so held runs and draft questions are blocked on Claude while Codex stays open.
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 0 }] });

      // Helper to put a thread in held state on Claude (hook refuses -> run ends usage_limit).
      const holdOnClaude = async (tid: string): Promise<string> => {
        const runId = `held-${tid}`;
        const tMs = srv.clock.now * 1000;
        const conv = `conv-${tid}`;
        srv.box.setThread({
          id: tid, project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          conversations: [{ driver: "claudeAgent", id: conv }],
          runs: [{ id: runId, status: "running", askedAt: tMs, startedAt: tMs, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-${runId}` }],
        });
        await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: tid, model: "claude-opus-5-6", "waits-for": 2000 });
        srv.box.setThread({
          id: tid, project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
          conversations: [{ driver: "claudeAgent", id: conv }],
          runs: [{ id: runId, status: "failed", askedAt: tMs, startedAt: tMs, endedAt: tMs + 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: `msg-${runId}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } }],
        });
        await until(async () => (await srv.person("thread", { thread: { workspace: srv.box.id, thread: tid } })).state === "held");
        return runId;
      };

      const held1 = await holdOnClaude("r7-held-look-first");
      const held2 = await holdOnClaude("r7-held-hook-first");
      const heldUnasked = await holdOnClaude("r7-unasked-held");
      const heldRefused = await holdOnClaude("r7-refused-provider-limit");

      // Prevent GoingOn from auto-dispatching broam:need so the test controls the exact ordering of T3 Code start, Starts.#inspectThread, and begin hook!
      srv.box.onDispatch = () => null;
      const readCount = new Map<string, number>();
      let blockReadFor: string | null = null;
      let releaseBlockedRead: PromiseWithResolvers<void> | null = null;
      srv.box.onRead = (tid) => {
        readCount.set(tid, (readCount.get(tid) ?? 0) + 1);
        if (tid === blockReadFor && releaseBlockedRead !== null) return releaseBlockedRead.promise;
        return undefined;
      };

      srv.clock.now = intervalStart + 10;

      // --- Case 1: Held-thread question — Starts.#inspectThread completes BEFORE begin hook (exact reviewer reproduction!) ---
      const p1 = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-held-look-first" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": held1 }, p1);
      const msg1 = `broam:need:${p1}:${held1}:message`;
      const beforeReads1 = readCount.get("r7-held-look-first") ?? 0;
      const t1Ms = srv.clock.now * 1000;
      srv.box.setThread({
        id: "r7-held-look-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-held-look-first" }],
        runs: [
          { id: held1, status: "failed", askedAt: t1Ms - 5000, startedAt: t1Ms - 5000, endedAt: t1Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-look-first", message: `msg-${held1}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-held-1", status: "running", askedAt: t1Ms, startedAt: t1Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-look-first", message: msg1 },
        ],
      });
      await until(() => (readCount.get("r7-held-look-first") ?? 0) > beforeReads1);
      await sleep(30); // Let Starts.#inspectThread commit run_span BEFORE the hook arrives!
      srv.clock.now = intervalStart + 15;
      const hook1 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-held-look-first", thread: "r7-held-look-first", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook1.action, "begin");
      assert.match(hook1.note ?? "", /requests/u, "held look-first question must be admitted by hook");
      srv.clock.now = intervalStart + 25;
      srv.box.setThread({
        id: "r7-held-look-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-held-look-first" }],
        runs: [
          { id: held1, status: "failed", askedAt: t1Ms - 5000, startedAt: t1Ms - 5000, endedAt: t1Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-look-first", message: `msg-${held1}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-held-1", status: "completed", askedAt: t1Ms, startedAt: t1Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-look-first", message: msg1, reply: "2-4 requests: work" },
        ],
      });
      srv.xolotl.log.push({ at: intervalStart + 20, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-held-look-first"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // --- Case 2: Held-thread question — begin hook arrives BEFORE Starts.#inspectThread ---
      const p2 = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-held-hook-first" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": held2 }, p2);
      const msg2 = `broam:need:${p2}:${held2}:message`;
      const t2Ms = srv.clock.now * 1000;
      // Put run into box.threads without emitting shell update yet so hook runs strictly first, then emit shell update so Starts.#inspectThread runs second!
      srv.box.threads.set("r7-held-hook-first", {
        id: "r7-held-hook-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-held-hook-first" }],
        runs: [
          { id: held2, status: "failed", askedAt: t2Ms - 5000, startedAt: t2Ms - 5000, endedAt: t2Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-hook-first", message: `msg-${held2}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-held-2", status: "running", askedAt: t2Ms, startedAt: t2Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-hook-first", message: msg2 },
        ],
      });
      const hook2 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-held-hook-first", thread: "r7-held-hook-first", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook2.action, "begin");
      assert.match(hook2.note ?? "", /requests/u, "held hook-first question must be admitted by hook");
      const beforeReads2 = readCount.get("r7-held-hook-first") ?? 0;
      srv.box.setThread(srv.box.threads.get("r7-held-hook-first")!);
      await until(() => (readCount.get("r7-held-hook-first") ?? 0) > beforeReads2);
      srv.clock.now = intervalStart + 35;
      srv.box.setThread({
        id: "r7-held-hook-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-held-hook-first" }],
        runs: [
          { id: held2, status: "failed", askedAt: t2Ms - 5000, startedAt: t2Ms - 5000, endedAt: t2Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-hook-first", message: `msg-${held2}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-held-2", status: "completed", askedAt: t2Ms, startedAt: t2Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-held-hook-first", message: msg2, reply: "2-4 requests: work" },
        ],
      });
      srv.xolotl.log.push({ at: intervalStart + 30, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-held-hook-first"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // --- Case 3: Draft question (message-id) — Starts.#inspectThread BEFORE begin hook ---
      const draftMsg3 = "draft-r7-look-first";
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-draft-look-first" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": draftMsg3 });
      const beforeReads3 = readCount.get("r7-draft-look-first") ?? 0;
      const t3Ms = srv.clock.now * 1000;
      srv.box.setThread({
        id: "r7-draft-look-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-draft-look-first" }],
        runs: [{ id: "ask-draft-3", status: "running", askedAt: t3Ms, startedAt: t3Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-draft-look-first", message: draftMsg3 }],
      });
      await until(() => (readCount.get("r7-draft-look-first") ?? 0) > beforeReads3);
      await sleep(30);
      srv.clock.now = intervalStart + 45;
      const hook3 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-draft-look-first", thread: "r7-draft-look-first", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook3.action, "begin");
      assert.match(hook3.note ?? "", /requests/u, "draft look-first question must be admitted by hook");
      srv.clock.now = intervalStart + 55;
      srv.box.setThread({
        id: "r7-draft-look-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-draft-look-first" }],
        runs: [{ id: "ask-draft-3", status: "completed", askedAt: t3Ms, startedAt: t3Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-draft-look-first", message: draftMsg3, reply: "2-4 requests: work" }],
      });
      srv.xolotl.log.push({ at: intervalStart + 50, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-draft-look-first"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // --- Case 4: Draft question (message-id) — begin hook BEFORE Starts.#inspectThread ---
      const draftMsg4 = "draft-r7-hook-first";
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-draft-hook-first" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": draftMsg4 });
      const t4Ms = srv.clock.now * 1000;
      srv.box.threads.set("r7-draft-hook-first", {
        id: "r7-draft-hook-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-draft-hook-first" }],
        runs: [{ id: "ask-draft-4", status: "running", askedAt: t4Ms, startedAt: t4Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-draft-hook-first", message: draftMsg4 }],
      });
      const hook4 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-draft-hook-first", thread: "r7-draft-hook-first", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook4.action, "begin");
      assert.match(hook4.note ?? "", /requests/u, "draft hook-first question must be admitted by hook");
      const beforeReads4 = readCount.get("r7-draft-hook-first") ?? 0;
      srv.box.setThread(srv.box.threads.get("r7-draft-hook-first")!);
      await until(() => (readCount.get("r7-draft-hook-first") ?? 0) > beforeReads4);
      srv.clock.now = intervalStart + 65;
      srv.box.setThread({
        id: "r7-draft-hook-first", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-draft-hook-first" }],
        runs: [{ id: "ask-draft-4", status: "completed", askedAt: t4Ms, startedAt: t4Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-draft-hook-first", message: draftMsg4, reply: "2-4 requests: work" }],
      });
      srv.xolotl.log.push({ at: intervalStart + 60, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-draft-hook-first"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // --- Case 5: Question run whose hook NEVER asked -> Starts.#inspectThread classifies it as "asked" with needAdmittedAt = null -> reserve pays 0! ---
      const pUnasked = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-unasked-held" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldUnasked }, pUnasked);
      const msgUnasked = `broam:need:${pUnasked}:${heldUnasked}:message`;
      const beforeReadsU = readCount.get("r7-unasked-held") ?? 0;
      const tUMs = srv.clock.now * 1000;
      srv.box.setThread({
        id: "r7-unasked-held", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-unasked-held" }],
        runs: [
          { id: heldUnasked, status: "failed", askedAt: tUMs - 5000, startedAt: tUMs - 5000, endedAt: tUMs - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-unasked-held", message: `msg-${heldUnasked}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-unasked-5", status: "running", askedAt: tUMs, startedAt: tUMs, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-unasked-held", message: msgUnasked },
        ],
      });
      await until(() => (readCount.get("r7-unasked-held") ?? 0) > beforeReadsU);
      await sleep(30);
      // Finish WITHOUT calling POST /v1/turns!
      srv.clock.now = intervalStart + 75;
      srv.box.setThread({
        id: "r7-unasked-held", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-unasked-held" }],
        runs: [
          { id: heldUnasked, status: "failed", askedAt: tUMs - 5000, startedAt: tUMs - 5000, endedAt: tUMs - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-unasked-held", message: `msg-${heldUnasked}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-unasked-5", status: "completed", askedAt: tUMs, startedAt: tUMs, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-unasked-held", message: msgUnasked },
        ],
      });
      srv.xolotl.log.push({ at: intervalStart + 70, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-unasked-held"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // --- Case 6: Held question REFUSED at the hook (provider-limit arrives before hook!) after Starts.#inspectThread saw it -> needAdmittedAt stays null, reserve pays 0! ---
      const pRefused = randomUUID();
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-refused-provider-limit" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "held-run": heldRefused }, pRefused);
      const msgRefused = `broam:need:${pRefused}:${heldRefused}:message`;
      const beforeReads7 = readCount.get("r7-refused-provider-limit") ?? 0;
      const t7Ms = srv.clock.now * 1000;
      srv.box.setThread({
        id: "r7-refused-provider-limit", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-refused-provider-limit" }],
        runs: [
          { id: heldRefused, status: "failed", askedAt: t7Ms - 5000, startedAt: t7Ms - 5000, endedAt: t7Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-provider-limit", message: `msg-${heldRefused}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-refused-7", status: "running", askedAt: t7Ms, startedAt: t7Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-provider-limit", message: msgRefused },
        ],
      });
      await until(() => (readCount.get("r7-refused-provider-limit") ?? 0) > beforeReads7);
      await sleep(30);
      // Provider short window reaches 100% (provider-limit!) before the hook asks -> hook refuses ask-refused-7 instead of admitting it!
      srv.clock.now = intervalStart + 80;
      srv.xolotl.reads.push({ at: srv.clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: startAt + 5 * DAY, length: WEEK }, { name: "5h", used: 100, resetsAt: srv.clock.now + 3600, length: 5 * HOUR }] });
      await srv.broam.look();
      const hook7 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-refused-provider-limit", thread: "r7-refused-provider-limit", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook7.note, undefined, "question run hitting provider-limit must not be admitted as asked");
      assert.ok(srv.xolotl.holds.held.includes(sessionDigest("claude-code", "conv-r7-refused-provider-limit")), "refused question run must be placed on hold");
      srv.clock.now = intervalStart + 85;
      srv.box.setThread({
        id: "r7-refused-provider-limit", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-refused-provider-limit" }],
        runs: [
          { id: heldRefused, status: "failed", askedAt: t7Ms - 5000, startedAt: t7Ms - 5000, endedAt: t7Ms - 4000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-provider-limit", message: `msg-${heldRefused}`, failure: { class: "usage_limit", message: "blocked", resetsAt: null } },
          { id: "ask-refused-7", status: "failed", askedAt: t7Ms, startedAt: t7Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-provider-limit", message: msgRefused, failure: { class: "usage_limit", message: "provider limit", resetsAt: null } },
        ],
      });
      srv.xolotl.log.push({ at: intervalStart + 82, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-refused-provider-limit"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      // Clear provider-limit back to 20% so draft press on r7-refused-open-draft is accepted cleanly while Claude budget is still closed.
      srv.clock.now = intervalStart + 90;
      srv.xolotl.reads.push({ at: srv.clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: startAt + 5 * DAY, length: WEEK }, { name: "5h", used: 20, resetsAt: srv.clock.now + 3600, length: 5 * HOUR }] });
      await srv.broam.look();

      // --- Case 7: Draft question when hook does NOT admit it as a question (budget opened before hook -> ordinary turn, NOT asked) -> reserve pays 0! ---
      const draftMsg6 = "draft-r7-open-ordinary";
      await srv.change("need.ask", { thread: { workspace: srv.box.id, thread: "r7-refused-open-draft" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": draftMsg6 });
      const beforeReads6 = readCount.get("r7-refused-open-draft") ?? 0;
      const t6Ms = srv.clock.now * 1000;
      srv.box.setThread({
        id: "r7-refused-open-draft", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-refused-open-draft" }],
        runs: [{ id: "ask-open-draft-6", status: "running", askedAt: t6Ms, startedAt: t6Ms, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-open-draft", message: draftMsg6 }],
      });
      await until(() => (readCount.get("r7-refused-open-draft") ?? 0) > beforeReads6);
      await sleep(30);
      // Open Alpha on Claude before the hook arrives so hookQuestionOf returns null (ordinary admission, NOT question admission)!
      await srv.change("shares.save", { changes: [{ target: { kind: "budget", budget: "alpha" }, pool: "claude/7d", share: 30 }] });
      srv.clock.now = intervalStart + 95;
      const hook6 = await srv.automation<{ readonly action: string; readonly note?: string }>("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "conv-r7-refused-open-draft", thread: "r7-refused-open-draft", model: "claude-opus-5-6", "waits-for": 2000 });
      assert.equal(hook6.action, "begin");
      assert.equal(hook6.note, undefined, "draft run on open budget is admitted as ordinary work, not asked");
      srv.clock.now = intervalStart + 105;
      srv.box.setThread({
        id: "r7-refused-open-draft", project: "shop", model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        conversations: [{ driver: "claudeAgent", id: "conv-r7-refused-open-draft" }],
        runs: [{ id: "ask-open-draft-6", status: "completed", askedAt: t6Ms, startedAt: t6Ms, endedAt: srv.clock.now * 1000, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "conv-r7-refused-open-draft", message: draftMsg6 }],
      });
      srv.xolotl.log.push({ at: intervalStart + 100, client: "agents/build-box", session: sessionDigest("claude-code", "conv-r7-refused-open-draft"), provider: "claude", model: "claude-opus-5-6", price: 1.0 });

      srv.box.onRead = () => undefined;
      blockReadFor = null;
      releaseBlockedRead = null;

      // Advance past the interval end, record reading (7 * 1.0 = 7.0 added -> 27% used), and run broam.look() so Counting counts the interval!
      srv.clock.now = intervalStart + INTERVAL;
      srv.xolotl.reads.push({ at: intervalStart + INTERVAL - 1, provider: "claude", windows: [{ name: "7d", used: 27, resetsAt: startAt + 5 * DAY, length: WEEK }, { name: "5h", used: 20, resetsAt: srv.clock.now + 3600, length: 5 * HOUR }] });
      await srv.broam.look();

      // Inspect both TurnStore.run_span and Store.paidBack!
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      const st = new Store(srv.dataDir(), "read");
      try {
        const spanByRun = new Map(ts.runSpans().map((one) => [one.run, one]));
        for (const runId of ["ask-held-1", "ask-held-2", "ask-draft-3", "ask-draft-4"]) {
          const sp = spanByRun.get(runId);
          assert.notEqual(sp, undefined, `${runId} must have a run_span`);
          assert.equal(sp!.kind, "asked", `${runId} must be classified as asked regardless of inspection/hook order`);
          assert.notEqual(sp!.needNumber, null, `${runId} must carry its question order number`);
          assert.notEqual(sp!.needAdmittedAt, null, `${runId} was admitted at hook and must carry needAdmittedAt`);
        }
        assert.equal(ts.decided(srv.box.id, "ask-refused-7")?.decision, "refused", "provider-limit question run must be recorded as refused");
        for (const runId of ["ask-unasked-5", "ask-open-draft-6", "ask-refused-7"]) {
          const sp = spanByRun.get(runId);
          assert.notEqual(sp, undefined, `${runId} must have a run_span`);
          assert.equal(sp!.kind, "asked", `${runId} is classified by message ID as asked`);
          assert.notEqual(sp!.needNumber, null, `${runId} carries its press number`);
          assert.equal(sp!.needAdmittedAt, null, `${runId} was never admitted as a question at the hook and must keep needAdmittedAt null`);
        }

        const claudeLimit = { provider: "claude" as const, account: "claude-1", window: "7d" };
        const needPaid = st.paidBack(claudeLimit).filter((p) => p.interval === intervalStart && p.kind === "need");
        const paidSessions = new Map(needPaid.map((p) => [p.session, p.percent]));
        for (const tid of ["r7-held-look-first", "r7-held-hook-first", "r7-draft-look-first", "r7-draft-hook-first"]) {
          const pct = paidSessions.get(sessionDigest("claude-code", `conv-${tid}`)) ?? 0;
          assert.ok(Math.abs(pct - 1.0) < 0.05, `${tid}: reserve must pay full 1.0% question charge (got ${pct})`);
        }
        for (const tid of ["r7-unasked-held", "r7-refused-open-draft", "r7-refused-provider-limit"]) {
          const pct = paidSessions.get(sessionDigest("claude-code", `conv-${tid}`)) ?? 0;
          assert.equal(pct, 0, `${tid}: non-hook-admitted question must receive 0 from reserve (got ${pct})`);
        }
      } finally {
        ts.close();
        st.close();
      }
    } finally {
      await srv.stop();
    }
  });

  test("a start label on a removed workspace does not block change.undo and is applied after undo", async () => {
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: MONDAY + 2 * DAY }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 15, covers: [{ kind: "workspace", workspace: srv.box.id }] } });
      await srv.change("budget.add", { budget: { name: "Beta", product: null, share: 15, covers: [] } });
      const adm = (await askStart(srv, {
        "request-id": "req-label-remove-undo",
        owner: "beta",
        "work-type": "review",
        models: [CLAUDE_MODEL],
      })) as AdmittedStart;
      assert.equal(adm.status, "admitted");
      const tid = adm["thread-id"];
      const conv = "conv-label-remove-undo";
      const nowMs = srv.clock.now * 1000;
      srv.box.setThread({
        id: tid,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-lru-1", status: "running", askedAt: nowMs, startedAt: nowMs, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: adm["message-id"] }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });

      // Remove workspace right as the start begins, then undo the removal: undo must succeed cleanly.
      const remId = randomUUID();
      await srv.change("workspace.remove", { workspace: srv.box.id }, remId);
      await srv.broam.look();

      const undone = await srv.asked("change.undo", { "change-id": randomUUID(), undo: remId });
      assert.notEqual(undone.result, undefined, "undoing workspace.remove succeeds without being poisoned by a start label");

      // After undo, syncPending/hook labels the start's thread cleanly to Beta / review.
      await until(() => srv.box.isFollowed);
      await srv.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: conv, thread: tid, model: "claude-opus-5-6", "waits-for": 2000 });
      await until(async () => {
        const view = await srv.asked("thread", { thread: { workspace: srv.box.id, thread: tid } });
        return view.result?.label.owner.value === "beta" && view.result?.label["work-type"].value === "review";
      });
    } finally {
      await srv.stop();
    }
  });

  test("PR 52 Round 8 r5093968099: a slow thread read crossing a 5-minute interval boundary dates the run's end when the answer arrives and keeps the reservation until that interval is counted", async () => {
    const startAt = MONDAY + 2 * DAY;
    const srv = await Serving.start(false, (one) => setupManualPools(one, { at: startAt }));
    try {
      await srv.broam.look();
      await srv.change("budget.add", { budget: { name: "Alpha", product: null, share: 10, covers: [] } });
      await srv.thread("alpha-seed", { conversations: [{ driver: "claudeAgent", id: "alpha-seed" }] });
      await srv.thread("other-seed", { conversations: [{ driver: "claudeAgent", id: "other-seed" }] });
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: "alpha-seed" });
      // Leave Alpha with 0.4% left (room for ONE 0.5% start, NOT two!).
      await workOn(srv, "claude", startAt, startAt + 4 * INTERVAL, [{ thread: "alpha-seed", percent: 9.6 }, { thread: "other-seed", percent: 10.4 }], 20);
      const boundary = startAt + 5 * INTERVAL;

      // Reused thread has an earlier run in progress just before `boundary`.
      const reused = "reused-r8-slow-read";
      const conv = "conv-r8-slow-read";
      await srv.automation("PUT", "/v1/threads/{thread}/label", { owner: "alpha", "work-type": "building" }, { thread: reused });
      srv.clock.now = boundary - 20;
      const tPrevBegan = srv.clock.now * 1000;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-prev", status: "running", askedAt: tPrevBegan, startedAt: tPrevBegan, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await sleep(30);

      // Admit S1 on the reused thread (takes the last 0.4% room), and queue S2 waiting behind it.
      srv.clock.now = boundary - 10;
      const s1 = (await askStart(srv, { "request-id": "r8-s1", owner: "alpha", "work-type": "building", thread: reused, models: [CLAUDE_MODEL] })) as AdmittedStart;
      assert.equal(s1.status, "admitted");
      const s2 = (await askStart(srv, { "request-id": "r8-s2", owner: "alpha", "work-type": "building", models: [CLAUDE_MODEL] })) as WaitingStart;
      assert.equal(s2.status, "waiting");

      // Pause ALL thread reads of `reused` started before `boundary` (both Starts.#inspectThread and Turns.#inspectRunSpan!).
      let phase: "pre" | "post" = "pre";
      const preGates: PromiseWithResolvers<void>[] = [];
      let finishedReads = 0;
      srv.box.onBeforeRead = (tid) => {
        if (tid === reused && phase === "pre") {
          const gate = Promise.withResolvers<void>();
          preGates.push(gate);
          return gate.promise;
        }
        return undefined;
      };
      srv.box.onRead = (tid) => {
        if (tid === reused) finishedReads++;
        return undefined;
      };

      // At `boundary - 1` (still in the interval ending at `boundary`), report run-prev completed -> triggers BOTH Starts.#inspectThread and Turns.#inspectRunSpan!
      srv.clock.now = boundary - 1;
      const tPrevEnd = srv.clock.now * 1000;
      srv.box.setThread({
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [{ id: "run-prev", status: "completed", askedAt: tPrevBegan, startedAt: tPrevBegan, endedAt: tPrevEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" }],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      await until(() => preGates.length === 2, 2000);

      // Cross the 5-minute interval boundary: S1 begins at `boundary + 1` (its hook read runs in `phase = "post"`, unpaused) and finishes at `boundary + 10`!
      phase = "post";
      srv.clock.now = boundary + 1;
      const tS1Began = srv.clock.now * 1000;
      // Update box.threads directly (no shell push yet) so ONLY the pre-boundary reads (#inspectRunSpan / #inspectThread from `boundary - 1`) deliver run-s1's completion!
      srv.box.threads.set(reused, {
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-prev", status: "completed", askedAt: tPrevBegan, startedAt: tPrevBegan, endedAt: tPrevEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" },
          { id: "run-s1", status: "running", askedAt: tS1Began, startedAt: tS1Began, endedAt: null, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s1["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });
      const hookAns = await srv.automation<{ readonly action: string }>("POST", "/v1/turns", {
        "coding-agent": "claude-code",
        conversation: conv,
        thread: reused,
        model: "claude-opus-5-6",
        "waits-for": 2000,
      });
      assert.equal(hookAns.action, "begin");

      srv.clock.now = boundary + 10;
      const tS1End = srv.clock.now * 1000;
      srv.box.threads.set(reused, {
        id: reused,
        project: "shop",
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        runs: [
          { id: "run-prev", status: "completed", askedAt: tPrevBegan, startedAt: tPrevBegan, endedAt: tPrevEnd, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: "msg-prev" },
          { id: "run-s1", status: "completed", askedAt: tS1Began, startedAt: tS1Began, endedAt: tS1End, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: conv, message: s1["message-id"] },
        ],
        conversations: [{ driver: "claudeAgent", id: conv }],
      });

      // Release Turns.#inspectRunSpan (2nd read) FIRST so it writes run-s1's end before Starts.#inspectThread (1st read), then release the 1st read!
      const beforeRelease = finishedReads;
      preGates[1]!.resolve();
      await until(() => finishedReads >= beforeRelease + 1, 2000);
      await sleep(25);
      preGates[0]!.resolve();
      await until(() => finishedReads >= beforeRelease + 2, 2000);
      srv.box.onBeforeRead = () => undefined;
      srv.box.onRead = () => undefined;
      await sleep(40);

      // Inspect persisted state: run_ended_at and run_span.endedAt MUST be `boundary + 10` (NEVER `boundary - 1`)!
      await srv.halt();
      const ts = new TurnStore(srv.dataDir());
      try {
        assert.equal(ts.start(s1.start)?.runEndedAt, boundary + 10, "start.runEndedAt must be dated when the read answer arrived (boundary + 10), never when asked (boundary - 1)");
        assert.equal(ts.runSpansOfThread(srv.box.id, reused).find((sp) => sp.run === "run-s1")?.endedAt, boundary + 10, "run_span.endedAt must be boundary + 10");
      } finally {
        ts.close();
      }
      await srv.restart();
      await until(() => srv.box.isFollowed);

      // Count the interval ending at `boundary`: S1 ended in `[boundary, boundary + INTERVAL)`, so S1's reservation MUST STAY LIVE and S2 MUST WAIT!
      srv.clock.now = boundary + 10;
      srv.xolotl.reads.push({ at: boundary - 1, provider: "claude", windows: [{ name: "7d", used: 20, resetsAt: startAt + 5 * DAY, length: WEEK }] });
      await srv.broam.look();
      assert.equal((await readStart(srv, s2.start)).status, "waiting", "counting through `boundary` must NOT free S1's reservation early or admit S2");

      // Once the interval `[boundary, boundary + INTERVAL)` in which S1 actually ended is counted, S1's reservation settles and S2 is admitted!
      await workOn(srv, "claude", boundary, boundary + INTERVAL, [], 20);
      assert.equal((await readStart(srv, s2.start)).status, "admitted", "S2 is admitted once S1's ending interval is counted");
    } finally {
      await srv.stop();
    }
  });
});
