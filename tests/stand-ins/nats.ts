import { setTimeout as sleep } from "node:timers/promises";

import type { GateState } from "../../src/interface/v0-2/http-api.generated.ts";
import { STREAM, type EventSink, type StreamEvent } from "../../src/sources/nats.ts";

/** One message stored on the stand-in JetStream `BROAM` stream. */
export interface PublishedMessage {
  readonly sequence: number;
  readonly stream: string;
  readonly subject: string;
  readonly msgId: string;
  readonly body: string;
  readonly event: StreamEvent;
}

/**
 * Stand-in for NATS JetStream (`BROAM`, `broam.>`): deduplicates stored stream messages by `Nats-Msg-Id` like
 * JetStream, records every delivery attempt, and lets tests inject silence, latency, and lost acknowledgements.
 */
export class NatsStandIn implements EventSink {
  /** Messages stored on stream `BROAM` (deduplicated by `Nats-Msg-Id`). */
  readonly stream: PublishedMessage[] = [];
  /** Every publish attempt that reached the server (including duplicates before dedup). */
  readonly attempts: { readonly subject: string; readonly msgId: string; readonly event: StreamEvent; readonly duplicate: boolean }[] = [];
  /** When `true`, both `ready()` and `publish()` fail as an unreachable NATS server. */
  isSilent = false;
  /** When `true` (or number of times > 0), `publish()` stores the message on the stream and then fails as a lost ack. */
  loseAck: boolean | number = false;
  /** Events of these types are not taken, as when the credentials do not allow their subject. */
  readonly refuses = new Set<StreamEvent["type"]>();
  /** Optional delay before answering `ready` / `publish`. */
  delayMs = 0;
  /** Optional hook called right before acknowledging a publish (e.g., to trigger a crash/restart or concurrent change). */
  onPublish: ((event: StreamEvent, duplicate: boolean) => Promise<void> | void) | null = null;
  /** Count of `ready()` calls that succeeded. */
  readyCount = 0;
  /** Count of `close()` calls. */
  closeCount = 0;
  readonly #seenMsgIds = new Set<string>();

  async ready(signal: AbortSignal): Promise<void> {
    if (this.delayMs > 0) await sleep(this.delayMs, undefined, { signal });
    if (signal.aborted) throw signal.reason ?? new Error("Aborted");
    if (this.isSilent) throw new Error("NATS server is unreachable");
    this.readyCount++;
  }

  async publish(event: StreamEvent, signal: AbortSignal): Promise<void> {
    if (this.delayMs > 0) await sleep(this.delayMs, undefined, { signal });
    if (signal.aborted) throw signal.reason ?? new Error("Aborted");
    if (this.isSilent) throw new Error("NATS server is unreachable");
    if (this.refuses.has(event.type)) throw new Error(`Permissions violation for publish to ${event.type}`);

    const body = JSON.stringify(event);
    const parsed = JSON.parse(body) as StreamEvent;
    const duplicate = this.#seenMsgIds.has(event.id);
    this.attempts.push({ subject: event.type, msgId: event.id, event: parsed, duplicate });
    if (!duplicate) {
      this.#seenMsgIds.add(event.id);
      this.stream.push({
        sequence: this.stream.length + 1,
        stream: STREAM,
        subject: event.type,
        msgId: event.id,
        body,
        event: parsed,
      });
    }

    if (this.onPublish !== null) await this.onPublish(parsed, duplicate);
    if (signal.aborted) throw signal.reason ?? new Error("Aborted");

    if (this.loseAck === true) throw new Error("NATS acknowledgement lost");
    if (typeof this.loseAck === "number" && this.loseAck > 0) {
      this.loseAck--;
      throw new Error("NATS acknowledgement lost");
    }
  }

  async close(): Promise<void> {
    this.closeCount++;
  }

  /** Replays stream `BROAM` from sequence 1 and returns the final state each consumer sees for every live `(budget, pool)`. */
  consumerState(): Map<string, GateState> {
    const state = new Map<string, GateState>();
    for (const msg of this.stream) {
      if (msg.event.type === "broam.gate.removed") {
        state.delete(`${msg.event.budget}\n${msg.event.pool}`);
      } else if ("gate" in msg.event) {
        const { budget, pool, state: gateState } = msg.event.gate;
        state.set(`${budget}\n${pool}`, gateState);
      }
    }
    return state;
  }
}
