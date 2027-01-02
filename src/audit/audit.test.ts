import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { assertFitsSchema } from "../../tests/definition.ts";
import { MONDAY } from "../../tests/told.ts";
import { auditLog, changedSince, personActor, recordAudit } from "./audit.ts";

suite("audit trail", () => {
  test("records immutable events for operator, agent, and broam actors and filters by origin, budget, time, and change-set", () => {
    const all = new Budgeting();
    const epic = all.epic("Checkout", 30);

    const id1 = recordAudit(all.store.books, {
      at: MONDAY,
      actor: personActor({ issuer: "https://id.example", subject: "sub-1", name: "Ana" }),
      changeSet: "cs_01KE7R2M4P6Q8S0T1V3W5X7Y9Z",
      summary: "Applied change set: created Checkout",
      changes: [{ target: { kind: "budget", id: epic, name: "Checkout" }, field: "share", before: null, after: 30 }],
    });
    const id2 = recordAudit(all.store.books, {
      at: MONDAY + 60,
      actor: {
        kind: "agent",
        workspace: "box",
        thread: "thread-1",
        authority: {
          kind: "kynes",
          operator: "ana",
          grant: `close-epic=${epic}`,
          label: "Close checkout",
          issued: "2027-03-01T08:00:00Z",
          expires: "2027-03-02T08:00:00Z",
          subject: "t3-thread:lead",
          recipient: "t3-thread:thread-1",
          delegations: [{ from: "t3-thread:lead", to: "t3-thread:thread-1" }],
          "revocation-checked": true,
        },
      },
      summary: "Closed Checkout",
      changes: [{ target: { kind: "budget", id: epic, name: "Checkout" }, field: "status", before: "active", after: "closed" }],
    });
    const id3 = recordAudit(all.store.books, {
      at: MONDAY + 120,
      actor: { kind: "broam" },
      summary: "Applied scheduled share",
      changes: [{ target: { kind: "budget", id: "bdg_unassigned", name: "Unassigned" }, field: "share", before: 60, after: 90 }],
    });

    const full = auditLog(all.store, {}, { caller: "caller-1", now: MONDAY + 180 });
    assertFitsSchema("AuditLog", full);
    assert.deepEqual(full.events.map(({ id }) => id), [id3, id2, id1]);
    assert.equal(full.events[1]!.actor.kind, "agent");
    assert.equal(full.events[2]!.actor.kind, "person");
    assert.equal(full.events[2]!.origin, "operator");

    const byOrigin = auditLog(all.store, { origin: "agent" }, { caller: "caller-1", now: MONDAY + 180 });
    assert.deepEqual(byOrigin.events.map(({ id }) => id), [id2]);

    const byBudget = auditLog(all.store, { budget: epic }, { caller: "caller-1", now: MONDAY + 180 });
    assert.deepEqual(byBudget.events.map(({ id }) => id), [id2, id1]);

    const byCs = auditLog(all.store, { "change-set-id": "cs_01KE7R2M4P6Q8S0T1V3W5X7Y9Z" }, { caller: "caller-1", now: MONDAY + 180 });
    assert.deepEqual(byCs.events.map(({ id }) => id), [id1]);

    const byTime = auditLog(all.store, { from: "2027-03-01T09:00:30Z", to: "2027-03-01T09:01:30Z" }, { caller: "caller-1", now: MONDAY + 180 });
    assert.deepEqual(byTime.events.map(({ id }) => id), [id2]);

    assert.deepEqual(changedSince(all.store.books, MONDAY), ["Applied scheduled share", "Closed Checkout"]);
  });
});
