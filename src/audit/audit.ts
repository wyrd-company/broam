import { inParts, list } from "../api/parts.ts";
import { time } from "../api/words.ts";
import { ulid } from "../budgets/ids.ts";
import type { Actor, AuditEvent, AuditLog, AuditOrigin, AuditPayload, BudgetId, Caller, ChangeSetId, FieldChanges } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Books, StoredActor, StoredEvent } from "../store/books.ts";
import type { Person, Store } from "../store/store.ts";

/** Builds a stored person actor from a signed-in operator. */
export const personActor = (person: Person): StoredActor => ({
  kind: "person",
  issuer: person.issuer,
  subject: person.subject,
  name: person.name ?? person.subject,
});

/** Converts a stored actor into the HTTP API `Actor` shape, resolving workspace names. */
export function actorView(actor: StoredActor, workspaceNames: ReadonlyMap<string, string>): Actor {
  if (actor.kind === "broam") return { kind: "broam" };
  if (actor.kind === "person") return { kind: "person", name: actor.name };
  return {
    kind: "agent",
    workspace: actor.workspace,
    "workspace-name": workspaceNames.get(actor.workspace) ?? actor.workspace,
    thread: actor.thread,
    authority: actor.authority,
    ...(actor["kynes-refused"] === undefined ? {} : { "kynes-refused": actor["kynes-refused"] }),
  };
}

/** Records an immutable audit event in `broam.db`. */
export function recordAudit(
  books: Books,
  event: {
    readonly at: Seconds;
    readonly actor: StoredActor;
    readonly origin?: AuditOrigin;
    readonly changeSet?: ChangeSetId | null;
    readonly summary: string;
    readonly changes: FieldChanges;
  },
): string {
  const id = `ae_${ulid(event.at)}`;
  books.addEvent({
    id,
    at: event.at,
    actor: event.actor,
    ...(event.origin === undefined ? {} : { origin: event.origin }),
    changeSet: event.changeSet ?? null,
    summary: event.summary,
    changes: event.changes,
  });
  return id;
}

/** Returns up to `limit` newest audit summaries recorded after `since`, for `ChangeSet["changed-since"]`. */
export function changedSince(books: Books, since: Seconds, limit = 10): string[] {
  return books.auditEvents({ since, limit }).map(({ summary }) => summary);
}

const matchesBudget = (event: StoredEvent, budget: BudgetId): boolean =>
  event.changes.some(({ target, before, after }) => target.id === budget || before === budget || after === budget);

/** Reads the immutable audit log with filtering and Kiroshi-safe pagination. */
export function auditLog(
  store: Pick<Store, "books" | "workspaces">,
  payload: AuditPayload,
  { caller, now }: { readonly caller: Caller; readonly now: Seconds },
): AuditLog {
  const from = payload.from === undefined ? undefined : Math.floor(Date.parse(payload.from) / 1000);
  const to = payload.to === undefined ? undefined : Math.floor(Date.parse(payload.to) / 1000);
  const workspaceNames = new Map(store.workspaces().map(({ id, name }) => [id, name]));
  const raw = store.books.auditEvents({
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(payload.origin === undefined ? {} : { origin: payload.origin }),
    ...(payload["change-set-id"] === undefined ? {} : { changeSetId: payload["change-set-id"] }),
  });
  const filtered = payload.budget === undefined ? raw : raw.filter((one) => matchesBudget(one, payload.budget!));
  const events: AuditEvent[] = filtered.map((one) => ({
    id: one.id,
    at: time(one.at),
    actor: actorView(one.actor, workspaceNames),
    origin: one.origin,
    "change-set-id": one.changeSet,
    summary: one.summary,
    changes: one.changes,
  }));
  const beside = { at: time(now), caller };
  return { ...beside, ...inParts({ events: list(events, ({ id }) => id) }, payload.after, beside) };
}
