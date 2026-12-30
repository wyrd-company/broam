import { Refused } from "../budgets/budgets.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { Person, Store } from "../store/store.ts";

/** For how long a change can be undone. */
const UNDOABLE = 10 * MINUTE;

type Answer = Readonly<Record<string, unknown>>;
/** What a change does. With `settings`, it can be undone. */
export interface Made {
  readonly answer?: Answer;
  /** Whether it sets a share, a type cap or the reserve. */
  readonly setsLimit?: boolean;
  /** Whether it revises the division of the week. Defaults to `true` when `expectedRevision` is given. */
  readonly revises?: boolean;
  readonly settings?: ReadonlyMap<string, unknown>;
}

/** What a change depends on, and what follows from it. */
export interface Around {
  /** Whether what is set fits together. */
  readonly isSound: () => boolean;
  /** Does what follows from new settings, as a part of the change. */
  readonly follow: (change: string, action: string) => void;
  /** When the first of the weeks that go on will end. */
  readonly nextReset: () => Seconds | null;
  /** When a week ended last, of any provider and account, by the latest reading that there is. */
  readonly lastWeekEnd: () => Seconds;
  /** Whether a thread whose label came from a change was labelled or moved after it. */
  readonly isChangedSince: (change: string) => boolean;
}

/** The changes that people make. Each is made once, however often it is sent, and kept with who made it and when. */
export class Changes {
  readonly #store: Store;
  readonly #around: Around;
  readonly #now: () => Seconds;

  constructor(store: Store, around: Around, now: () => Seconds) {
    this.#store = store;
    this.#around = around;
    this.#now = now;
  }

  /** Makes a change with everything that follows from it, or nothing of it. Inside the transaction, a known ID first gets its stored answer even with an older revision; then `expectedRevision` is checked; then the change is made. When `work` says that it is `Refused`, nothing of it is kept. */
  make(id: string, action: string, by: Person, work: () => Made, expectedRevision?: number, after?: (revises: boolean) => Answer | undefined): Answer {
    return this.#store.transaction(() => {
      const before = this.#store.change(id);
      if (before !== null) return before.answer;
      if (expectedRevision !== undefined && expectedRevision !== this.#store.divisionRevision()) {
        throw new Refused("division-changed", "The division of the week changed since you saw it.");
      }
      const at = this.#now();
      this.#store.forgetReplaced(at - UNDOABLE);
      const { answer = {}, settings, setsLimit = false, revises = expectedRevision !== undefined } = work();
      const replaced = settings === undefined ? null : this.#store.changeSettings(settings, id, at);
      if (revises) this.#store.bumpDivisionRevision();
      const until = Math.min(at + UNDOABLE, this.#around.nextReset() ?? Infinity);
      const base = { "undo-until": replaced === null ? null : new Date(until * 1000).toISOString().replace(".000Z", "Z"), ...answer };
      this.#store.addChange({ id, action, at, by, setsLimit, revises, answer: base, replaced });
      if (settings !== undefined) this.#around.follow(id, action);
      const extra = after?.(revises);
      if (extra === undefined) return base;
      const whole = { ...base, ...extra };
      this.#store.setChangeAnswer(id, whole);
      return whole;
    });
  }

  /** Puts back exactly what a change replaced. It is refused when that is not possible any more, or would alter what came after. */
  undo(id: string, undone: string, by: Person, after?: (revises: boolean) => Answer | undefined): Answer {
    return this.make(id, "change.undo", by, () => {
      const refuse = (why: string): never => {
        throw new Refused("cannot-undo", why);
      };
      const change = this.#store.change(undone);
      if (change === null) throw new Refused("not-found", "Broam knows no such change.");
      if (change.undoneBy !== null) refuse("This is put back already.");
      const until = Date.parse((change.answer["undo-until"] as string | null) ?? "") / 1000;
      if (Number.isNaN(until)) refuse("This cannot be put back.");
      if (change.replaced === null) refuse("The ten minutes in which this can be put back are over.");
      // A reset can also have come ahead of its date.
      if ((until < change.at + UNDOABLE && until <= this.#now()) || this.#around.lastWeekEnd() > change.at) refuse("A week in which this was changed is over.");
      if (this.#around.isChangedSince(undone)) refuse("A thread that this covers was labelled or moved since.");
      const back = this.#store.putBack(change, id, this.#now());
      if (back === "changed") refuse("Something newer changed the same.");
      if (back === "taken" || !this.#around.isSound()) refuse("It does not fit any more. Something newer took what it would need.");
      return { revises: change.revises };
    }, undefined, after);
  }

  /** Forgets what expired changes replaced, and deletes the T3 Code sessions of removed workspaces whose undo time is over. */
  forget(): void {
    this.#store.forgetReplaced(this.#now() - UNDOABLE);
  }
}
