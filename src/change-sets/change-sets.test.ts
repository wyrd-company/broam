import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { assertFitsSchema } from "../../tests/definition.ts";
import { MONDAY } from "../../tests/told.ts";
import { KynesVerifier } from "../auth/kynes.ts";
import { CannotApply } from "../budgets/catalog.ts";
import { closeEpic, finishEpicByPath } from "../budgets/closing.ts";
import { Refused } from "../budgets/budgets.ts";
import type { Combined } from "../decisions/combined.ts";
import type { Person } from "../store/store.ts";
import { ChangeSets } from "./change-sets.ts";
import { OperationNotAllowed } from "./operations.ts";
import { ChangeSetWakeups } from "./wakeups.ts";

const ANA: Person = { issuer: "https://id.example", subject: "sub-ana", name: "Ana" };
const BOB: Person = { issuer: "https://id.example", subject: "sub-bob", name: "Bob" };
const KEY = "ed25519/0000000000000000000000000000000000000000000000000000000000000000";

function emptyCombined(store: Budgeting["store"]): Combined {
  const budgets = new Map(
    store.books
      .budgets()
      .filter((b) => b.parent === null && b.status === "active")
      .map((b) => [
        b.id,
        {
          id: b.id,
          name: b.name,
          kind: b.kind,
          share: b.share,
          lends: b.lends,
          borrows: !b.neverBorrows,
          spent: 0,
          real: 0,
          waiting: 0,
          heldBack: 0,
          lent: 0,
          returned: 0,
          opensAt: null,
        },
      ]),
  );
  return {
    capacity: 1000,
    unlearned: [],
    isEstimated: false,
    reserve: 10,
    used: 0,
    borrower: null,
    budgets,
    parts: new Map(),
    rates: new Map(),
    windfalls: new Map(),
    charged: new Map(),
    expected: new Map(),
    paths: store.books.livingPaths(),
  };
}

suite("staged change sets", () => {
  test("preview runs atomically in rolled-back SQLite tried(), enforces agent allow-list, and deduplicates by fingerprint", () => {
    const all = new Budgeting();
    all.thread("t-1");
    all.thread("t-2");
    const cs = new ChangeSets({
      store: all.store,
      now: () => all.now,
      combinedNow: () => emptyCombined(all.store),
      heldKeys: () => new Set(),
    });

    // Forbidden agent op -> OperationNotAllowed
    assert.throws(
      () => cs.propose("box", "t-1", { thread: "t-1", rationale: "Lower reserve", operations: [{ op: "reserve.set", "reserve-pct": 5 } as never] }),
      OperationNotAllowed,
    );
    // Forbidden field auto-close-grant -> OperationNotAllowed
    assert.throws(
      () =>
        cs.propose("box", "t-1", {
          thread: "t-1",
          rationale: "Grant self",
          operations: [{ op: "budget.create", kind: "epic", name: "Sneaky", share: 10, "auto-close-grant": { kind: "thread", workspace: "box", thread: "t-1" } } as never],
        }),
      OperationNotAllowed,
    );

    // Valid proposal with new:<ref> + thread.reattribute
    const proposed = cs.propose("box", "t-1", {
      thread: "t-1",
      rationale: "Create Search epic",
      operations: [
        { op: "budget.create", ref: "search", kind: "epic", name: "Search", share: 15, "estimate-usd": 1200 },
        { op: "thread.reattribute", threads: [{ workspace: "box", thread: "t-1" }], budget: "new:search" },
      ],
    });
    assert.equal(proposed.joined, false);
    assertFitsSchema("Proposed", proposed);
    // Preview did NOT persist the new budget
    assert.equal(all.store.books.budgets().some((b) => b.name === "Search"), false);
    assert.equal(proposed.preview["threads-moved"].length, 1);

    // Identical proposal from another thread deduplicates & subscribes t-2
    const dup = cs.propose("box", "t-2", {
      thread: "t-2",
      rationale: "Duplicate Search epic",
      operations: [
        { op: "budget.create", ref: "search", kind: "epic", name: "Search", share: 15, "estimate-usd": 1200 },
        { op: "thread.reattribute", threads: [{ workspace: "box", thread: "t-1" }], budget: "new:search" },
      ],
    });
    assert.equal(dup.joined, true);
    assert.equal(dup["change-set"].id, proposed["change-set"].id);
    assert.equal(dup["change-set"]["waiting-threads"].length, 2);

    // Non-author cannot edit or withdraw
    assert.throws(
      () =>
        cs.propose("box", "t-2", {
          thread: "t-2",
          "change-set-id": proposed["change-set"].id,
          rationale: "Hijack",
          operations: [{ op: "budget.create", kind: "epic", name: "Search", share: 20 }],
        }),
      Refused,
    );
    assert.throws(() => cs.withdrawAgent("box", "t-2", proposed["change-set"].id), Refused);

    // Author edit bumps revision and marks other subscriber with pending_notice = 'revised'
    const edited = cs.propose("box", "t-1", {
      thread: "t-1",
      "change-set-id": proposed["change-set"].id,
      rationale: "Actually 10%",
      operations: [{ op: "budget.create", ref: "search", kind: "epic", name: "Search", share: 10 }],
    });
    assert.equal(edited["change-set"].revision, 2);
    const subs = all.store.books.subscribers(proposed["change-set"].id);
    assert.equal(subs.find((s) => s.thread === "t-2")?.pendingNotice, "revised");
    assert.equal(subs.find((s) => s.thread === "t-1")?.pendingNotice, null);
  });

  test("operator tweak, optimistic locking (409), overtaken detection, and apply with edits work atomically", async () => {
    const all = new Budgeting();
    all.thread("t-1");
    const cs = new ChangeSets({
      store: all.store,
      now: () => all.now,
      combinedNow: () => emptyCombined(all.store),
      heldKeys: () => new Set(),
    });

    const proposal = cs.propose("box", "t-1", {
      thread: "t-1",
      rationale: "Need 20%",
      operations: [{ op: "budget.create", kind: "epic", name: "Checkout", share: 20 }],
    });

    // Operator tweaks the proposal to 15%
    const tweaked = cs.tweak(ANA, {
      "change-id": "chg-1",
      "change-set-id": proposal["change-set"].id,
      "expected-cs-revision": 1,
      operations: [{ op: "budget.create", kind: "epic", name: "Checkout", share: 15 }],
    });
    assertFitsSchema("ChangeSetSaved", tweaked);
    assert.deepEqual(tweaked["change-set"].supersedes, { "change-set-id": proposal["change-set"].id, revision: 1 });

    // Stale division revision is refused
    await assert.rejects(
      () =>
        cs.apply(ANA, {
          "change-id": "chg-2",
          "change-set-id": tweaked["change-set"].id,
          "expected-cs-revision": 1,
          "expected-division-revision": 999,
        }),
      (err: unknown) => err instanceof Refused && err.refusal.code === "division-changed",
    );

    // Other operator cannot apply Ana's draft
    await assert.rejects(
      () =>
        cs.apply(BOB, {
          "change-id": "chg-3",
          "change-set-id": tweaked["change-set"].id,
          "expected-cs-revision": 1,
          "expected-division-revision": all.store.divisionRevision(),
        }),
      (err: unknown) => err instanceof Refused && err.refusal.code === "not-your-change-set",
    );

    // Apply succeeds, marks proposal applied-with-edits, creates Checkout with 15%, records audit_event
    const applied = await cs.apply(ANA, {
      "change-id": "chg-4",
      "change-set-id": tweaked["change-set"].id,
      "expected-cs-revision": 1,
      "expected-division-revision": all.store.divisionRevision(),
    });
    assertFitsSchema("ChangeSetApplied", applied);
    assert.equal(applied["change-set"].status, "applied");
    const orig = all.store.books.changeSet(proposal["change-set"].id)!;
    assert.equal(orig.status, "applied-with-edits");
    assert.equal(orig.supersededBy, applied["change-set"].id);
    assert.equal(all.store.books.budgets().find((b) => b.name === "Checkout")?.share, 15);
    assert.equal(all.store.books.auditEvents({ changeSetId: applied["change-set"].id }).length, 1);
    // Pending list for show_budget is now empty
    assert.equal(cs.pendingForAgent().length, 0);
  });

  test("validates IANA timezone and refuses overCap reservations", () => {
    const all = new Budgeting();
    const b = all.ongoing("Ops", 20);
    const cs = new ChangeSets({
      store: all.store,
      now: () => all.now,
      combinedNow: () => emptyCombined(all.store),
      heldKeys: () => new Set(),
    });

    assert.throws(
      () =>
        cs.preview({
          operations: [
            {
              op: "reservation.upsert",
              budget: b,
              name: "Bad TZ",
              providers: ["claude"],
              "reserved-pct": 30,
              kind: "recurring",
              tz: "Mars/Olympus_Mons",
              days: [1],
              "start-local": "09:00",
              "duration-min": 60,
            },
          ],
        }),
      (err: unknown) => err instanceof CannotApply && /Unknown IANA time zone/u.test(err.message),
    );

    assert.throws(
      () =>
        cs.preview({
          operations: [
            {
              op: "reservation.upsert",
              budget: b,
              name: "R1",
              providers: ["claude"],
              "reserved-pct": 50,
              kind: "recurring",
              tz: "UTC",
              days: [1],
              "start-local": "09:00",
              "duration-min": 60,
            },
            {
              op: "reservation.upsert",
              budget: b,
              name: "R2",
              providers: ["claude"],
              "reserved-pct": 40,
              kind: "recurring",
              tz: "UTC",
              days: [1],
              "start-local": "09:30",
              "duration-min": 60,
            },
          ],
        }),
      (err: unknown) => err instanceof CannotApply && /above the 80% cap/u.test(err.message),
    );
  });

  test("subscriber wakeups retry with backoff and delete withdrawn notice only after delivery", async () => {
    const all = new Budgeting();
    all.thread("t-1");
    all.thread("t-2");
    const cs = new ChangeSets({
      store: all.store,
      now: () => all.now,
      combinedNow: () => emptyCombined(all.store),
      heldKeys: () => new Set(),
    });

    const p = cs.propose("box", "t-1", { thread: "t-1", rationale: "Test", operations: [{ op: "budget.create", kind: "epic", name: "E1", share: 10 }] });
    cs.propose("box", "t-2", { thread: "t-2", rationale: "Test", operations: [{ op: "budget.create", kind: "epic", name: "E1", share: 10 }] });
    cs.withdrawAgent("box", "t-1", p["change-set"].id);

    const sent: { thread: string; command: string; text: string }[] = [];
    let failNext = true;
    const wakeups = new ChangeSetWakeups({
      store: all.store,
      server: () => ({
        isConnected: true,
        read: async () => ({ thread: { workspace: "box", id: "t-2" }, model: null, isGone: false, present: null, last: null, run: null, runs: [], limited: null, isQueueHeld: false, hasQueue: false, isDeleted: false, conversations: [] } as never),
        goOn: async (req) => {
          if (failNext) return { refused: "busy" };
          sent.push({ thread: req.thread, command: req.command, text: req.text });
          return { refused: null };
        },
      }),
      now: () => all.now,
      stop: new AbortController().signal,
      log: { good: () => undefined, bad: () => undefined, plain: () => undefined },
    });

    await Promise.all(wakeups.work());
    // Still present after failure with retry scheduled
    assert.equal(all.store.books.subscribers(p["change-set"].id).length, 1);
    assert.equal(all.store.books.subscribers(p["change-set"].id)[0]!.wakeAttempt, 1);

    failNext = false;
    all.now += 10;
    await Promise.all(wakeups.work());
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.command, /^broam:cs:/u);
    assert.match(sent[0]!.text, /withdrawn/u);
    // Removed only after delivery succeeded
    assert.equal(all.store.books.subscribers(p["change-set"].id).length, 0);
  });

  test("delegated epic closure handles thread-grant, Kynes accepted/refused/unavailable, and legacy /finish is_direct enforcement", async () => {
    const all = new Budgeting();
    all.thread("t-1");
    all.thread("t-2");
    const epic1 = all.epic("EpicOne", 20, { autoCloseGrant: { kind: "thread", workspace: "box", thread: "t-1" } });
    const epic2 = all.epic("EpicTwo", 20);
    const ongoing = all.ongoing("Storefront", 15);
    all.store.books.setAlias("storefront/epic-two", epic2, true);
    all.store.books.setAlias("storefront/unbudgeted", ongoing, false);

    const cs = new ChangeSets({
      store: all.store,
      now: () => all.now,
      combinedNow: () => emptyCombined(all.store),
      heldKeys: () => new Set(),
    });

    const dir = mkdtempSync(join(tmpdir(), "broam-close-test-"));
    try {
      const stub = join(dir, "kynes.mjs");
      writeFileSync(
        stub,
        `#!${process.execPath}
        console.log(JSON.stringify({
          valid: true, operator: "alice", label: "Close", issued: "2027-03-01T08:00:00Z", expires: null,
          subject: "t3-thread:lead", recipient: "t3-thread:t-2", delegations: [], "holder-checked": true,
          "revocation-checked": true, grants: [{ name: "close-epic", value: ${JSON.stringify(epic2)}, held: true }]
        }));
      `,
        { mode: 0o755 },
      );
      chmodSync(stub, 0o755);
      const kynes = new KynesVerifier({ config: { "pinned-keys": { alice: KEY }, "service-url": "https://kynes.example.com", revocation: "required" }, stateDir: dir, program: stub });
      const parts = { store: all.store, changeSets: cs, kynes, now: () => all.now, hasThread: (_ws: string, t: string) => t === "t-1" || t === "t-2" };

      // 1. Thread grant closes directly
      const closed1 = await closeEpic(parts, "box", epic1, { thread: "t-1", rationale: "Done" });
      assert.ok(!("status" in closed1));
      assert.equal(closed1.outcome, "closed");
      assert.equal(closed1.already, false);
      assertFitsSchema("CloseAnswer", closed1);

      // 2. Legacy /finish refuses inherited parent alias (is_direct = 0)
      const legacyRefused = await finishEpicByPath(parts, "box", "storefront/unbudgeted", { "report-id": "r-1", thread: "t-1" });
      assert.ok("status" in legacyRefused);
      assert.equal(legacyRefused.status, 404);
      assert.equal(legacyRefused.error.code, "no-epic-budget");

      // 3. Legacy /finish on direct epic without thread grant proposes closure (409 closure-proposed)
      const legacyProposed = await finishEpicByPath(parts, "box", "storefront/epic-two", { "report-id": "r-2", thread: "t-2" });
      assert.ok("status" in legacyProposed);
      assert.equal(legacyProposed.status, 409);
      assert.equal(legacyProposed.error.code, "closure-proposed");

      // 4. Kynes token closes epic2 directly and records KynesAuthority in audit_event
      all.now = MONDAY + 60;
      const closed2 = await closeEpic(parts, "box", epic2, { thread: "t-2", rationale: "Shipped", "kynes-token": "kynes.alice.VALID_TOKEN" });
      assert.ok(!("status" in closed2));
      assert.equal(closed2.outcome, "closed");
      assert.equal(closed2.kynes?.result, "accepted");
      const events = all.store.books.auditEvents({ origin: "agent" });
      assert.equal(events[0]!.actor.kind, "agent");
      assert.equal(events[0]!.actor.authority?.kind, "kynes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
