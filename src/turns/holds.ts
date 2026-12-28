import { setTimeout as sleep } from "node:timers/promises";

import type { HoldStatus, Xolotl } from "../sources/xolotl.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Hold, Milliseconds, Refusal } from "./types.ts";

/** How long Xolotl keeps a hold that it does not receive again. */
const LEASE = 15_000;
/** How soon a hook's hold is sent again after a failure, while the hook still waits. */
const AGAIN = 200;

type Kept = Pick<TurnStore, "holds" | "keepHold" | "dropHold" | "lastRefusal" | "addRefusals">;

/** The conversations on hold in the gateway. Broam sends it the whole set, one request at a time, so that what Xolotl has is always what was sent last. */
export class Holds {
  readonly #store: Kept;
  readonly #xolotl: Pick<Xolotl, "hold">;
  readonly #refused: (refusals: readonly Refusal[]) => void;
  readonly #holds: Map<string, Hold>;
  /** Who waits to hear what became of a hold, by the conversation. */
  readonly #asking = new Map<string, { readonly id: string; readonly settle: (status: HoldStatus) => void }>();
  /** Until when a hold that Broam ended can still stand in the gateway, by the conversation. */
  readonly #ending = new Map<string, Milliseconds>();
  /** The request that is under way, and the one that comes after it. */
  #now: Promise<void> = Promise.resolve();
  #next: Promise<void> | undefined;
  #sentAt: Milliseconds = 0;
  #isStopped = false;

  constructor(store: Kept, xolotl: Pick<Xolotl, "hold">, refused: (refusals: readonly Refusal[]) => void) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#refused = refused;
    this.#holds = new Map(store.holds().map((hold) => [hold.session, hold]));
  }

  /** Sends nothing more, and leaves nobody waiting. */
  stop(): void {
    this.#isStopped = true;
    for (const { settle } of this.#asking.values()) settle("late");
  }

  all(): Hold[] {
    return [...this.#holds.values()];
  }

  of(session: string): Hold | undefined {
    return this.#holds.get(session);
  }

  /**
   * Asks the gateway to hold a conversation, and says what became of it. While the hook that asks for it waits, a
   * request that fails is sent again. After that the next set still names it, so that Broam learns whether it stands.
   */
  async ask(hold: Omit<Hold, "id" | "askedAt" | "isUp">): Promise<HoldStatus> {
    const before = this.#holds.get(hold.session);
    // A conversation that is on hold keeps its hold. An ID that Xolotl has rejected is never sent again.
    const asked: Hold = { ...hold, id: before?.isUp ? before.id : crypto.randomUUID(), askedAt: Date.now(), isUp: false };
    const { promise, resolve } = Promise.withResolvers<HoldStatus>();
    this.#asking.get(hold.session)?.settle("late");
    this.#ending.delete(hold.session);
    this.#asking.set(hold.session, { id: asked.id, settle: resolve });
    this.#keep(asked);
    void this.#insist(asked);
    return promise;
  }

  async #insist({ id, session, waitsUntil }: Hold): Promise<void> {
    while (!this.#isStopped && this.#asking.get(session)?.id === id) {
      if (await this.send().then(() => true, () => false)) return;
      if (Date.now() + AGAIN >= (waitsUntil ?? 0)) return;
      await sleep(AGAIN);
    }
  }

  /** Changes what a conversation on hold is told. It goes out with the next set. */
  tell(session: string, reason: string, reopensAt: number): void {
    const hold = this.#holds.get(session);
    if (hold?.isUp && (hold.reason !== reason || hold.reopensAt !== reopensAt)) this.#keep({ ...hold, reason, reopensAt });
  }

  /** Ends a conversation's hold, and says whether the gateway lets it go on by now. */
  async end(session: string): Promise<boolean> {
    if (this.#holds.has(session)) {
      this.#ending.set(session, this.#sentAt + LEASE);
      this.#drop(session, "late");
    }
    if (!this.#ending.has(session)) return true;
    await this.send().catch(() => undefined);
    return (this.#ending.get(session) ?? 0) <= Date.now();
  }

  /** Sends the whole set. Whoever asks while a request is under way waits for the one that comes after it. */
  send(): Promise<void> {
    this.#next ??= this.#now.then(() => {
      this.#next = undefined;
      const sent = this.#send();
      this.#now = sent.catch(() => undefined);
      return sent;
    });
    return this.#next;
  }

  async #send(): Promise<void> {
    if (this.#isStopped) return;
    const sent = this.all();
    this.#sentAt = Date.now();
    const { settled, refusals } = await this.#xolotl.hold(sent, this.#store.lastRefusal());
    if (this.#isStopped) return;
    for (const session of this.#ending.keys()) if (!sent.some((hold) => hold.session === session)) this.#ending.delete(session);
    let isTooLate = false;
    for (const one of sent) {
      const { id, session } = one;
      const hold = this.#holds.get(session);
      // Another hold can have taken its place meanwhile, or none.
      if (hold?.id !== id) continue;
      const status = settled.get(id) ?? "late";
      if (status === "held" && !hold.isUp && hold === one && hold.waitsUntil !== null && Date.now() >= hold.waitsUntil) {
        // Its hook can have let the turn go before the gateway took it up, and it would stop the turn halfway.
        isTooLate = true;
        this.#ending.set(session, this.#sentAt + LEASE);
        this.#drop(session, "late");
      } else if (status !== "held") {
        // What was asked for since is still to be answered.
        if (hold === one) this.#drop(session, status);
      } else if (!hold.isUp) {
        // The hook has done its part. A hold of Codex goes on by its quiet time, which also tells a new turn from an old one should it lapse.
        this.#keep({ ...hold, isUp: true, waitsUntil: hold.quietSince === null ? hold.waitsUntil : null });
        this.#settle(session, id, status);
      }
    }
    if (isTooLate) void this.send().catch(() => undefined);
    if (refusals.length === 0) return;
    this.#store.addRefusals(refusals);
    this.#refused(refusals);
  }

  #keep(hold: Hold): void {
    this.#holds.set(hold.session, hold);
    this.#store.keepHold(hold, Date.now());
  }

  #drop(session: string, status: HoldStatus): void {
    const id = this.#holds.get(session)?.id;
    this.#holds.delete(session);
    this.#store.dropHold(session, Date.now());
    if (id !== undefined) this.#settle(session, id, status);
  }

  #settle(session: string, id: string, status: HoldStatus): void {
    const asking = this.#asking.get(session);
    if (asking?.id !== id) return;
    this.#asking.delete(session);
    asking.settle(status);
  }
}
