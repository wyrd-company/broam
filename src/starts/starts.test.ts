import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { withNewBudget, type There } from "../budgets/budgets.ts";
import { waitingOn } from "../budgets/waiting.ts";
import { blockersOf } from "../decisions/blockers.ts";
import { decide, furthestBehind, reserveFor } from "../decisions/decisions.ts";
import { standingOf, type Going } from "../decisions/standing.ts";
import { Labels } from "../labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, poolId, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { Store, type Person } from "../store/store.ts";
import { TurnStore } from "../store/turn-store.ts";
import { BEGINS_WITHIN, delegatedRequestIdOf, idsOfStart, startClaimsOf, WAITING_FOR, waitingStartsOf } from "./starts.ts";
import type { StoredStart } from "./types.ts";

const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana" };
const MONDAY = Date.UTC(2027, 2, 1) / 1000;
const CLAUDE_LIMIT: Limit = { provider: "claude", account: "claude-1", window: "7d", length: WEEK };
const CODEX_LIMIT: Limit = { provider: "codex", account: "codex-1", window: "7d", length: WEEK };
const FABLE_LIMIT: Limit = { provider: "claude", account: "claude-1", window: "7d-fable", length: WEEK };
const CLAUDE = poolId(CLAUDE_LIMIT);
const CODEX = poolId(CODEX_LIMIT);
const FABLE = poolId(FABLE_LIMIT);

function makeStart(over: Partial<StoredStart> = {}): StoredStart {
  return {
    id: "start-aaaa1111bbbb2222",
    workspace: "ws-1",
    requestId: "req-1",
    owner: "storefront",
    workType: "building",
    models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }],
    requestedThread: null,
    forThread: null,
    delegated: false,
    launchId: null,
    workflow: null,
    status: "waiting",
    createdAt: MONDAY + HOUR,
    lastAskedAt: MONDAY + HOUR,
    admittedAt: null,
    chosen: null,
    threadId: null,
    commandId: null,
    messageId: null,
    reserved: {},
    runId: null,
    runBeganAt: null,
    runEndedAt: null,
    labelledAt: null,
    withdrawnAt: null,
    ...over,
  };
}

suite("starts pure helpers and store rules", () => {
  test("idsOfStart derives caller thread, command and message IDs deterministically and preserves requestedThread", () => {
    assert.deepEqual(idsOfStart("start-5c1f", null), {
      threadId: "broam-5c1f",
      commandId: "broam-5c1f-command",
      messageId: "broam-5c1f-message",
    });
    assert.deepEqual(idsOfStart("start-6e02", "thread-8b71"), {
      threadId: "thread-8b71",
      commandId: "broam-6e02-command",
      messageId: "broam-6e02-message",
    });
  });

  test("delegatedRequestIdOf extracts clientRequestId from encoded and unencoded T3 Code delegated thread IDs", () => {
    const encoded = "thread:delegated-task:command%3Amcp%3Aec901a49-dd9c-444d-b2b1-fc2ea7583097%3Adelegate-task%3Abroam-task20-implement-1";
    assert.equal(delegatedRequestIdOf(encoded), "broam-task20-implement-1");

    const special = "checkout/task:12 attempt%1";
    const commandId = `command:mcp:ns-1:delegate-task:${encodeURIComponent(special)}`;
    const doubleEncoded = `thread:delegated-task:${encodeURIComponent(commandId)}`;
    assert.equal(delegatedRequestIdOf(doubleEncoded), special);
    assert.equal(delegatedRequestIdOf(`thread:delegated-task:${commandId}`), special);

    assert.equal(delegatedRequestIdOf("thread-normal"), null);
    assert.equal(delegatedRequestIdOf("thread:delegated-task:command%3Amcp%3Ans%3Aother-op%3Areq"), null);
    assert.equal(delegatedRequestIdOf("thread:delegated-task:%E0%A4%A"), null);
  });

  test("waitingStartsOf includes active ordinary starts, omits timed-out or ready-work starts, and deduplicates multi-model starts per pool", () => {
    const now = MONDAY + 2 * HOUR;
    const multi = makeStart({
      id: "start-multi",
      models: [
        { instance: "claudeAgent", model: "claude-fable-5-1" },
        { instance: "claudeAgent", model: "claude-opus-5-6" },
        { instance: "codex", model: "gpt-6.2-sol" },
      ],
      lastAskedAt: now - 5 * MINUTE,
    });
    const stale = makeStart({ id: "start-stale", requestId: "req-stale", lastAskedAt: now - WAITING_FOR });
    const ready = makeStart({ id: "start-ready", requestId: "req-ready", launchId: "launch-1", lastAskedAt: now });
    const unheld = makeStart({ id: "start-unheld", workspace: "ws-measured", requestId: "req-unheld", lastAskedAt: now });

    const held = waitingStartsOf(
      [multi, stale, ready, unheld],
      (_ws, instance) => (instance === "claudeAgent" ? "claude" : instance === "codex" ? "codex" : null),
      (ws) => ws === "ws-1",
      now,
    );
    assert.equal(held.length, 3);
    assert.ok(held.every((one) => one.id === "start-multi" && one.goesOn === true && one.label?.owner.value === "storefront" && one.label["work-type"].value === "building"));

    const division = withNewBudget({ division: { reserve: { share: 10, only: new Map() }, budgets: new Map(), caps: new Map(), keeps: new Set() }, covers: new Map() }, { name: "Storefront", owner: "storefront", product: null, share: 30, covers: [] }, { pools: new Map([[CLAUDE, "Claude"], [FABLE, "Claude Fable"], [CODEX, "Codex"]]), sources: new Set() }).division;
    const heldFor = held.map((one) => ({ ...one, label: one.label! }));
    const claudeWaiting = waitingOn(CLAUDE_LIMIT, new Map(), heldFor, division, [CLAUDE_LIMIT, FABLE_LIMIT, CODEX_LIMIT], []);
    assert.equal(claudeWaiting.get("storefront"), 0.5, "two Claude models on one waiting start count once on claude/7d");
    const fableWaiting = waitingOn(FABLE_LIMIT, new Map(), heldFor, division, [CLAUDE_LIMIT, FABLE_LIMIT, CODEX_LIMIT], []);
    assert.equal(fableWaiting.get("storefront"), 0.5);
    const codexWaiting = waitingOn(CODEX_LIMIT, new Map(), heldFor, division, [CLAUDE_LIMIT, FABLE_LIMIT, CODEX_LIMIT], []);
    assert.equal(codexWaiting.get("storefront"), 0.5);
  });

  test("startClaimsOf expires unbegun reservations after 10 minutes and ends begun ones once their ending interval is counted", () => {
    const admittedAt = MONDAY + HOUR;
    const unbegun = makeStart({ id: "start-unbegun", status: "admitted", admittedAt, threadId: "broam-1", reserved: { [CLAUDE]: 0.5 } });
    const begun = makeStart({ id: "start-begun", requestId: "req-2", status: "admitted", admittedAt, threadId: "broam-2", runId: "run-2", runBeganAt: admittedAt + 10, runEndedAt: admittedAt + 20, reserved: { [CLAUDE]: 0.5 } });
    const withdrawn = makeStart({ id: "start-withdrawn", requestId: "req-3", status: "withdrawn", admittedAt, threadId: "broam-3", reserved: { [CLAUDE]: 0.5 } });

    assert.deepEqual(startClaimsOf([unbegun, begun, withdrawn], admittedAt, admittedAt + BEGINS_WITHIN - 1).map(({ id }) => id), ["start-unbegun", "start-begun"]);
    assert.deepEqual(startClaimsOf([unbegun, begun, withdrawn], admittedAt, admittedAt + BEGINS_WITHIN).map(({ id }) => id), ["start-begun"], "unbegun reservation expires at 10 minutes");
    assert.deepEqual(startClaimsOf([unbegun, begun, withdrawn], admittedAt + INTERVAL, admittedAt + BEGINS_WITHIN).map(({ id }) => id), [], "begun reservation ends once its ending interval is counted");
  });

  test("decide counts reservations against other starts and loans, never against a person's turn within share or its own run", () => {
    const now: Seconds = MONDAY + 3 * DAY;
    const store = new Store(null);
    store.join({ workspace: "ws-1", name: "box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, MONDAY);
    const there: There = { pools: new Map([[CLAUDE, "Claude"], [CODEX, "Codex"]]), sources: new Set() };
    const division = withNewBudget(
      { division: { reserve: { share: 10, only: new Map() }, budgets: new Map(), caps: new Map(), keeps: new Set() }, covers: new Map() },
      { name: "Storefront", owner: "storefront", product: null, share: 10, covers: [] },
      there,
    ).division;
    const labels = new Labels(store, () => new Map(), () => now);
    const measured = {
      at: now,
      through: now,
      accountsLeftOut: [],
      models: [],
      pools: [
        {
          id: CLAUDE,
          limit: CLAUDE_LIMIT,
          latest: { at: now, used: 10, resetsAt: MONDAY + WEEK },
          firstReadAt: MONDAY,
          prevEnd: 0,
          endedAt: null,
          previous: null,
          state: {
            status: "begun" as const,
            used: 10,
            estimated: false,
            readAt: now,
            notDivided: 0,
            present: {
              start: MONDAY,
              from: MONDAY,
              to: now,
              end: null,
              resetsAt: MONDAY + WEEK,
              used: 10,
              before: 0,
              outside: 0.4,
              divided: 9.6,
              workPerPercent: 10,
              charges: [{ interval: MONDAY + HOUR, client: "agents/box", session: "s1", model: "claude-opus-5-6", workspace: "ws-1", work: 96, percent: 9.6 }],
            },
          },
          charges: [{ interval: MONDAY + HOUR, client: "agents/box", session: "s1", model: "claude-opus-5-6", workspace: "ws-1", work: 96, percent: 9.6 }],
          noted: { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] },
          before: () => [],
        },
        {
          id: CODEX,
          limit: CODEX_LIMIT,
          latest: { at: now, used: 1, resetsAt: MONDAY + WEEK },
          firstReadAt: MONDAY,
          prevEnd: 0,
          endedAt: null,
          previous: null,
          state: {
            status: "begun" as const,
            used: 1,
            estimated: false,
            readAt: now,
            notDivided: 0,
            present: {
              start: MONDAY,
              from: MONDAY,
              to: now,
              end: null,
              resetsAt: MONDAY + WEEK,
              used: 1,
              before: 0,
              outside: 0,
              divided: 1,
              workPerPercent: 10,
              charges: [{ interval: MONDAY + HOUR, client: "agents/box", session: "s1", model: "gpt-6.2-sol", workspace: "ws-1", work: 10, percent: 1 }],
            },
          },
          charges: [{ interval: MONDAY + HOUR, client: "agents/box", session: "s1", model: "gpt-6.2-sol", workspace: "ws-1", work: 10, percent: 1 }],
          noted: { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] },
          before: () => [],
        },
      ],
    };
    const going: Going = {
      held: [],
      claims: [{ id: "start-1", workspace: "ws-1", thread: "broam-1", run: null, after: null, at: now - 10, endedAt: null, budget: "storefront", parts: { [CLAUDE]: 0.5 }, isReservation: true, isRunning: false }],
    };
    const standing = standingOf({
      measured,
      limitedSince: MONDAY,
      division,
      history: labels.history(),
      whoseOf: () => ({ workspace: "ws-1", thread: "seed" }),
      purposeOf: () => ({ owner: "storefront", "work-type": "building", operator: null }),
      going,
      expected: () => new Map(),
      borrowers: new Map(),
      corrections: [],
    });

    // A second start sees 9.6 + 0.5 >= 10 and is blocked on Claude.
    const secondStart = decide(standing, { owner: "storefront", "work-type": "building", provider: "claude", model: "claude-opus-5-6", isHeld: true, isStart: true }, []);
    assert.deepEqual(secondStart.reasons.map(({ kind }) => kind), ["budget"]);

    // A person's turn within the share sees 9.6 < 10 and still passes.
    const personTurn = decide(standing, { owner: "storefront", "work-type": "building", provider: "claude", model: "claude-opus-5-6", isHeld: true }, []);
    assert.deepEqual(personTurn.reasons, []);

    // The start's own run passes with reservedPools even if the budget were full, and does not create a duplicate loan claim.
    const ownRun = decide(standing, { owner: "storefront", "work-type": "building", provider: "claude", model: "claude-opus-5-6", isHeld: true, reservedPools: new Set([CLAUDE]) }, []);
    assert.deepEqual(ownRun.reasons, []);
    assert.deepEqual(ownRun.loans, {});

    // On a loan, a new start reusing the same thread STILL counts that thread's existing claim in openNow (unlike the thread's own running turn).
    const claudePool = standing.pools.get(CLAUDE)!;
    const borrowingStanding = {
      ...standing,
      pools: new Map([
        ...standing.pools,
        [CLAUDE, { ...claudePool, slices: new Map([...claudePool.slices, ["storefront", { ...claudePool.slices.get("storefront")!, ordinary: 10.0 }]]), lending: { can: 0.5, borrower: "storefront", next: null } }],
      ]),
    };
    const reusedStart = decide(borrowingStanding, { owner: "storefront", "work-type": "building", provider: "claude", model: "claude-opus-5-6", isHeld: true, isStart: true, thread: { workspace: "ws-1", thread: "broam-1" } }, []);
    assert.deepEqual(reusedStart.reasons.map(({ kind }) => kind), ["budget"], "new start on reused thread never excludes existing claim from openNow");

    // blockersOf uses synchronous start.label (owner & workType) before any background label write reaches broam.db.
    const checkoutDiv = withNewBudget(
      { division, covers: new Map([[JSON.stringify(["workspace", "ws-1"]), "storefront"]]) },
      { name: "Checkout", owner: "storefront/checkout", product: "storefront", share: 5, covers: [] },
      there,
    );
    const checkoutStanding = standingOf({
      measured,
      limitedSince: MONDAY,
      division: { ...checkoutDiv.division, keeps: new Set(["unassigned", "storefront", "storefront/checkout"]) },
      history: labels.history(),
      whoseOf: () => ({ workspace: "ws-1", thread: "seed" }),
      purposeOf: () => ({ owner: "storefront", "work-type": "building", operator: null }),
      going: { held: [], claims: [] },
      expected: () => new Map(),
      borrowers: new Map(),
      corrections: [],
    });
    const syncDecision = blockersOf(
      {
        standing: checkoutStanding,
        covers: checkoutDiv.covers,
        now,
        held: new Set(["ws-1"]),
        place: () => undefined,
        said: () => undefined,
        corrections: [],
      },
      { workspace: "ws-1", thread: "unlabelled-start-thread", provider: "claude", model: "claude-opus-5-6", start: { label: { owner: "storefront/checkout", workType: "building" } } },
    );
    assert.deepEqual(syncDecision.reasons, [], "synchronous start.label.owner admits under Checkout without waiting for broam.db write");

    // And synchronous start.label.workType enforces a closed type cap even with a live reservation and before broam.db is written.
    const cappedDiv = { ...checkoutDiv.division, caps: new Map([["review", { share: 0, only: new Map() }]]), keeps: new Set(["unassigned", "storefront", "storefront/checkout"]) };
    const cappedStanding = standingOf({
      measured,
      limitedSince: MONDAY,
      division: cappedDiv,
      history: labels.history(),
      whoseOf: () => ({ workspace: "ws-1", thread: "seed" }),
      purposeOf: () => ({ owner: "storefront", "work-type": "building", operator: null }),
      going: { held: [], claims: [] },
      expected: () => new Map(),
      borrowers: new Map(),
      corrections: [],
    });
    const syncCap = blockersOf(
      {
        standing: cappedStanding,
        covers: checkoutDiv.covers,
        now,
        held: new Set(["ws-1"]),
        place: () => undefined,
        said: () => undefined,
        corrections: [],
      },
      { workspace: "ws-1", thread: "unlabelled-cap-thread", provider: "claude", model: "claude-opus-5-6", start: { reservedPools: new Set([CLAUDE]), label: { owner: "storefront/checkout", workType: "review" } } },
    );
    assert.deepEqual(syncCap.reasons.map(({ kind }) => kind), ["type-cap"], "synchronous start.label.workType enforces closed type cap without waiting for broam.db write");

    // On Codex (1% used vs 10% * 3/7 line), furthestBehind picks Codex even when listed last, and reserveFor sets aside 0.5%.
    const picked = furthestBehind(standing, "storefront", [{ provider: "claude", model: "claude-opus-5-6" }, { provider: "codex", model: "gpt-6.2-sol" }], []);
    assert.equal(picked?.provider, "codex");
    assert.deepEqual(reserveFor(standing, { owner: "storefront", "work-type": "building", provider: "codex", model: "gpt-6.2-sol", isHeld: true }, []), { [CODEX]: 0.5 });
    store.close();
  });

  test("Store.workflows tracks last start owner and respects workspace removal, undo, and rejoin ordering", () => {
    const store = new Store(null);
    store.join({ workspace: "ws-1", name: "box", address: "http://box", clients: ["agents/box"], token: "t1", session: "{}" }, MONDAY);
    store.recordWorkflow("ws-1", "nightly", "storefront", MONDAY + 10);
    store.recordWorkflow("ws-1", "nightly", "storefront/checkout", MONDAY + 20);
    assert.deepEqual(store.workflows().map(({ workspace, workflow, owner }) => ({ workspace, workflow, owner })), [{ workspace: "ws-1", workflow: "nightly", owner: "storefront/checkout" }]);

    // Removing the workspace hides the workflow; undoing restores it.
    const replaced = store.changeSettings(new Map([["workspace:ws-1:removed", { at: MONDAY + 30, clients: ["agents/box"] }]]), "rem-1");
    store.addChange({ id: "rem-1", action: "workspace.remove", at: MONDAY + 30, by: PERSON, setsLimit: false, revises: true, answer: {}, replaced });
    assert.deepEqual(store.workflows(), []);
    assert.equal(store.putBack(store.change("rem-1")!, "undo-1", MONDAY + 40), "ok");
    assert.equal(store.workflows().length, 1);

    // Removing again and rejoining as fresh keeps the pre-removal workflow hidden until a new start names it again.
    const replaced2 = store.changeSettings(new Map([["workspace:ws-1:removed", { at: MONDAY + 50, clients: ["agents/box"] }]]), "rem-2");
    store.addChange({ id: "rem-2", action: "workspace.remove", at: MONDAY + 50, by: PERSON, setsLimit: false, revises: true, answer: {}, replaced: replaced2 });
    store.join({ workspace: "ws-1", name: "box", address: "http://box", clients: ["agents/box"], token: "t2", session: "{}" }, MONDAY + 60);
    assert.deepEqual(store.workflows(), []);
    store.recordWorkflow("ws-1", "nightly", "billing", MONDAY + 70);
    assert.deepEqual(store.workflows().map(({ owner }) => owner), ["billing"]);
    store.close();
  });

  test("TurnStore keeps one unified start record per (workspace, request_id) and exposes models/messageIds via startOf", () => {
    const store = new TurnStore(null);
    const first = makeStart({
      id: "start-1",
      workspace: "ws-1",
      requestId: "req-shared",
      status: "admitted",
      admittedAt: MONDAY + 10,
      chosen: { instance: "claudeAgent", model: "claude-opus-5-6" },
      models: [{ instance: "claudeAgent", model: "claude-opus-5-6" }, { instance: "codex", model: "gpt-6.2-sol" }],
      threadId: "broam-1",
      commandId: "broam-1-command",
      messageId: "broam-1-message",
      reserved: { [CLAUDE]: 0.5 },
    });
    const otherWs = makeStart({ id: "start-2", workspace: "ws-2", requestId: "req-shared", status: "waiting" });
    store.putStart(first);
    store.putStart(otherWs);
    assert.equal(store.startByRequest("ws-1", "req-shared")?.id, "start-1");
    assert.equal(store.startByRequest("ws-2", "req-shared")?.id, "start-2");
    assert.equal(store.startOfWorkspace("ws-2", "start-1"), null);

    const reuse = makeStart({
      id: "start-3",
      workspace: "ws-1",
      requestId: "req-reuse",
      requestedThread: "broam-1",
      status: "admitted",
      admittedAt: MONDAY + 60,
      chosen: { instance: "codex", model: "gpt-6.2-sol" },
      models: [{ instance: "codex", model: "gpt-6.2-sol" }],
      threadId: "broam-1",
      commandId: "broam-3-command",
      messageId: "broam-3-message",
      reserved: { [CODEX]: 0.5 },
    });
    store.putStart(reuse);
    assert.deepEqual(store.startOf("ws-1", "broam-1"), {
      workspace: "ws-1",
      thread: "broam-1",
      models: [{ instance: "codex", model: "gpt-6.2-sol" }],
      messageIds: ["broam-1-message", "broam-3-message"],
      at: MONDAY + 60,
    });
    store.close();
  });
});
