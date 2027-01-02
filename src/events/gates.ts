import { setTimeout as sleep } from "node:timers/promises";

import { SecretError } from "../configuration/secrets.ts";
import { budgetGate, guardOf, partGate, type Stands } from "../decisions/decisions.ts";
import type { GateEvent, GateRemovedEvent } from "../interface/gate-events.generated.ts";
import type { Blocker, BudgetGate, GateState, ProviderGuard } from "../interface/http-api.generated.ts";
import type { Blocker as Found } from "../interface/v0-2/http-api.generated.ts";
import { onChange, type Log } from "../log.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import { STREAM, type EventSink, type Notice, type StreamEvent } from "../sources/nats.ts";
import type { StoredGateState, TurnStore } from "../store/turn-store.ts";

const DEFAULT_RETRY_MS = 2000;
/** How often the connection is looked at while there is nothing to say. */
const CHECK_MS = 60_000;
/** After how long without an event that could go out it is said that none can. */
const SAID_AFTER = MINUTE;

const EVENT_TYPE: Readonly<Record<GateState, GateEvent["type"]>> = {
  open: "broam.gate.opened",
  narrowed: "broam.gate.narrowed",
  closed: "broam.gate.closed",
};

/** A name as a part of an event's ID. */
const part = (name: string): string => name.replaceAll("%", "%25").replaceAll(":", "%3A");

/**
 * Deterministic event ID and `Nats-Msg-Id` derived strictly from the gate (its budget or its limit), its `state`, and its
 * monotonic transition `number`. Never depends on randomness or unsettled period boundaries.
 */
export const gateEventId = ({ budget, pool, state, number }: Pick<StoredGateState, "budget" | "pool" | "state" | "number">): string => `gate:${part(budget === "" ? pool : budget)}:${state}:${number}`;

/** Turns one stored gate row into its wire `GateEvent` or `GateRemovedEvent` payload. */
export const gateEventOf = (row: StoredGateState): GateEvent | GateRemovedEvent => {
  const id = gateEventId(row);
  const at = new Date(row.at * 1000).toISOString().replace(".000Z", "Z");
  return row.state === "removed" ? { id, type: "broam.gate.removed", at, budget: row.budget } : { id, type: EVENT_TYPE[row.state], at, gate: row.gate };
};

/** What blocks some work, as it is published. What is about combined capacity is about no limit. */
export const saidOf = ({ kind, text, pool }: Found): Blocker => ({ kind: kind === "type-cap" ? "old-limit" : kind, text, pool: ["budget", "sub-slice", "narrowed"].includes(kind) ? null : pool, reservation: null });

/** Every gate that there is: that of each budget and sub-slice on combined capacity, and the guard of each limit. */
export function gatesOf(stands: Stands): (BudgetGate | ProviderGuard)[] {
  const { combined, pools } = stands;
  const shown = ({ state, reasons, reopens }: ReturnType<typeof partGate>): Pick<BudgetGate, "state" | "reasons" | "reopens"> => ({ state, reasons: reasons.map(saidOf), reopens: reopens && { at: reopens.at, about: reopens.about, ...(reopens.expected === undefined ? {} : { expected: reopens.expected }) } });
  return [
    ...[...combined.budgets.keys()].map((budget): BudgetGate => ({ kind: "budget", budget, parent: null, ...shown(budgetGate(stands, budget)) })),
    ...[...combined.parts.values()].map(({ id, parent }): BudgetGate => ({ kind: "budget", budget: id, parent, ...shown(partGate(stands, id)) })),
    ...[...pools.values()].filter(({ kind }) => kind !== "other").map((pool): ProviderGuard => ({ kind: "provider", pool: pool.id, ...shown(guardOf(stands, pool)) })),
  ];
}

export interface GateEventsParts {
  readonly store: Pick<TurnStore, "syncGates" | "pendingGateStates" | "markGatePublished" | "syncNotices" | "pendingNotices" | "markNoticePublished">;
  /** What there is to say once now, beside the gates. */
  readonly notices: () => readonly Notice[];
  readonly sink: EventSink;
  readonly standing: () => Stands;
  readonly now: () => Seconds;
  readonly log: Log;
  readonly url: string;
  readonly retryMs?: number;
  readonly checkMs?: number;
  /** Events can go out from now on, for the first time since a start or again. */
  readonly onWorks?: () => void;
}

/**
 * Persists gate transitions atomically in `TurnStore` (one row per budget and one per limit), and what else there is to
 * say, each once. Publishes what is unacknowledged asynchronously to NATS JetStream without ever blocking hooks, starts, or passes.
 */
export class GateEvents {
  readonly #parts: GateEventsParts;
  readonly #retryMs: number;
  readonly #checkMs: number;
  readonly #stop = new AbortController();
  readonly #good: (text: string) => void;
  readonly #bad: (text: string) => void;
  #waker: (() => void) | null = null;
  #dirty = false;
  #loop: Promise<void> | null = null;
  /** Since when no event could go out, or `null` while they can. Nothing is known of that before the first answer. */
  #downSince: Seconds | null;

  constructor(parts: GateEventsParts) {
    this.#parts = parts;
    this.#retryMs = parts.retryMs ?? DEFAULT_RETRY_MS;
    this.#checkMs = parts.checkMs ?? CHECK_MS;
    this.#downSince = parts.now();
    this.#good = onChange((text) => parts.log.good("Events", text));
    this.#bad = onChange((text) => parts.log.bad("Events", text));
  }

  /** Whether an event that comes now can go out, as far as anybody knows. */
  get works(): boolean {
    return this.#downSince === null;
  }
  /** Since when no event could go out, once that has lasted a while. `null` otherwise. */
  get stoppedSince(): Seconds | null {
    return this.#downSince !== null && this.#parts.now() >= this.#downSince + SAID_AFTER ? this.#downSince : null;
  }
  #worksNow(): void {
    if (this.#downSince === null) return;
    this.#downSince = null;
    this.#parts.onWorks?.();
  }

  /** Starts the background publisher loop and checks current gates immediately. Never blocks on NATS. */
  start(): void {
    this.sync();
    if (this.#loop === null) this.#loop = this.#run();
  }

  /**
   * Synchronously compares every gate against what was last recorded, writing any state changes in one SQLite
   * transaction and waking the background publisher. Never awaits NATS.
   */
  sync(): void {
    if (this.#stop.signal.aborted) return;
    const hasGates = this.#parts.store.syncGates(gatesOf(this.#parts.standing()), this.#parts.now());
    const hasNotices = this.#parts.store.syncNotices(this.#parts.notices(), this.#parts.now());
    if (hasGates || hasNotices) this.#wake();
  }

  /** Stops the publisher loop cleanly and closes the NATS connection. */
  async stop(): Promise<void> {
    this.#stop.abort();
    this.#wake();
    if (this.#loop !== null) await this.#loop;
    await this.#parts.sink.close().catch(() => undefined);
  }

  #wake(): void {
    this.#dirty = true;
    const wake = this.#waker;
    this.#waker = null;
    wake?.();
  }

  async #waitForWake(): Promise<void> {
    if (this.#dirty || this.#stop.signal.aborted) {
      this.#dirty = false;
      return;
    }
    await new Promise<void>((resolve) => {
      const check = setTimeout(resolve, this.#checkMs).unref();
      this.#waker = () => {
        clearTimeout(check);
        resolve();
      };
    });
    this.#waker = null;
    this.#dirty = false;
  }

  /** What there is to say next, as it is now. */
  #next(): { readonly event: StreamEvent; readonly sent: () => void } | null {
    const { store } = this.#parts;
    const [gate] = store.pendingGateStates();
    if (gate !== undefined) return { event: gateEventOf(gate), sent: () => store.markGatePublished(gate.budget, gate.pool, gate.number) };
    const [notice] = store.pendingNotices();
    return notice === undefined ? null : { event: notice, sent: () => store.markNoticePublished(notice.id) };
  }

  async #run(): Promise<void> {
    const { store, sink, url } = this.#parts;
    const signal = this.#stop.signal;
    let isGood = false;
    while (!signal.aborted) {
      try {
        // A connection that was lost while there was nothing to say is found here.
        await sink.ready(signal);
        if (!isGood) {
          isGood = true;
          this.#bad("");
          this.#good(`${url}, stream ${STREAM}`);
        }
        // Each is read when it is its turn, because what the one before it waited for can have changed it or taken it away.
        for (let next = this.#next(); next !== null; next = this.#next()) {
          await sink.publish(next.event, signal);
          if (signal.aborted) return;
          next.sent();
          this.#bad("");
          this.#good(`${url}, stream ${STREAM}`);
        }
        // Neither an answer nor another event says that one that waits is taken, so all that waited have to have gone out.
        this.#worksNow();
        await this.#waitForWake();
      } catch (error) {
        if (signal.aborted) return;
        isGood = false;
        this.#downSince ??= this.#parts.now();
        const message = error instanceof SecretError ? error.message : error instanceof Error ? error.message : String(error);
        this.#good("");
        this.#bad(`${url}: ${message}\nTrying again every ${this.#retryMs / 1000} seconds.`);
        await sleep(this.#retryMs, undefined, { signal, ref: false }).catch(() => undefined);
      }
    }
  }
}
