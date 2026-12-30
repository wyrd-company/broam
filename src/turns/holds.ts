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
type Asked = Omit<Hold, "id" | "askedAt" | "isUp" | "hookAskedAt"> & { readonly hookAskedAt?: Milliseconds | null };
type Gateway = Pick<Xolotl, "hold"> & Partial<Pick<Xolotl, "clock" | "offset" | "nowMonotonic">>;

/** The conversations on hold in the gateway. Broam sends it the whole set, one request at a time, so that what Xolotl has is always what was sent last. */
export class Holds {
  readonly #store: Kept;
  readonly #xolotl: Gateway;
  /** The holds that Broam wants, by the conversation. */
  readonly #holds = new Map<string, Hold>();
  /** Who waits to hear what became of a hold, by the conversation, with its local monotonic deadline. */
  readonly #asking = new Map<string, { readonly id: string; readonly workspace: string; readonly thread: string; readonly agent: CodingAgent; readonly localWaitsUntil: Milliseconds | null; readonly settle: (status: HoldStatus) => void }>();
  /** The holds that Broam ended and that can still stand in the gateway, each with until when (on Broam's monotonic clock). */
  readonly #ending = new Map<string, { readonly hold: Hold; readonly until: Milliseconds }>();
  /** The request that is under way, and the one that comes after it. */
  #now: Promise<void> = Promise.resolve();
  #next: Promise<void> | undefined;
  /** When the last set went out, on Broam's monotonic clock. Broam can have sent one right before it started again. */
  #sentAt: Milliseconds;
  #isStopped = false;

  constructor(store: Kept, xolotl: Gateway) {
    this.#store = store;
    this.#xolotl = xolotl;
    this.#sentAt = this.#mono();
    for (const { hold, state } of store.holds()) {
      if (state === "up") this.#holds.set(hold.session, hold);
      // The hook of one that was only asked for is gone, and its turn can have begun.
      else this.#end(hold, this.#sentAt);
    }
  }

  #mono(): Milliseconds {
    return this.#xolotl.nowMonotonic?.() ?? Date.now();
  }

  /** Sends nothing more, and leaves nobody waiting. */
  stop(): void {
    this.#isStopped = true;
    for (const { settle } of this.#asking.values()) settle("late");
    this.#asking.clear();
  }

  all(): Hold[] {
    return [...this.#holds.values()];
  }

  /** Whether the gateway can have a hold for a thread, so that it could refuse what the thread does. */
  has(workspace: string, thread: string): boolean {
    const isIts = (hold: Hold): boolean => hold.workspace === workspace && hold.thread === thread;
    const now = this.#mono();
    return this.all().some(isIts) || [...this.#ending.values()].some(({ hold, until }) => isIts(hold) && until > now);
  }

  /** Whether the gateway can have a hold for a conversation. */
  hasSession(session: string): boolean {
    const now = this.#mono();
    return this.#holds.has(session) || [...this.#ending.values()].some(({ hold, until }) => hold.session === session && until > now);
  }

  /** Ends every hold of one coding agent on a thread, leaving holds of other coding agents on that thread intact. */
  async endFor(workspace: string, thread: string, agent: CodingAgent): Promise<boolean> {
    const matches = (hold: Pick<Hold, "workspace" | "thread" | "agent">): boolean => hold.workspace === workspace && hold.thread === thread && hold.agent === agent;
    for (const [session, asking] of [...this.#asking]) if (matches(asking)) this.#settle(session, asking.id, "late");
    for (const hold of this.all().filter(matches)) this.#drop(hold, "late");
    const isEnding = (): boolean => [...this.#ending.values()].some(({ hold, until }) => matches(hold) && until > this.#mono());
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
    const wallNow = Date.now();
    const monoNow = this.#mono();
    const localWaitsUntil = hold.waitsUntil === null ? null : monoNow + (hold.waitsUntil - wallNow);
    const before = this.#holds.get(hold.session);
    // A conversation that is on hold keeps its hold. An ID that Xolotl has rejected is never sent again.
    const { id, askedAt } = before?.isUp ? before : { id: crypto.randomUUID() as string, askedAt: wallNow };
    if (before !== undefined && before.id !== id) this.#end(before, this.#sentAt);
    const { promise, resolve } = Promise.withResolvers<HoldStatus>();
    this.#asking.get(hold.session)?.settle("late");
    this.#asking.set(hold.session, { id, workspace: hold.workspace, thread: hold.thread, agent: hold.agent, localWaitsUntil, settle: resolve });
    void this.#place(hold, id, askedAt, wallNow, monoNow, localWaitsUntil);
    return promise;
  }

  async #place(hold: Asked, id: string, askedAt: Milliseconds, wallNow: Milliseconds, monoNow: Milliseconds, localWaitsUntil: Milliseconds | null): Promise<void> {
    let offset: number | null = null;
    if (this.#xolotl.offset !== undefined) {
      for (;;) {
        if (this.#isStopped || this.#asking.get(hold.session)?.id !== id) return;
        if (localWaitsUntil !== null && this.#mono() >= localWaitsUntil) {
          this.#settle(hold.session, id, "late");
          return;
        }
        try {
          offset = await this.#xolotl.offset();
          break;
        } catch {
          if (this.#isStopped || this.#asking.get(hold.session)?.id !== id) return;
          if (localWaitsUntil === null || this.#mono() + AGAIN >= localWaitsUntil) {
            this.#settle(hold.session, id, "late");
            return;
          }
          await sleep(AGAIN);
        }
      }
    }
    if (this.#isStopped || this.#asking.get(hold.session)?.id !== id) return;
    // Translate each time onto Xolotl's clock once when the event happens, and keep that number unchanged in `turns.db`.
    const toGateway = (wall: Milliseconds | null | undefined): Milliseconds | null => {
      if (wall == null) return null;
      return offset === null ? wall : Math.floor(monoNow + (wall - wallNow) + offset);
    };
    const asked: Hold = {
      ...hold,
      id,
      askedAt,
      quietSince: toGateway(hold.quietSince),
      waitsUntil: toGateway(hold.waitsUntil),
      hookAskedAt: offset === null ? null : toGateway(hold.hookAskedAt),
      isUp: false,
    };
    this.#keep(asked);
    await this.#insist(asked.id, asked.session, localWaitsUntil);
  }

  async #insist(id: string, session: string, localWaitsUntil: Milliseconds | null): Promise<void> {
    while (!this.#isStopped && this.#asking.get(session)?.id === id) {
      if (await this.send().then(() => true, () => false)) return;
      if (localWaitsUntil === null || this.#mono() + AGAIN >= localWaitsUntil) return;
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
    else {
      const asking = this.#asking.get(session);
      if (asking !== undefined) this.#settle(session, asking.id, "late");
    }
    const isEnding = (): boolean => [...this.#ending.values()].some(({ hold: { session: of }, until }) => of === session && until > this.#mono());
    if (!isEnding()) return !this.#holds.has(session);
    await this.send().catch(() => undefined);
    return !isEnding() && !this.#holds.has(session);
  }

  /** Ends every hold of a workspace, also one that is still being asked for, in one request to the gateway. */
  async endWorkspace(workspace: string): Promise<void> {
    for (const [session, asking] of [...this.#asking]) if (asking.workspace === workspace) this.#settle(session, asking.id, "late");
    let dropped = false;
    for (const hold of this.all()) {
      if (hold.workspace !== workspace) continue;
      this.#drop(hold, "late");
      dropped = true;
    }
    const isEnding = [...this.#ending.values()].some(({ hold, until }) => hold.workspace === workspace && until > this.#mono());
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
    if (sent.length === 0 && ended.length === 0 && this.#xolotl.clock !== undefined) {
      // Refresh the clock reading with DELETE of an unused ID rather than an empty PUT.
      await this.#xolotl.clock();
      return;
    }
    // No timed hold goes out without a reading from the running Xolotl.
    if (sent.length > 0 && this.#xolotl.offset !== undefined) await this.#xolotl.offset();
    if (this.#isStopped) return;
    this.#sentAt = this.#mono();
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
      const asking = this.#asking.get(session);
      const localWaitsUntil = asking?.id === id ? asking.localWaitsUntil : null;
      if (status === "held" && !hold.isUp && hold === one && localWaitsUntil !== null && this.#mono() >= localWaitsUntil) {
        // Its hook can have let the turn go before the gateway took it up, and it would stop the turn halfway.
        isTooLate = true;
        this.#drop(hold, "late");
      } else if (status !== "held") {
        // What was asked for since is still to be answered.
        if (hold === one) this.#drop(hold, status);
      } else if (!hold.isUp) {
        // The hook has done its part, and nobody waits any more. Should Xolotl lose the hold, it is not to take it up again in the middle of a turn: one with a quiet time goes by that quiet time alone, and one without carries an expired wait_until_ms so Xolotl renews it by ID while it stands and answers late if lost.
        this.#keep({ ...hold, isUp: true, waitsUntil: hold.quietSince === null ? 0 : null, hookAskedAt: null });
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
