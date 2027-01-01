import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

import { HoldsStandIn } from "./holds.ts";

const INTERVAL = 300;

/** A request as Xolotl logs it. */
export interface Logged {
  readonly at: number;
  /** The subscription account that it went through. Without one, the provider's only one. */
  readonly account?: string;
  readonly client?: string | null;
  readonly session?: string | null;
  readonly provider?: string;
  readonly model?: string | null;
  readonly tokens?: number;
  /** US dollars at list price, or `null` for a model without a price. */
  readonly price?: number | null;
}

/** What a provider said of an account's windows, by when Xolotl read it. */
export interface Read {
  readonly at: number;
  readonly provider: string;
  readonly account?: string;
  readonly windows: readonly { readonly name: string; readonly used: number; readonly resetsAt: number | null; readonly length: number | null }[];
  /** One without `refills` is as a Xolotl before 0.9.6 gives it. */
  readonly heldResets?: readonly { readonly expiresAt: number | null; readonly count: number; readonly refills?: readonly string[] | null; readonly givesBackWeekly?: boolean | null }[];
}

/** Stands in for Xolotl's budget endpoints, as its API reference describes them, on a clock that the test holds. */
export class XolotlStandIn {
  readonly log: Logged[] = [];
  readonly reads: Read[] = [];
  /** What Xolotl calls each client key. */
  readonly keys = new Map<string, string>();
  /** The path of every request that was answered. */
  readonly asked: string[] = [];
  /** The key with the `budget` scope. */
  key = "xol_budget";
  /** How far back the log goes. */
  availableFrom = 0;
  isSilent = false;
  /** The conversations on hold, and the requests that coding agents send. */
  readonly holds = new HoldsStandIn((key) => this.keys.get(key));
  /** Whether Xolotl has an account at a time. */
  isThere: (account: string, at: number) => boolean = () => true;
  /** Optional HTTP request interceptor for tests; returning `true` stops further handling (e.g. after resetting the socket). */
  onHttp: ((request: IncomingMessage) => boolean | void | Promise<boolean | void>) | undefined;
  url = "";
  readonly #now: () => number;
  readonly #server: Server;

  private constructor(now: () => number) {
    this.#now = now;
    this.#server = createServer((request, response) => void this.#handle(request, response));
    // In-process tests share one event loop with synchronous `isApart: false` passes; disable the default 5 s idle timeout
    // so a long pass never lets Node's server timeout reset a pooled keep-alive socket out from under a client fetch. `stop()` closes all connections.
    this.#server.keepAliveTimeout = 0;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.onHttp !== undefined && (await this.onHttp(request)) === true) return;
    // A coding agent can reach it also when Broam cannot.
    if (request.method === "POST") return void this.holds.serve(request, response);
    if (this.isSilent) return void request.socket.destroy();
    const url = new URL(request.url ?? "/", "http://xolotl");
    if (request.method === "PUT" && url.pathname === "/admin/holds" && request.headers.authorization === `Bearer ${this.key}`) return void json(request).then((body) => this.holds.put(body, response));
    const del = request.method === "DELETE" ? /^\/admin\/holds\/([^/]+)$/u.exec(url.pathname)?.[1] : undefined;
    if (del !== undefined && request.headers.authorization === `Bearer ${this.key}`) return void this.holds.remove(decodeURIComponent(del), response);
    this.#answer(url, request.headers.authorization, response);
  }

  static async start(now: () => number): Promise<XolotlStandIn> {
    const standIn = new XolotlStandIn(now);
    standIn.#server.listen(0, "127.0.0.1");
    await once(standIn.#server, "listening");
    standIn.url = `http://127.0.0.1:${(standIn.#server.address() as AddressInfo).port}`;
    return standIn;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    this.#server.close();
    await once(this.#server, "close");
  }

  #answer(url: URL, authorization: string | undefined, response: ServerResponse): void {
    const send = (status: number, body: unknown): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    this.asked.push(url.pathname);
    const token = authorization?.replace("Bearer ", "") ?? "";
    if (token !== this.key) {
      const client = this.keys.get(token);
      return client === undefined ? send(401, { error: { message: "invalid client key" } }) : send(403, { error: { message: `key ${client} lacks the budget scope` } });
    }
    if (url.pathname === "/admin/usage/accounts") return send(200, this.#accounts(this.#now() + 1, true));
    if (url.pathname === "/admin/usage/intervals") return send(200, this.#intervals(Number(url.searchParams.get("since"))));
    const digest = /^\/admin\/key-lookup\/([0-9a-f]{64})$/u.exec(url.pathname)?.[1];
    if (digest === undefined) return send(404, { error: { message: "not found" } });
    const client = [...this.keys].find(([key]) => createHash("sha256").update(key).digest("hex") === digest)?.[1] ?? null;
    send(200, { status: client === null ? "unknown" : "known", client_id: client });
  }

  #accounts(before: number, isLatest: boolean): unknown[] {
    const nameOf = ({ provider, account = `${provider}-1` }: Read): string => account;
    return [...new Set(this.reads.filter(({ provider }) => ["claude", "codex"].includes(provider)).map(nameOf))].sort().filter((account) => this.isThere(account, before)).flatMap((account) => {
      const last = this.reads.findLast((read) => nameOf(read) === account && read.at < before);
      if (last === undefined) return [];
      // Each window as it was last read, which a later read without it does not change.
      const names = new Set(this.reads.slice(-50).concat(last).flatMap((read) => (nameOf(read) === account ? read.windows.map(({ name }) => name) : [])));
      const windows = [...names].flatMap((name) => {
        const read = this.reads.findLast((one) => nameOf(one) === account && one.at < before && one.windows.some((window) => window.name === name));
        const window = read?.windows.find((one) => one.name === name);
        return window === undefined ? [] : [{ name, used_percent: window.used, resets_at: window.resetsAt, window_secs: window.length, fetched_at: read!.at }];
      });
      const heldResets = last.heldResets?.map(({ expiresAt, count, refills, givesBackWeekly = refills === null ? null : false }) => ({ expires_at: expiresAt, count, ...(refills === undefined ? {} : { refills, gives_back_weekly: givesBackWeekly }) })) ?? null;
      // An account that was never read has `null`.
      return [{ account_id: account, provider: last.provider, windows: windows.length === 0 ? null : windows, ...(isLatest ? { held_resets: heldResets } : {}) }];
    });
  }

  #intervals(since: number): unknown {
    const from = Math.max(since, this.availableFrom);
    const through = Math.min(Math.floor(this.#now() / INTERVAL) * INTERVAL, from + 288 * INTERVAL);
    const intervals = [];
    const log = Map.groupBy(this.log.filter(({ at }) => at >= from && at < through), ({ at }) => Math.floor(at / INTERVAL) * INTERVAL);
    for (let start = from; start < through; start += INTERVAL) {
      const groups = Map.groupBy(log.get(start) ?? [], ({ client = "agents/box", session = "s", provider = "claude", model = "claude-opus-5-6", account = /googleapis/u.test(provider) ? null : `${provider}-1` }) => JSON.stringify([client, session, provider, model, account]));
      const usage = [...groups].map(([group, rows]) => {
        const [client_id, session_key, provider, model, account_id] = JSON.parse(group) as (string | null)[];
        const priced = rows.filter(({ price }) => price !== null);
        const unpriced = rows.length - priced.length;
        return {
          client_id, session_key, provider, model, account_id,
          requests: rows.length,
          input_tokens: rows.reduce((sum, { tokens = 1000 }) => sum + tokens, 0),
          output_tokens: 0, cached_tokens: 0, cache_write_tokens: null,
          api_equivalent_cost: priced.length === 0 ? null : priced.reduce((sum, { price }) => sum + (price ?? 1), 0),
          priced_requests: priced.length,
          unpriced_requests: unpriced,
        };
      });
      intervals.push({ starts_at: start, ends_at: start + INTERVAL, usage, accounts: this.#accounts(start + INTERVAL, false) });
    }
    return { available_from: this.availableFrom, next_since: Math.max(through, from), intervals };
  }
}
