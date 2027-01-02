import { jetstream, jetstreamManager, JetStreamApiCodes, JetStreamApiError, type JetStreamClient, type JetStreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, type NatsConnection, type NodeConnectionOptions } from "@nats-io/transport-node";

import type { KnownEvent, ReadyEvent, ResetEvent } from "../interface/v0-2/gate-events.generated.ts";

/** An event that is said once, while what it says is so. */
export type Notice = ReadyEvent | ResetEvent;
/** An event published on stream `BROAM`. */
export type StreamEvent = KnownEvent;

/** JetStream stream name and subject wildcard owned by Broam. */
export const STREAM = "BROAM";
export const SUBJECTS = ["broam.>"] as const;

const DEFAULT_TIMEOUT_MS = 5000;
const ENCODER = new TextEncoder();

/** Where Broam delivers persisted events. */
export interface EventSink {
  /** Connects and ensures stream `BROAM` exists, returning once the server has answered that now. */
  ready(signal: AbortSignal): Promise<void>;
  /** Publishes one event to subject `event.type` with `Nats-Msg-Id = event.id`. */
  publish(event: StreamEvent, signal: AbortSignal): Promise<void>;
  /** Closes any open connection cleanly. */
  close(): Promise<void>;
}

export interface NatsSinkOptions {
  readonly url: string;
  /** Reads the `.creds` secret fresh on every connection attempt so rotated or repaired credentials take effect without restart. */
  readonly credentials?: () => Promise<string>;
  readonly timeoutMs?: number;
}

/** Races an async operation against an AbortSignal so shutdown never hangs on an unreachable NATS server. */
function withAbort<Result>(work: Promise<Result>, signal: AbortSignal): Promise<Result> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<Result>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Real NATS JetStream publisher using `@nats-io/transport-node` and `@nats-io/jetstream`. */
export class NatsSink implements EventSink {
  readonly #options: NatsSinkOptions;
  readonly #timeoutMs: number;
  #connection: NatsConnection | null = null;
  #js: JetStreamClient | null = null;
  #manager: JetStreamManager | null = null;
  #streamReady = false;

  constructor(options: NatsSinkOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async ready(signal: AbortSignal): Promise<void> {
    const known = this.#manager;
    await this.#ensure(signal);
    // A connection from before can be open to a server that does not answer any more.
    if (known === null || known !== this.#manager) return;
    try {
      await withAbort(known.streams.info(STREAM), signal);
    } catch (error) {
      await this.#drop();
      throw error;
    }
  }

  async publish(event: StreamEvent, signal: AbortSignal): Promise<void> {
    try {
      const js = await this.#ensure(signal);
      await withAbort(js.publish(event.type, ENCODER.encode(JSON.stringify(event)), { msgID: event.id, timeout: this.#timeoutMs }), signal);
    } catch (error) {
      await this.#drop();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#drop();
  }

  async #ensure(signal: AbortSignal): Promise<JetStreamClient> {
    if (this.#connection !== null && !this.#connection.isClosed() && this.#js !== null && this.#streamReady) {
      return this.#js;
    }
    await this.#drop();
    const { url, credentials } = this.#options;
    const opts: NodeConnectionOptions = {
      servers: url,
      name: "broam",
      reconnect: false,
      timeout: this.#timeoutMs,
      ...(url.toLowerCase().startsWith("tls://") ? { tls: {} } : {}),
    };
    if (credentials !== undefined) {
      const raw = await withAbort(credentials(), signal);
      opts.authenticator = credsAuthenticator(ENCODER.encode(raw));
    }
    let nc: NatsConnection | null = null;
    try {
      nc = await withAbort(connect(opts), signal);
      const jsm = await withAbort(jetstreamManager(nc, { timeout: this.#timeoutMs }), signal);
      try {
        await withAbort(jsm.streams.info(STREAM), signal);
      } catch (error) {
        const notFound = error instanceof JetStreamApiError && (error.apiError().err_code === JetStreamApiCodes.StreamNotFound || error.code === 404);
        if (!notFound) throw error;
        try {
          await withAbort(jsm.streams.add({ name: STREAM, subjects: [...SUBJECTS] }), signal);
        } catch (addError) {
          // Concurrent stream creation is benign if the stream now exists.
          await withAbort(jsm.streams.info(STREAM), signal).catch(() => {
            throw addError;
          });
        }
      }
      const js = jetstream(nc, { timeout: this.#timeoutMs });
      if (signal.aborted) {
        await nc.close().catch(() => undefined);
        throw signal.reason ?? new Error("Aborted");
      }
      this.#connection = nc;
      this.#js = js;
      this.#manager = jsm;
      this.#streamReady = true;
      return js;
    } catch (error) {
      if (nc !== null) await nc.close().catch(() => undefined);
      await this.#drop();
      throw error;
    }
  }

  async #drop(): Promise<void> {
    const nc = this.#connection;
    this.#connection = null;
    this.#js = null;
    this.#manager = null;
    this.#streamReady = false;
    if (nc !== null && !nc.isClosed()) await nc.close().catch(() => undefined);
  }
}
