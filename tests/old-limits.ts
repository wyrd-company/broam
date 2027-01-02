import { randomUUID } from "node:crypto";

import { ulid } from "../src/budgets/ids.ts";
import type { Seconds } from "../src/pools/types.ts";
import type { Store } from "../src/store/store.ts";

/** Puts a limit by type of work into a store as Broam 0.1 did, whose people could still set one: on every pool, or on one alone. `null` takes it away there. */
export function setOldLimit(store: Store, now: Seconds, type: string, share: number | null, pool: string | null = null): void {
  const name = `share:cap:${type}`;
  const settings = pool === null ? [[name, share]] as const : [...(store.settings().has(name) ? [] : [[name, 100]] as const), [`${name}@${pool}`, share] as const];
  store.transaction(() => {
    const id = randomUUID();
    // The type is on the list since, as the move to 0.3 puts it there.
    if (!store.books.workTypes().some(({ name: known }) => known === type)) store.books.addWorkType(`wt_${ulid(now)}`, type, "", now);
    const replaced = store.changeSettings(new Map(settings), id, now);
    store.bumpDivisionRevision();
    store.addChange({ id, action: "shares.save", at: now, by: { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" }, setsLimit: share !== null, revises: true, answer: { "undo-until": null }, replaced, keptUntil: now });
  });
}
