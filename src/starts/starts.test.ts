import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { withNewBudget, type There } from "../budgets/budgets.ts";
import { waitingOn } from "../budgets/waiting.ts";
import { blockersOf } from "../decisions/blockers.ts";
import { chargeShareOf } from "../decisions/claims.ts";
import { decide, furthestBehind, openNow, reserveFor } from "../decisions/decisions.ts";
import { standingOf, type Going } from "../decisions/standing.ts";
import { Labels } from "../labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, poolId, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { Store, type Person } from "../store/store.ts";
import { recordRunsFromRead, TurnStore } from "../store/turn-store.ts";
import { startModelsForRun } from "../turns/going-on.ts";
import type { Claim, RunRead, ThreadRead } from "../turns/types.ts";
import { BEGINS_WITHIN, delegatedRequestIdOf, idsOfStart, startIdOf, Starts, startClaimsOf, WAITING_FOR, waitingStartsOf, type StartServer } from "./starts.ts";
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
    isNamed: true,
    project: null,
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
    releases: {},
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

    const division = withNewBudget({ division: { reserve: { share: 10, only: new Map() }, budgets: new Map(), caps: new Map(), keeps: new Set(), finished: new Set() }, covers: new Map() }, { name: "Storefront", owner: "storefront", product: null, share: 30, covers: [] }, { pools: new Map([[CLAUDE, "Claude"], [FABLE, "Claude Fable"], [CODEX, "Codex"]]), sources: new Set() }).division;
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
      { division: { reserve: { share: 10, only: new Map() }, budgets: new Map(), caps: new Map(), keeps: new Set(), finished: new Set() }, covers: new Map() },
      { name: "Storefront", owner: "storefront", product: null, share: 10, covers: [] },
      there,
    ).division;
    const labels = new Labels(store, () => new Map(), () => now);
    const measured = {
      at: now,
      through: now,
      accountsLeftOut: [],
      unread: [],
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
    assert.deepEqual(reserveFor(standing, { owner: "storefront", "work-type": "building", provider: "codex", model: "gpt-6.2-sol", isHeld: true }, []), { reserved: { [CODEX]: 0.5 }, releases: {} });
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

  test("self-audit guards: unknown custom instance waits until catalog arrives, request never awaits worker, same-second workflow recovers, crash-safe labeling, delegated message backfill, and reset boundary", async () => {
    let clock: Seconds = MONDAY + 3 * DAY;
    const turnStore = new TurnStore(null);
    const store = new Store(null);
    store.join({ workspace: "ws-1", name: "box", address: "http://box", clients: ["agents/box"], token: "t1", session: "{}" }, MONDAY);
    const labels = new Labels(store, () => new Map(), () => clock);

    let weekStart: Seconds = MONDAY;
    let claudeShare = 10;
    let codexShare = 0;
    const there: There = { pools: new Map([[CLAUDE, "Claude"], [CODEX, "Codex"]]), sources: new Set() };
    const makeStanding = () => {
      const base = withNewBudget(
        { division: { reserve: { share: 10, only: new Map() }, budgets: new Map(), caps: new Map(), keeps: new Set(["unassigned", "storefront"]), finished: new Set() }, covers: new Map() },
        { name: "Storefront", owner: "storefront", product: null, share: claudeShare, covers: [] },
        there,
      ).division;
      const division = {
        ...base,
        budgets: new Map([
          ...base.budgets,
          ["storefront", { ...base.budgets.get("storefront")!, only: new Map([[CLAUDE, claudeShare], [CODEX, codexShare]]) }],
        ]),
      };
      const measured = {
        at: clock,
        through: clock,
        accountsLeftOut: [],
        unread: [],
        models: [],
        pools: [
          {
            id: CLAUDE,
            limit: CLAUDE_LIMIT,
            latest: { at: clock, used: 0, resetsAt: weekStart + WEEK },
            firstReadAt: weekStart,
            prevEnd: 0,
            endedAt: null,
            previous: null,
            state: {
              status: "begun" as const,
              used: 0,
              estimated: false,
              readAt: clock,
              notDivided: 0,
              present: { start: weekStart, from: weekStart, to: clock, end: null, resetsAt: weekStart + WEEK, used: 0, before: 0, outside: 0, divided: 0, workPerPercent: 10, charges: [] },
            },
            charges: [],
            noted: { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] },
            before: () => [],
          },
          {
            id: CODEX,
            limit: CODEX_LIMIT,
            latest: { at: clock, used: 0, resetsAt: weekStart + WEEK },
            firstReadAt: weekStart,
            prevEnd: 0,
            endedAt: null,
            previous: null,
            state: {
              status: "begun" as const,
              used: 0,
              estimated: false,
              readAt: clock,
              notDivided: 0,
              present: { start: weekStart, from: weekStart, to: clock, end: null, resetsAt: weekStart + WEEK, used: 0, before: 0, outside: 0, divided: 0, workPerPercent: 10, charges: [] },
            },
            charges: [],
            noted: { parts: new Map(), back: new Map(), drawn: 0, overrideUsed: new Map(), paid: [] },
            before: () => [],
          },
        ],
      };
      const baseStanding = standingOf({
        measured,
        limitedSince: MONDAY,
        division,
        history: labels.history(),
        whoseOf: () => ({ workspace: "ws-1", thread: "seed" }),
        going: { held: [], claims: [] },
        expected: () => new Map(),
        borrowers: new Map(),
        corrections: [],
      });
      return { ...baseStanding, get claims() { return starts.claims(); } };
    };

    let server: StartServer = {
      isConnected: true,
      hasCatalog: false,
      enabledInstances: [],
      drivers: {},
      agentOf: () => null,
      read: async () => null,
    };
    const workflowGate = Promise.withResolvers<void>();
    const recordedWorkflows: { readonly workspace: string; readonly workflow: string; readonly owner: string }[] = [];
    const labelCalls: { readonly workspace: string; readonly thread: string; readonly owner: string; readonly workType: string }[] = [];
    const starts = new Starts({
      store: turnStore,
      known: store,
      server: (ws) => (ws === "ws-1" ? server : undefined),
      standing: makeStanding,
      through: () => clock,
      corrections: [],
      place: () => undefined,
      labelOf: () => ({ owner: { value: null, from: null }, "work-type": { value: null, from: null }, operator: { value: null, from: null } }),
      isHeld: () => true,
      isRunning: () => false,
      labelThread: async (workspace, thread, parts) => {
        labelCalls.push({ workspace, thread, owner: parts.owner!, workType: parts["work-type"] });
      },
      recordWorkflow: async (workspace, workflow, owner) => {
        recordedWorkflows.push({ workspace, workflow, owner });
        await workflowGate.promise;
      },
      log: { good: () => undefined, plain: () => undefined, bad: () => undefined },
      now: () => clock,
    });

    try {
      // 1. Custom provider instance while hasCatalog === false must WAIT (never bypass budgets), AND request must return immediately without awaiting broam.db's worker!
      const customRes = await starts.request("ws-1", {
        "request-id": "custom-before-catalog",
        owner: "storefront",
        "work-type": "building",
        workflow: "nightly",
        models: [{ "provider-instance": "codex-team", model: "gpt-6.2-sol" }],
      });
      assert.equal("error" in customRes, false);
      assert.equal((customRes as { readonly status: string }).status, "waiting", "unknown custom instance waits until catalog arrives instead of bypassing budgets");
      assert.equal(recordedWorkflows.length, 1, "workflow recording was queued asynchronously without blocking request()");

      // Once catalog arrives mapping codex-team -> codex (whose share is 0%), it stays waiting under Codex's real budget!
      server = {
        isConnected: true,
        hasCatalog: true,
        enabledInstances: ["claudeAgent", "codex-team"],
        drivers: { claudeAgent: "claude", "codex-team": "codex" },
        agentOf: (inst) => (inst === "claudeAgent" ? "claude-code" : inst === "codex-team" ? "codex" : null),
        read: async () => null,
      };
      starts.providersChanged("ws-1");
      starts.review();
      assert.equal((await starts.read("ws-1", (customRes as { readonly start: string }).start, 0) as { readonly status: string }).status, "waiting");

      // Opening Codex admits the waiting custom-instance start automatically!
      codexShare = 10;
      starts.review();
      assert.equal((await starts.read("ws-1", (customRes as { readonly start: string }).start, 0) as { readonly status: string }).status, "admitted");

      // 2. Same-second workflow owner crash recovery: broam.db has old owner at `clock`, TurnStore has newer start at same second with different owner -> syncPending re-queues it!
      store.recordWorkflow("ws-1", "nightly", "billing", clock);
      const wfCountBefore = recordedWorkflows.length;
      starts.syncPending();
      assert.equal(recordedWorkflows.length, wfCountBefore + 1, "syncPending recovers same-second workflow owner mismatch");
      assert.equal(recordedWorkflows.at(-1)?.owner, "storefront");

      // 3. Delegated start heard before matchRun: matchRun backfills message_id so TurnStore.startOf().messageIds stays populated.
      const delReq = await starts.request("ws-1", {
        "request-id": "del-backfill",
        owner: "storefront",
        "work-type": "review",
        "for-thread": "orch-1",
        delegated: true,
        models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
      });
      assert.equal((delReq as { readonly status: string }).status, "admitted");
      const delThread = "thread:delegated-task:command%3Amcp%3Ans%3Adelegate-task%3Adel-backfill";
      starts.heard("ws-1", [{
        workspace: "ws-1",
        id: delThread,
        project: "shop",
        title: "child",
        parent: "orch-1",
        group: null,
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        active: "run-del-1",
        latest: { id: "run-del-1", hasBegun: true, isOver: false, askedAt: clock * 1000, began: (clock + 30) * 1000, endedAt: null, isFailed: false, isStopped: false, limit: null },
        isQueueWaiting: false,
        isGone: false,
      }]);
      // Notice began was 30s ahead of Broam's clock -> clamped to `clock`!
      assert.equal(turnStore.startByRequest("ws-1", "del-backfill")?.runBeganAt, clock, "future T3 Code run.began is clamped to Broam clock");
      assert.equal(turnStore.startByRequest("ws-1", "del-backfill")?.messageId, null);
      starts.matchRun("ws-1", { id: delThread, parent: "orch-1" }, { id: "run-del-1", message: "msg-del-1" });
      assert.deepEqual(turnStore.startOf("ws-1", delThread)?.messageIds, ["msg-del-1"], "matchRun backfills message_id after heard observed the run first");

      // 4. Crash between Labels.say and markStartLabelled:
      // (a) Person relabelled thread after beganAt -> syncPending marks labelledAt and does NOT overwrite person's label!
      const crashStartA = makeStart({
        id: "start-crash-a",
        requestId: "crash-a",
        owner: "storefront",
        workType: "building",
        status: "admitted",
        admittedAt: clock,
        chosen: { instance: "claudeAgent", model: "claude-opus-5-6" },
        threadId: "thread-crash-a",
        commandId: "cmd-a",
        messageId: "msg-a",
        runId: "run-a",
        runBeganAt: clock,
        labelledAt: null,
      });
      turnStore.putStart(crashStartA);
      store.addLabelEvent({ kind: "said", workspace: "ws-1", thread: "thread-crash-a", part: "owner", value: "billing", by: PERSON }, clock + 5);
      const labelsBeforeA = labelCalls.length;
      starts.syncPending();
      assert.equal(labelCalls.length, labelsBeforeA, "syncPending does not overwrite a person's newer relabel");
      assert.equal(turnStore.startByRequest("ws-1", "crash-a")?.labelledAt, clock + 5);

      // (b) Labels.say already committed the exact same start label at beganAt before crash -> syncPending marks labelledAt without duplicating!
      const crashStartB = makeStart({
        id: "start-crash-b",
        requestId: "crash-b",
        owner: "storefront",
        workType: "review",
        status: "admitted",
        admittedAt: clock,
        chosen: { instance: "claudeAgent", model: "claude-opus-5-6" },
        threadId: "thread-crash-b",
        commandId: "cmd-b",
        messageId: "msg-b",
        runId: "run-b",
        runBeganAt: clock,
        labelledAt: null,
      });
      turnStore.putStart(crashStartB);
      store.addLabelEvent({ kind: "said", workspace: "ws-1", thread: "thread-crash-b", part: "owner", value: "storefront", by: { workspace: "ws-1" } }, clock);
      store.addLabelEvent({ kind: "said", workspace: "ws-1", thread: "thread-crash-b", part: "work-type", value: "review", by: { workspace: "ws-1" } }, clock);
      const labelsBeforeB = labelCalls.length;
      starts.syncPending();
      assert.equal(labelCalls.length, labelsBeforeB, "syncPending does not duplicate an already-committed start label");
      assert.equal(turnStore.startByRequest("ws-1", "crash-b")?.labelledAt, clock);

      // 5. Weekly reset boundary: reservation from Week 1 neither bypasses Week 2 closed budget NOR consumes Week 2 room!
      const preReset = (await starts.request("ws-1", {
        "request-id": "week1-res",
        owner: "storefront",
        "work-type": "building",
        models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
      })) as { readonly start: string; readonly "thread-id": string; readonly "message-id": string };
      // Advance across weekly reset by 2 minutes (< 10 minute expiry) and set Week 2 share to 0.4%!
      weekStart = clock + MINUTE;
      clock = weekStart + MINUTE;
      claudeShare = 0.4;
      // (a) A new Week 2 start sees 0% reserved in Week 2 (Week 1 reservation ignored) and is ADMITTED!
      const week2Start = await starts.request("ws-1", {
        "request-id": "week2-fresh",
        owner: "storefront",
        "work-type": "building",
        models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
      });
      assert.equal((week2Start as { readonly status: string }).status, "admitted", "Week 1 reservation does not phantom-block Week 2 starts after reset");
      // (b) Week 1 start's own hook gets reservedPools === undefined after the reset!
      const ctx = starts.matchRun("ws-1", { id: preReset["thread-id"], parent: null }, { id: "run-pre-reset", message: preReset["message-id"] });
      assert.equal(ctx?.reservedPools, undefined, "Week 1 reservation does not grant reservedPools after Week 2 reset");
    } finally {
      workflowGate.resolve();
      await starts.stop();
      turnStore.close();
      store.close();
    }
  });

  test("PR 52 review rulings & issues 53/54 unit guards: deterministic IDs, per-run chargeShareOf and openNow, per-run startModelsForRun, bounded reads, settleReservations, and 5-week workflow expiry", () => {
    // 1. Ruling 4 (r5091549459): startIdOf is a length-prefixed SHA-256 digest of (workspace, requestId) with zero randomness.
    const idA = startIdOf("ws-1", "req-42");
    assert.equal(idA, startIdOf("ws-1", "req-42"), "same workspace and requestId always derive the same start ID");
    assert.notEqual(idA, startIdOf("ws-2", "req-42"), "different workspaces derive different start IDs");
    assert.notEqual(startIdOf("a", "bc"), startIdOf("ab", "c"), "length prefix prevents boundary collisions");
    assert.deepEqual(idsOfStart(idA, null), idsOfStart(startIdOf("ws-1", "req-42"), null));

    // 2. Ruling 2 (r5091548594): chargeShareOf shrinks a reservation only from the interval its own run began, less other runs by time, and by 0 while unbegun.
    const unbegun: Claim = {
      id: "start-u",
      workspace: "ws-1",
      thread: "t-reuse",
      run: null,
      after: null,
      at: MONDAY + 60,
      beganAt: null,
      endedAt: null,
      budget: "storefront",
      parts: { [CLAUDE]: 0.5 },
      isReservation: true,
    };
    assert.equal(chargeShareOf(unbegun, MONDAY), 0, "unbegun reservation never shrinks in admission interval");
    assert.equal(chargeShareOf(unbegun, MONDAY + INTERVAL), 0, "unbegun reservation never shrinks in later intervals either");

    const begunShared: Claim = {
      ...unbegun,
      id: "start-b",
      run: "run-2",
      beganAt: MONDAY + 180,
      endedAt: MONDAY + 240,
      otherRuns: [
        { run: "run-1", beganAt: MONDAY, endedAt: MONDAY + 120 },
        { run: "run-2", beganAt: MONDAY + 180, endedAt: MONDAY + 240 },
      ],
    };
    assert.ok(Math.abs(chargeShareOf(begunShared, MONDAY) - 1 / 3) < 1e-9, "earlier run [0,120] vs own [180,240] gives 60/(60+120)=1/3");
    assert.equal(chargeShareOf(begunShared, MONDAY - INTERVAL), 0, "interval before run began gives 0");
    assert.equal(chargeShareOf(begunShared, MONDAY + INTERVAL), 0, "interval after run ended gives 0");

    const stillRunningShared: Claim = {
      ...begunShared,
      endedAt: null,
      otherRuns: [{ run: "run-1", beganAt: MONDAY, endedAt: MONDAY + 120 }],
    };
    assert.ok(Math.abs(chargeShareOf(stillRunningShared, MONDAY) - 0.5) < 1e-9, "earlier [0,120] vs running [180,300) gives 120/240=0.5");
    assert.equal(chargeShareOf(stillRunningShared, MONDAY + INTERVAL), 1, "next interval with no other run gives full share 1");

    const laterRunShared: Claim = {
      ...begunShared,
      otherRuns: [{ run: "run-3", beganAt: MONDAY + 250, endedAt: MONDAY + 300 }],
    };
    assert.ok(Math.abs(chargeShareOf(laterRunShared, MONDAY) - 60 / 110) < 1e-9, "later run [250,300] in same interval reduces share to 60/110");

    // Ruling 2: openNow excludes a reservation ONLY for its own run, never for the whole thread or another run on it.
    const poolNow = {
      id: CLAUDE,
      beganAt: MONDAY,
      lending: { can: 0.5, borrower: "storefront", next: null },
      charged: new Map<string, number>(),
      slices: new Map([["storefront", { share: 10, used: 10, ordinary: 10, back: 0, byReset: 0, shown: { used: 10, borrowed: 0, from: [], lent: 0 } }]]),
    } as unknown as Parameters<typeof openNow>[0];
    const runningRes: Claim = { ...begunShared, endedAt: null };
    assert.equal(openNow(poolNow, { claims: [unbegun] }, "storefront", { workspace: "ws-1", thread: "t-reuse" }), 0, "unbegun reservation on thread still counts against openNow without ownRun");
    assert.equal(openNow(poolNow, { claims: [runningRes] }, "storefront", { workspace: "ws-1", thread: "t-reuse" }), 0, "begun reservation still counts against openNow when no run is named");
    assert.equal(openNow(poolNow, { claims: [runningRes] }, "storefront", { workspace: "ws-1", thread: "t-reuse" }, "run-other"), 0, "begun reservation still counts against another run on the same thread");
    assert.equal(openNow(poolNow, { claims: [runningRes] }, "storefront", { workspace: "ws-1", thread: "t-reuse" }, "run-2"), 0.5, "only the reservation's own run excludes it from openNow");

    // 3. Ruling 6 (r5091549285): startModelsForRun picks each held run's own originating start, never a newer start on the thread.
    const mkRun = (id: string, message: string, extra: Partial<RunRead> = {}): RunRead => ({
      id,
      hasBegun: true,
      isOver: true,
      askedAt: MONDAY * 1000,
      began: MONDAY * 1000,
      endedAt: (MONDAY + 5) * 1000,
      limit: null,
      isFailed: false,
      isStopped: false,
      instance: "claudeAgent",
      model: "claude-opus-5-6",
      conversation: "conv-1",
      message,
      createdBy: "user",
      scheduledTaskId: null,
      isWake: false,
      isPrompt: true,
      continues: null,
      hasWorked: true,
      canResume: true,
      ...extra,
    });
    const multi = [{ instance: "claudeAgent", model: "claude-opus-5-6" }, { instance: "codex", model: "gpt-6.2-sol" }];
    const single = [{ instance: "claudeAgent", model: "claude-opus-5-6" }];
    const startsOnThread = [
      { models: multi, messageId: "msg-s1", runId: "r1", at: MONDAY + 10 },
      { models: single, messageId: "msg-s2", runId: null, at: MONDAY + 20 },
      { models: multi, messageId: null, runId: "r-del", at: MONDAY + 30 },
    ];
    const runsOnThread = [
      mkRun("r1", "msg-s1"),
      mkRun("r1-wake", "wake-1", { isWake: true }),
      mkRun("r1-cont", "broam:resume:r1:message", { continues: "r1" }),
      mkRun("r-person", "user-msg", { createdBy: "user" }),
      mkRun("r-sched", "sched-msg", { scheduledTaskId: "sched-1" }),
      mkRun("r2", "msg-s2"),
      mkRun("r-del", "agent-msg", { createdBy: "agent" }),
      mkRun("r-del-wake", "wake-del", { isWake: true }),
    ];
    assert.deepEqual(startModelsForRun(runsOnThread, "r1", startsOnThread), multi, "r1 keeps Start 1 models despite newer unbegun single-provider Start 2");
    assert.deepEqual(startModelsForRun(runsOnThread, "r1-wake", startsOnThread), multi, "wake after r1 keeps Start 1 models");
    assert.deepEqual(startModelsForRun(runsOnThread, "r1-cont", startsOnThread), multi, "continuation of r1 keeps Start 1 models");
    assert.deepEqual(startModelsForRun(runsOnThread, "r2", startsOnThread), single, "r2 keeps Start 2 single-provider models");
    assert.equal(startModelsForRun(runsOnThread, "r-person", startsOnThread), null, "person run gets no start models");
    assert.equal(startModelsForRun(runsOnThread, "r-sched", startsOnThread), null, "unstarted scheduled task gets no start models");
    assert.deepEqual(startModelsForRun(runsOnThread, "r-del", startsOnThread), multi, "delegated start matches by runId when messageId is null");
    assert.deepEqual(startModelsForRun(runsOnThread, "r-del-wake", startsOnThread), multi, "wake after delegated start matches by runId");

    // 4. Issue #54: bounded activeWaitingStarts/reservedStarts, settleReservations clearing expired/counted/reset orphaned rows, and 5-week workflow expiry.
    const tStore = new TurnStore(null);
    const now = MONDAY + 2 * HOUR;
    tStore.putStart(makeStart({ id: "start-stale-wait", requestId: "w-stale", status: "waiting", createdAt: MONDAY, lastAskedAt: now - WAITING_FOR }));
    tStore.putStart(makeStart({ id: "start-live-wait", requestId: "w-live", status: "waiting", createdAt: MONDAY + 1, lastAskedAt: now - WAITING_FOR + 1 }));
    tStore.putStart(makeStart({ id: "start-exp-unbegun", requestId: "r-exp", status: "admitted", admittedAt: now - BEGINS_WITHIN, threadId: "t-e", reserved: { [CLAUDE]: 0.5 } }));
    tStore.putStart(makeStart({ id: "start-counted-end", requestId: "r-end", status: "admitted", admittedAt: now - 2 * INTERVAL, threadId: "t-c", runId: "rc", runBeganAt: now - 2 * INTERVAL, runEndedAt: now - INTERVAL - 1, reserved: { [CLAUDE]: 0.5 } }));
    tStore.putStart(makeStart({ id: "start-orphan-prev", requestId: "r-orp", status: "admitted", admittedAt: MONDAY - HOUR, threadId: "t-o", runId: "ro", runBeganAt: MONDAY - HOUR, runEndedAt: null, reserved: { [CLAUDE]: 0.5 } }));
    tStore.putStart(makeStart({ id: "start-live-res", requestId: "r-live", status: "admitted", admittedAt: now - 60, threadId: "t-l", runId: "rl", runBeganAt: now - 50, runEndedAt: null, reserved: { [CLAUDE]: 0.5 } }));

    assert.deepEqual(tStore.activeWaitingStarts(now - WAITING_FOR).map(({ id }) => id), ["start-live-wait"], "activeWaitingStarts skips stale waiting rows in SQL");
    assert.deepEqual(tStore.reservedStarts(now, now - BEGINS_WITHIN).map(({ id }) => id), ["start-orphan-prev", "start-live-res"], "reservedStarts SQL filter skips expired unbegun and counted ended rows");

    const settled = tStore.settleReservations(now, now - BEGINS_WITHIN, new Map([[CLAUDE, MONDAY]]), now - WEEK);
    assert.equal(settled, 3, "settleReservations clears expired unbegun, counted ended, and pre-reset orphaned unended rows");
    assert.deepEqual(tStore.reservedStarts().map(({ id }) => id), ["start-live-res"], "only the current-period live reservation keeps reserved != {}");
    assert.notEqual(tStore.start("start-orphan-prev"), null, "settling clears reserved without deleting the row needed for replay");
    tStore.forget(MONDAY + 6 * WEEK);
    assert.equal(tStore.start("start-orphan-prev"), null, "settled orphaned row is cleanly purged by 5-week forget");
    tStore.close();

    const sStore = new Store(null);
    sStore.join({ workspace: "ws-1", name: "box", address: "http://box", clients: ["agents/box"], token: "t1", session: "{}" }, MONDAY);
    sStore.recordWorkflow("ws-1", "wf-old", "storefront", MONDAY);
    sStore.recordWorkflow("ws-1", "wf-fresh", "storefront", MONDAY + 2 * WEEK);
    const fiveWeeksLater = MONDAY + 5 * WEEK + 1;
    assert.deepEqual(sStore.workflows(fiveWeeksLater - 5 * WEEK).map(({ workflow }) => workflow), ["wf-fresh"], "workflows(since) hides workflows older than 5 weeks");
    sStore.forgetWorkflows(fiveWeeksLater - 5 * WEEK);
    assert.deepEqual(sStore.workflows().map(({ workflow }) => workflow), ["wf-fresh"], "forgetWorkflows purges rows older than 5 weeks");
    sStore.close();
  });

  test("PR 52 Round 2/3 unit guards: per-run final-state end, delegated child retention past 5 weeks, and withdrawn requeue order", () => {
    const tStore = new TurnStore(null);
    try {
      // 1. Per-run final-state end: only a run's own final state ends that run; other runs, active: null, or preparing/queued runs touch nothing.
      const mkReadRun = (id: string, began: number, extra: Partial<RunRead> = {}): RunRead => ({
        id,
        hasBegun: true,
        isOver: false,
        isQueued: false,
        askedAt: began,
        began,
        endedAt: null,
        limit: null,
        isFailed: false,
        isStopped: false,
        instance: "claudeAgent",
        model: "claude-opus-5-6",
        conversation: "conv-1",
        message: `msg-${id}`,
        createdBy: "user",
        scheduledTaskId: null,
        isWake: false,
        isPrompt: true,
        continues: null,
        hasWorked: false,
        canResume: true,
        ...extra,
      });
      const spanOf = (runId: string) => tStore.runSpansOfThread("ws-1", "t-1").find(({ run }) => run === runId) ?? null;
      const mkRead = (runs: readonly RunRead[], extra: Partial<ThreadRead> = {}): ThreadRead => ({
        thread: { workspace: "ws-1", id: "t-1", project: "p", title: "t", parent: null, group: null, latestRun: null, latestRunAt: MONDAY + 30, model: { instance: "claudeAgent", model: "claude-opus-5-6" } },
        model: { instance: "claudeAgent", model: "claude-opus-5-6" },
        present: runs.find((r) => !r.isOver && !r.isQueued) ?? null,
        last: runs.findLast((r) => r.isOver && (r.hasBegun || r.isFailed)) ?? null,
        run: (id) => runs.find((one) => one.id === id) ?? null,
        runs,
        limited: [],
        isQueueHeld: false,
        conversations: [{ id: "conv-1", isOwn: true }],
        isGone: false,
        isDeleted: false,
        ...extra,
      });
      const r1 = mkReadRun("run-1", (MONDAY + 10) * 1000, { isOver: true, endedAt: (MONDAY + 20) * 1000 });
      const r2 = mkReadRun("run-2", (MONDAY + 30) * 1000, { isOver: false });
      recordRunsFromRead(tStore, "ws-1", mkRead([r1, r2]), MONDAY + 30, "run-2");
      assert.equal(spanOf("run-1"), null, "prior completed run seen only in read creates no fabricated Broam-clock span");
      assert.deepEqual(spanOf("run-2"), { run: "run-2", beganAt: MONDAY + 30, endedAt: null });

      // Queued or cancelled-before-start runs behind run-2 create no span and leave run-2 open!
      const rQueued = mkReadRun("run-q", (MONDAY + 35) * 1000, { hasBegun: false, isOver: false, isQueued: true });
      const rCanc = mkReadRun("run-c", (MONDAY + 36) * 1000, { hasBegun: false, isOver: true, isStopped: true, endedAt: (MONDAY + 37) * 1000 });
      recordRunsFromRead(tStore, "ws-1", mkRead([r1, r2, rQueued, rCanc]), MONDAY + 38, null);
      assert.equal(spanOf("run-q"), null, "queued run creates no span");
      assert.equal(spanOf("run-c"), null, "cancelled-before-start run creates no span");
      assert.equal(spanOf("run-2")?.endedAt, null, "queued and cancelled-before-start runs leave run-2 open");

      // Direct final state for run-2 ends run-2!
      recordRunsFromRead(tStore, "ws-1", mkRead([r1, { ...r2, isOver: true, endedAt: (MONDAY + 50) * 1000 }]), MONDAY + 50, null);
      assert.equal(spanOf("run-2")?.endedAt, MONDAY + 50);

      // Exhaustive per-state table for recordRunsFromRead: what every T3 Code run state means for begin, end, run_span, and an adjacent active start.
      const stateTable: readonly {
        readonly status: string;
        readonly hasBegun: boolean;
        readonly isOver: boolean;
        readonly isQueued: boolean;
        readonly isFailed: boolean;
        readonly isStopped: boolean;
        readonly createsFreshSpan: boolean;
        readonly endsOwnBegunSpan: boolean;
        readonly endsAdjacentActive: boolean;
      }[] = [
        { status: "queued", hasBegun: false, isOver: false, isQueued: true, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "preparing-unbegun", hasBegun: false, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "preparing-begun", hasBegun: true, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: true, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "starting-unbegun", hasBegun: false, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "starting-begun", hasBegun: true, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: true, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "running", hasBegun: true, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: true, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "waiting", hasBegun: true, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: true, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "completed-begun", hasBegun: true, isOver: true, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "completed-unbegun", hasBegun: false, isOver: true, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "failed-begun", hasBegun: true, isOver: true, isQueued: false, isFailed: true, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "failed-unbegun", hasBegun: false, isOver: true, isQueued: false, isFailed: true, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "interrupted-begun", hasBegun: true, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "interrupted-unbegun", hasBegun: false, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "cancelled-begun", hasBegun: true, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "cancelled-unbegun", hasBegun: false, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "rolled_back-begun", hasBegun: true, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "rolled_back-unbegun", hasBegun: false, isOver: true, isQueued: false, isFailed: false, isStopped: true, createsFreshSpan: false, endsOwnBegunSpan: true, endsAdjacentActive: false },
        { status: "unknown-unbegun", hasBegun: false, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: false, endsOwnBegunSpan: false, endsAdjacentActive: false },
        { status: "unknown-begun", hasBegun: true, isOver: false, isQueued: false, isFailed: false, isStopped: false, createsFreshSpan: true, endsOwnBegunSpan: false, endsAdjacentActive: false },
      ];
      for (const [idx, row] of stateTable.entries()) {
        const thread = `t-table-${idx}`;
        const activeId = `active-${idx}`;
        const probeId = `probe-${idx}`;
        const ownBegunId = `own-${idx}`;
        const startId = `start-table-${idx}`;
        tStore.putStart(makeStart({ id: startId, requestId: `req-table-${idx}`, status: "admitted", admittedAt: MONDAY + 10, threadId: thread, runId: activeId, runBeganAt: MONDAY + 10, runEndedAt: null, reserved: { [CLAUDE]: 0.5 } }));
        tStore.recordRunBegan("ws-1", thread, activeId, MONDAY + 10);
        tStore.recordRunBegan("ws-1", thread, ownBegunId, MONDAY + 12);
        const activeRun = mkReadRun(activeId, (MONDAY + 10) * 1000, { hasBegun: true, isOver: false });
        const probeRun = mkReadRun(probeId, (MONDAY + 20) * 1000, { hasBegun: row.hasBegun, isOver: row.isOver, isQueued: row.isQueued, isFailed: row.isFailed, isStopped: row.isStopped, endedAt: row.isOver ? (MONDAY + 25) * 1000 : null });
        const ownRun = mkReadRun(ownBegunId, (MONDAY + 12) * 1000, { hasBegun: row.hasBegun, isOver: row.isOver, isQueued: row.isQueued, isFailed: row.isFailed, isStopped: row.isStopped, endedAt: row.isOver ? (MONDAY + 25) * 1000 : null });
        const readForThread: ThreadRead = {
          ...mkRead([activeRun, probeRun, ownRun]),
          thread: { workspace: "ws-1", id: thread, project: "p", title: "t", parent: null, group: null, latestRun: null, latestRunAt: MONDAY + 25, model: { instance: "claudeAgent", model: "claude-opus-5-6" } },
        };
        recordRunsFromRead(tStore, "ws-1", readForThread, MONDAY + 30, null);
        const spans = new Map(tStore.runSpansOfThread("ws-1", thread).map((s) => [s.run, s]));
        assert.equal(spans.has(probeId), row.createsFreshSpan, `${row.status}: fresh run_span`);
        assert.equal(spans.get(ownBegunId)?.endedAt !== null, row.endsOwnBegunSpan, `${row.status}: ends own begun run_span`);
        assert.equal(spans.get(activeId)?.endedAt !== null, row.endsAdjacentActive, `${row.status}: adjacent active run_span`);
        assert.equal(tStore.start(startId)?.runEndedAt !== null, row.endsAdjacentActive, `${row.status}: adjacent active start`);
      }

      // Archived thread (isGone: true, isDeleted: false) is read like any other; deleted thread (isDeleted: true) ends all unended runs/starts.
      const archThread = "t-arch-unit";
      tStore.putStart(makeStart({ id: "start-arch-unit", requestId: "req-arch-unit", status: "admitted", admittedAt: MONDAY + 10, threadId: archThread, runId: "r-arch-1", runBeganAt: MONDAY + 10, runEndedAt: null, reserved: { [CLAUDE]: 0.5 } }));
      tStore.recordRunBegan("ws-1", archThread, "r-arch-1", MONDAY + 10);
      const archActive = mkReadRun("r-arch-1", (MONDAY + 10) * 1000, { hasBegun: true, isOver: false });
      recordRunsFromRead(
        tStore,
        "ws-1",
        { ...mkRead([archActive], { isGone: true, isDeleted: false }), thread: { workspace: "ws-1", id: archThread, project: "p", title: "t", parent: null, group: null, latestRun: null, latestRunAt: MONDAY + 10, model: { instance: "claudeAgent", model: "claude-opus-5-6" } } },
        MONDAY + 40,
        null,
      );
      assert.equal(tStore.start("start-arch-unit")?.runEndedAt, null, "archived thread does not end active start");
      assert.equal(tStore.runSpansOfThread("ws-1", archThread).find(({ run }) => run === "r-arch-1")?.endedAt, null, "archived thread does not end active span");

      recordRunsFromRead(
        tStore,
        "ws-1",
        { ...mkRead([archActive], { isGone: true, isDeleted: true }), thread: { workspace: "ws-1", id: archThread, project: "p", title: "t", parent: null, group: null, latestRun: null, latestRunAt: MONDAY + 10, model: { instance: "claudeAgent", model: "claude-opus-5-6" } } },
        MONDAY + 50,
        null,
      );
      assert.equal(tStore.start("start-arch-unit")?.runEndedAt, MONDAY + 50, "deleted thread ends active start");
      assert.equal(tStore.runSpansOfThread("ws-1", archThread).find(({ run }) => run === "r-arch-1")?.endedAt, MONDAY + 50, "deleted thread ends active span");

      // 2. Ruling 2 (r5092036727): seen delegated start survives 5-week forget, while unseen delegated & ordinary starts go; deleting child or removing workspace deletes it.
      tStore.putStart(makeStart({ id: "start-del-seen", requestId: "del-seen", delegated: true, forThread: "orch-1", status: "admitted", createdAt: MONDAY, lastAskedAt: MONDAY, admittedAt: MONDAY, threadId: "child-seen", runId: "r-del", runBeganAt: MONDAY, runEndedAt: MONDAY + 5, reserved: {} }));
      tStore.putStart(makeStart({ id: "start-del-unseen", requestId: "del-unseen", delegated: true, forThread: "orch-1", status: "admitted", createdAt: MONDAY, lastAskedAt: MONDAY, admittedAt: MONDAY, threadId: null, runId: null, reserved: {} }));
      tStore.putStart(makeStart({ id: "start-caller-old", requestId: "caller-old", delegated: false, status: "admitted", createdAt: MONDAY, lastAskedAt: MONDAY, admittedAt: MONDAY, threadId: "broam-old", runId: "r-old", runBeganAt: MONDAY, runEndedAt: MONDAY + 5, reserved: {} }));
      tStore.forget(MONDAY + 6 * WEEK, new Set(["ws-1"]));
      assert.notEqual(tStore.start("start-del-seen"), null, "seen delegated start survives 5-week cleanup while child still exists");
      assert.equal(tStore.start("start-del-unseen"), null, "unseen delegated start is still pruned at 5 weeks");
      assert.equal(tStore.start("start-caller-old"), null, "ordinary caller start is still pruned at 5 weeks");

      // Deleting the child thread removes the seen delegated row once settled!
      tStore.markDelegatedChildGone("ws-1", "child-seen");
      assert.equal(tStore.start("start-del-seen"), null, "markDelegatedChildGone deletes settled delegated start row");

      // If the child is deleted while its reservation is still live, keep row until settleReservations clears reserved, then delete it!
      tStore.putStart(makeStart({ id: "start-del-live", requestId: "del-live", delegated: true, forThread: "orch-1", status: "admitted", createdAt: MONDAY, lastAskedAt: MONDAY, admittedAt: MONDAY, threadId: "child-live", runId: "r-live", runBeganAt: MONDAY, runEndedAt: MONDAY + 5, reserved: { [CLAUDE]: 0.5 } }));
      tStore.markDelegatedChildGone("ws-1", "child-live");
      assert.notEqual(tStore.start("start-del-live"), null, "live reservation keeps deleted child's start row until ending interval is counted");
      tStore.settleReservations(MONDAY + INTERVAL, MONDAY, new Map([[CLAUDE, MONDAY]]), MONDAY - WEEK);
      assert.equal(tStore.start("start-del-live"), null, "settleReservations removes deleted child's row once its reservation is cleared");

      // Permanent workspace removal deletes even a seen delegated start!
      tStore.putStart(makeStart({ id: "start-del-ws", requestId: "del-ws", delegated: true, forThread: "orch-1", status: "admitted", createdAt: MONDAY, lastAskedAt: MONDAY, admittedAt: MONDAY, threadId: "child-ws", runId: "r-ws", runBeganAt: MONDAY, runEndedAt: MONDAY + 5, reserved: {} }));
      tStore.forget(MONDAY + 6 * WEEK, new Set(["other-ws"]));
      assert.equal(tStore.start("start-del-ws"), null, "removing workspace deletes its seen delegated start");

      // 3. Ruling 3 (Issue #53 comment): withdrawn start revived in the SAME second or a LATER second queues at the end behind B!
      const sA = makeStart({ id: "start-q-a", requestId: "q-a", status: "waiting", createdAt: MONDAY, lastAskedAt: MONDAY });
      const sB = makeStart({ id: "start-q-b", requestId: "q-b", status: "waiting", createdAt: MONDAY, lastAskedAt: MONDAY });
      tStore.putStart(sA);
      tStore.putStart(sB);
      tStore.putStart({ ...sA, status: "withdrawn", withdrawnAt: MONDAY });
      tStore.reviveStart({ ...sA, status: "waiting", createdAt: MONDAY, lastAskedAt: MONDAY, withdrawnAt: null });
      assert.deepEqual(tStore.activeWaitingStarts(MONDAY - 1).map(({ id }) => id), ["start-q-b", "start-q-a"], "withdrawn start revived in the same second queues behind B");
      tStore.putStart({ ...sB, status: "withdrawn", withdrawnAt: MONDAY + 5 });
      tStore.reviveStart({ ...sB, status: "waiting", createdAt: MONDAY + 5, lastAskedAt: MONDAY + 5, withdrawnAt: null });
      assert.deepEqual(tStore.activeWaitingStarts(MONDAY - 1).map(({ id }) => id), ["start-q-a", "start-q-b"], "withdrawn start revived in a later second updates created_at and queues at the end");
    } finally {
      tStore.close();
    }
  });

  test("an in-flight start label finishing after workspace removal does not mark labelledAt, and syncPending labels it once rejoined", async () => {
    const store = new Store(null);
    const turnStore = new TurnStore(null);
    try {
      let joined = true;
      const gate = Promise.withResolvers<void>();
      let labelCalls = 0;
      const s = makeStart({ id: "start-rem-label", requestId: "req-rem-label", status: "admitted", owner: "storefront", workType: "review", threadId: "t-rem", messageId: "msg-rem", admittedAt: MONDAY, runId: null });
      turnStore.putStart(s);
      const starts = new Starts({
        store: turnStore,
        known: {
          ...store,
          workspaces: () => (joined ? [{ id: "ws-1", name: "ws-1", address: "http://ws-1", clients: ["c1"], held: true, session: "{}", joinedAt: MONDAY }] : []),
          latestSaidAt: () => null,
          saidOf: () => undefined,
          workflows: () => [],
          needsOf: () => [],
        },
        server: () => ({ isConnected: true, hasCatalog: true, enabledInstances: ["claudeAgent"], drivers: { claudeAgent: "claude" }, agentOf: () => "claude-code", read: async () => null }),
        standing: () => ({ through: MONDAY, isLimited: true, division: { budgets: [], revision: 0 }, pools: new Map(), budgets: new Map(), covers: [], accounts: [], claims: [], borrowers: new Map(), workTypes: [] } as unknown as ReturnType<ConstructorParameters<typeof Starts>[0]["standing"]>),
        through: () => MONDAY,
        corrections: [],
        place: () => undefined,
        labelOf: () => ({ owner: { value: null, from: null }, "work-type": { value: null, from: null }, operator: { value: null, from: null } }),
        isHeld: () => true,
        isRunning: () => false,
        labelThread: async () => {
          labelCalls++;
          if (labelCalls === 1) await gate.promise;
        },
        recordWorkflow: async () => undefined,
        log: { good: () => undefined, plain: () => undefined, bad: () => undefined },
        now: () => MONDAY + 10,
      });
      starts.matchRun("ws-1", { id: "t-rem", parent: null }, { id: "run-rem-1", message: "msg-rem" });
      assert.equal(labelCalls, 1);
      // Workspace is removed while labelThread is in flight: resolving labelThread must NOT mark labelledAt!
      joined = false;
      gate.resolve();
      await new Promise((r) => setImmediate(r));
      assert.equal(turnStore.start("start-rem-label")?.labelledAt, null, "in-flight label finishing for a removed workspace leaves labelledAt unset");

      // Once workspace is back (e.g. after undo), syncPending retries labeling and marks labelledAt!
      joined = true;
      starts.syncPending();
      await new Promise((r) => setImmediate(r));
      assert.equal(labelCalls, 2);
      assert.equal(turnStore.start("start-rem-label")?.labelledAt, MONDAY + 10);
      await starts.stop();
    } finally {
      turnStore.close();
      store.close();
    }
  });

  test("that a start lost its ready work is kept for five weeks from then, however long it had been admitted, and its request ID is free at once", () => {
    const store = new TurnStore(null);
    const now = MONDAY + 10 * WEEK;
    store.putStart(makeStart({ status: "admitted", admittedAt: MONDAY, createdAt: MONDAY, launchId: "launch-1", threadId: "late", messageId: "late-message", reserved: { [CLAUDE]: 1 } }));
    store.takeStart("start-aaaa1111bbbb2222", now);
    assert.equal(store.startByRequest("ws-1", "req-1"), null);
    store.forget(now);
    assert.deepEqual(store.takenStarts("ws-1", "late").map(({ status, messageId, reserved }) => [status, messageId, reserved]), [["taken", "late-message", {}]]);
    store.forget(now + 1);
    assert.deepEqual(store.takenStarts("ws-1", "late"), []);
    store.close();
  });
});
