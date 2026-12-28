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
  readonly settings?: ReadonlyMap<string, unknown>;
}

/** The changes that people make. Each is made once, however often it is sent, and kept with who made it and when. */
export class Changes {
  readonly #store: Store;
  readonly #isSound: () => boolean;
  readonly #follow: (change: string | null, action: string) => void;
  readonly #now: () => Seconds;

  /** `isSound` says whether what is set still fits together. `follow` does what follows from new settings, as a part of the change. */
  constructor(store: Store, isSound: () => boolean, follow: (change: string | null, action: string) => void, now: () => Seconds) {
    this.#store = store;
    this.#isSound = isSound;
    this.#follow = follow;
    this.#now = now;
  }

  /** Makes a change with everything that follows from it, or nothing of it. The same ID again gets the first answer. When `work` says that it is `Refused`, nothing of it is kept. */
  make(id: string, action: string, by: Person, work: () => Made): Answer {
    const before = this.#store.change(id);
    if (before !== null) return before.answer;
    return this.#store.transaction(() => {
      const at = this.#now();
      this.#store.forgetReplaced(at - UNDOABLE);
      const { answer = {}, settings, setsLimit = false } = work();
      const replaced = settings === undefined ? null : this.#store.changeSettings(settings, id);
      const whole = { "undo-until": replaced === null ? null : new Date((at + UNDOABLE) * 1000).toISOString().replace(".000Z", "Z"), ...answer };
      this.#store.addChange({ id, action, at, by, setsLimit, answer: whole, replaced });
      if (settings !== undefined) this.#follow(id, action);
      return whole;
    });
  }

  /** Puts back exactly what a change replaced. */
  undo(id: string, undone: string, by: Person): Answer {
    return this.make(id, "change.undo", by, () => {
      const change = this.#store.change(undone);
      if (change === null) throw new Refused("not-found", "Broam knows no such change.");
      if (change.undoneBy !== null) throw new Refused("cannot-undo", "This is put back already.");
      if (change.answer["undo-until"] === null) throw new Refused("cannot-undo", "This cannot be put back.");
      if (change.replaced === null) throw new Refused("cannot-undo", "The ten minutes in which this can be put back are over.");
      if (!this.#store.putBack(change, id)) throw new Refused("cannot-undo", "Something newer changed the same.");
      if (!this.#isSound()) throw new Refused("cannot-undo", "It does not fit any more. Something newer took what it would need.");
      this.#follow(null, "change.undo");
      return {};
    });
  }
}
