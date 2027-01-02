import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { Books, Scheduled } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { CannotApply, Edit, living } from "./catalog.ts";
import { ulid } from "./ids.ts";
import { record } from "./recording.ts";
import { tenth } from "./tenths.ts";

// Shares that change at a later time.

/** Sets a share for later in place of what was scheduled for the same time, or with `null` only takes that away. */
export function schedule(books: Books, { budget, share, at, isSpared = false, changeSet }: Pick<Scheduled, "budget" | "at" | "changeSet"> & { readonly share: number | null; readonly isSpared?: boolean }): void {
  const found = living(budget, (id) => books.budget(id));
  if (found === null) throw new CannotApply([`There is no budget ${budget}`], "unknown-budget");
  if (found.kind === "system" || found.parent !== null) throw new CannotApply([`The share of ${found.name} cannot be scheduled`]);
  if (found.status !== "active") throw new CannotApply([`${found.name} is closed`]);
  if (share !== null && (share < 0 || share > 100)) throw new CannotApply([`The share of ${found.name} must be between 0 and 100`]);
  const replaced = books.scheduled().filter((one) => one.budget === found.id && one.at === at);
  for (const { id } of replaced) books.setScheduled(id, "cancelled", null);
  if (share !== null) books.addScheduled({ id: `ss_${ulid(at)}`, budget: found.id, share: tenth(share), at, isSpared, changeSet });
  else if (replaced.length === 0) throw new CannotApply([`Nothing is scheduled for ${found.name} then`]);
}

/** What came of shares that were due together. */
export interface Due {
  readonly changeSet: string;
  readonly at: Seconds;
  /** `blocked`: they do not fit, and nothing of them was changed. They are tried again each time. */
  readonly outcome: "applied" | "blocked" | "cancelled";
}

/** Changes the shares whose time has come. Those of one change set with the same time change together or not at all. One whose budget has ended is taken away, and the others go on without it. */
export function applyDue(store: Pick<Store, "books" | "bumpDivisionRevision">, now: Seconds): Due[] {
  const { books } = store;
  const due = Map.groupBy(books.scheduled().filter(({ at }) => at <= now), ({ changeSet, at }) => JSON.stringify([changeSet, at]));
  return [...due.values()].map((entries) =>
    books.transaction((): Due => {
      const { changeSet, at } = entries[0]!;
      const set = (status: Due["outcome"], of: readonly Scheduled[]): void => {
        for (const { id } of of) books.setScheduled(id, status, status === "applied" ? now : null);
      };
      const all = entries.map((entry) => ({ ...entry, of: books.budget(entry.budget)! }));
      const ended = all.filter(({ of }) => of.status !== "active");
      const rest = all.filter(({ of }) => of.status === "active");
      if (ended.length > 0) {
        set("cancelled", ended);
        store.bumpDivisionRevision();
        record(books, { at: now, actor: { kind: "broam" }, changeSet, summary: `A scheduled share was taken away, because its budget has ended: ${ended.map(({ of }) => of.name).join(", ")}`, changes: ended.map(({ of, id, share }) => ({ target: { kind: "share-schedule", id, name: of.name }, field: "share", before: share, after: null })) });
      }
      if (rest.length === 0) return { changeSet, at, outcome: "cancelled" };
      const left = books.budget(UNASSIGNED_BUDGET)!.share - rest.reduce((sum, { share, of }) => sum + share - of.share, 0);
      if (tenth(left) < 0) {
        set("blocked", rest);
        return { changeSet, at, outcome: "blocked" };
      }
      // A cut comes first, so that Unassigned never has less than nothing.
      const edit = new Edit(books, now);
      for (const { budget, share, isSpared } of rest.toSorted((one, other) => one.share - one.of.share - (other.share - other.of.share))) edit.setShare(budget, share, isSpared);
      set("applied", rest);
      store.bumpDivisionRevision();
      record(books, { at: now, actor: { kind: "broam" }, changeSet, summary: `Changed as scheduled: ${rest.map(({ of, share }) => `${of.name} to ${share}%`).join(", ")}`, changes: rest.map(({ of, share }) => ({ target: { kind: "budget", id: of.id, name: of.name }, field: "share", before: of.share, after: share })) });
      return { changeSet, at, outcome: "applied" };
    }),
  );
}
