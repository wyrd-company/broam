import { setTimeout as sleep } from "node:timers/promises";

import type { CodingAgent } from "../interface/http-api.generated.ts";
import type { HoldStatus, Xolotl } from "../sources/xolotl.ts";
import type { TurnStore } from "../store/turn-store.ts";
import type { Hold, Milliseconds } from "./types.ts";
import type { Told } from "./words.ts";

/** How long Xolotl keeps a hold that it does not receive again. */
const LEASE = 15_000;
/** How soon a hook's hold is sent again after a failure, while the hook still waits. */
const AGAIN = 200;

type Kept = Pick<TurnStore, "holds" | "keepHold" | "endHold">;
type Asked = Omit<Hold, "id" | "askedAt" | "isUp">;

/** The conversations on hold in the gateway. Broam sends it the whole set, one request at a time, so that what Xolotl has is always what was sent last. */
export class Holds {
  readonly #store: Kept;
  readonly #xolotl: Pick<Xolotl, "hold">;
  /** The holds that Broam wants, by the conversation. */
  readonly #holds = new Map<string, Hold>();
  /** Who waits to hear what became of a hold, by the conversation. */
  readonly #asking = new Map<string, { readonly id: string; readonly settle: (status: HoldStatus) => void }>();
  /** The holds that Broam ended and that can still stand in the gateway, each with until when. */
  readonly #ending = new Map<string, { readonly hold: Hold; readonly until: Milliseconds }>();
  /** The request that is under way, and the one that comes after it. */
  #now: Promise<void> = Promise.resolve();
  #next: Promise<void> | undefined;
  /** When the last set went out. Broam can have sent one right before it started again. */
  #sentAt: Milliseconds = Date.now();
  #isStopped = false;

  constructor(store: Kept, xolotl: Pick<Xolotl, "hold">) {
    this.#store = store;
    this.#xolotl = xolotl;
    for (const { hold, state } of store.holds()) {
      if (state === "up") this.#holds.set(hold.session, hold);
      // The hook of one that was only asked for is gone, and its turn can have begun.
      else this.#end(hold, Date.now());
    }
  }

  /** Sends nothing more, and leaves nobody waiting. */
  stop(): void {
    this.#isStopped = true;
    for (const { settle } of this.#asking.values()) settle("late");
  }

  all(): Hold[] {
    return [...this.#holds.values()];
  }

  /** Whether the gateway can have a hold for a thread, so that it could refuse what the thread does. */
  has(workspace: string, thread: string): boolean {
    const isIts = (hold: Hold): boolean => hold.workspace === workspace && hold.thread === thread;
    return this.all().some(isIts) || [...this.#ending.values()].some(({ hold, until }) => isIts(hold) && until > Date.now());
  }

  /** Whether the gateway can have a hold for a conversation. */
  hasSession(session: string): boolean {
    return this.#holds.has(session) || [...this.#ending.values()].some(({ hold, until }) => hold.session === session && until > Date.now());
  }

  /** Ends every hold of one coding agent on a thread, leaving holds of other coding agents on that thread intact. */
  async endFor(workspace: string, thread: string, agent: CodingAgent): Promise<boolean> {
    const matches = (hold: Hold): boolean => hold.workspace === workspace && hold.thread === thread && hold.agent === agent;
    for (const hold of this.all().filter(matches)) this.#drop(hold, "late");
    const isEnding = (): boolean => [...this.#ending.values()].some(({ hold, until }) => matches(hold) && until > Date.now());
    if (!isEnding()) return !this.all().some(matches);
    await this.send().catch(() => undefined);
    return !isEnding() && !this.all().some(matches);
  }
  /**
   * Asks the gateway to hold a conversation, and says what became of it. While the hook that asks for it waits, a
   * request that fails is sent again. After that the next set still names it, so that Broam learns whether it stands.
   */
  async ask(hold: Asked): Promise<HoldStatus> {
    if (this.#isStopped) return "late";
    const before = this.#holds.get(hold.session);
    // A conversation that is on hold keeps its hold. An ID that Xolotl has rejected is never sent again.
    const { id, askedAt } = before?.isUp ? before : { id: crypto.randomUUID() as string, askedAt: Date.now() };
    if (before !== undefined && before.id !== id) this.#end(before, this.#sentAt);
    const asked: Hold = { ...hold, id, askedAt, isUp: false };
    const { promise, resolve } = Promise.withResolvers<HoldStatus>();
    this.#asking.get(hold.session)?.settle("late");
    this.#asking.set(hold.session, { id, settle: resolve });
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
  tell(session: string, { reason, reopensAt }: Told, pool?: Hold["pool"]): void {
    const hold = this.#holds.get(session);
    const nextPool = pool ?? hold?.pool;
    if (hold?.isUp && (hold.reason !== reason || hold.reopensAt !== reopensAt || hold.pool !== nextPool)) this.#keep({ ...hold, reason, reopensAt, pool: nextPool! });
  }

  /** Ends a conversation's hold, and says whether the gateway lets it go on by now. */
  async end(session: string): Promise<boolean> {
    const hold = this.#holds.get(session);
    if (hold !== undefined) this.#drop(hold, "late");
    const isEnding = (): boolean => [...this.#ending.values()].some(({ hold: { session: of }, until }) => of === session && until > Date.now());
    if (!isEnding()) return !this.#holds.has(session);
    await this.send().catch(() => undefined);
    return !isEnding() && !this.#holds.has(session);
  }

  /** Ends every hold of a workspace, also one that is still being asked for, in one request to the gateway. */
  async endWorkspace(workspace: string): Promise<void> {
    let dropped = false;
    for (const hold of this.all()) {
      if (hold.workspace !== workspace) continue;
      this.#drop(hold, "late");
      dropped = true;
    }
    const isEnding = [...this.#ending.values()].some(({ hold, until }) => hold.workspace === workspace && until > Date.now());
    if (dropped || isEnding) await this.send().catch(() => undefined);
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
    const ended = [...this.#ending.keys()];
    this.#sentAt = Date.now();
    const settled = await this.#xolotl.hold(sent);
    if (this.#isStopped) return;
    for (const id of ended) {
      this.#ending.delete(id);
      this.#store.endHold(id, Date.now());
    }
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
        this.#drop(hold, "late");
      } else if (status !== "held") {
        // What was asked for since is still to be answered.
        if (hold === one) this.#drop(hold, status);
      } else if (!hold.isUp) {
        // The hook has done its part, and nobody waits any more. Should Xolotl lose the hold, it is not to take it up again in the middle of a turn. One of Codex goes on by its quiet time, which tells a new turn from an old one.
        this.#keep({ ...hold, isUp: true, waitsUntil: hold.quietSince === null ? Date.now() : null });
        this.#settle(session, id, status);
      }
    }
    if (isTooLate) void this.send().catch(() => undefined);
  }

  #keep(hold: Hold): void {
    this.#holds.set(hold.session, hold);
    this.#store.keepHold(hold);
  }

  #drop(hold: Hold, status: HoldStatus): void {
    this.#holds.delete(hold.session);
    this.#end(hold, this.#sentAt);
    this.#settle(hold.session, hold.id, status);
  }

  /** Leaves a hold out from the next set on. The gateway is known to be without it once it has answered that. */
  #end(hold: Hold, sentAt: Milliseconds): void {
    this.#ending.set(hold.id, { hold, until: sentAt + LEASE });
    this.#store.endHold(hold.id, null);
  }

  #settle(session: string, id: string, status: HoldStatus): void {
    const asking = this.#asking.get(session);
    if (asking?.id !== id) return;
    this.#asking.delete(session);
    asking.settle(status);
  }
}
