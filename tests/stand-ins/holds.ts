import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { sessionDigest } from "../../src/sources/sessions.ts";

interface Hold {
  readonly id: string;
  readonly client_id: string;
  readonly session_key: string;
  readonly reason: string;
  readonly reopens_at: number;
  readonly quiet_since_ms: number | null;
  readonly wait_until_ms: number | null;
  readonly asked_at_ms?: number | null;
}
interface Conversation {
  inFlight: number;
  startedAt: number;
  endedAt: number;
}
/** A request of a coding agent, and what became of it. */
export interface Asked {
  readonly session: string;
  readonly at: number;
  readonly isSubagent: boolean;
  readonly isRefused: boolean;
  /** The run that sent it. */
  readonly run: string | null;
}

const LEASE = 15_000;

/** Stands in for Xolotl's holds as its guide for a budget service describes them, and for the providers behind it. */
export class HoldsStandIn {
  /** What every request asked, in its order. */
  readonly asked: Asked[] = [];
  /** How long the answers take, which a coding agent can say for one of its requests. */
  readonly #conversations = new Map<string, Conversation>();
  #sender = 0;
  #holds = new Map<string, Hold & { readonly receivedAt: number }>();
  /** The holds that wait for a request to end. One that a later set leaves out waits no longer. */
  #waiting = new Set<string>();
  /** How long it takes before it looks at a set, as on a slow network. */
  delay = 0;
  /** How long it takes to answer once it has done what a set asks. */
  answersAfter = 0;
  /** The same two for one set. */
  takes: () => readonly [number, number] = () => [this.delay, this.answersAfter];
  /** What has to happen before it looks at a set. */
  after: () => Promise<unknown> = async () => undefined;
  /** How far its holds clock is behind Broam's wall clock (negative means ahead). */
  behind = 0;
  /** When this stand-in process's holds started, on its own clock (updated by `restart()`). */
  #startedAt: number;
  /** Wall-clock anchor captured at start/restart, advanced by `performance.now()` so Broam wall-clock steps do not move Xolotl's clock. */
  #anchorWall: number;
  #anchorMono: number;
  /** When `true`, behaves like Xolotl older than 0.9.5: omits `now_ms` and rejects `asked_at_ms` with 422. */
  legacy = false;
  /** What each set held, by the session. */
  readonly sets: string[][] = [];
  /** Every `DELETE /admin/holds/{id}` received. */
  readonly deleted: string[] = [];
  readonly #clientOf: (key: string) => string | undefined;

  constructor(clientOf: (key: string) => string | undefined) {
    this.#clientOf = clientOf;
    this.#anchorWall = Date.now();
    this.#anchorMono = performance.now();
    // Start well in the past by default so tests that set `behind` after construction don't accidentally fail startup checks unless `restart()` is called.
    this.#startedAt = this.nowMs() - 86_400_000;
  }

  /** Xolotl's current holds clock in Unix milliseconds, anchored monotonically like real Xolotl 0.9.5. */
  nowMs(): number {
    return Math.floor(this.#anchorWall + (performance.now() - this.#anchorMono)) - this.behind;
  }

  /** Simulates a Xolotl process restart (optionally with a new clock offset): drops in-memory holds and advances startup time while keeping seeded `endedAt`. */
  restart(newBehind = this.behind): void {
    this.behind = newBehind;
    this.#anchorWall = Date.now();
    this.#anchorMono = performance.now();
    this.#holds.clear();
    this.#waiting.clear();
    this.#startedAt = this.nowMs();
    // Restart seeds `endedAt` from request_log, not `startedAt` or `inFlight`.
    for (const [conversation, state] of this.#conversations) {
      this.#conversations.set(conversation, { inFlight: 0, startedAt: 0, endedAt: state.endedAt });
    }
  }

  /** Whoever sent the holds has stopped, and what was still on its way with that does not arrive. */
  left(): void {
    this.#sender++;
  }

  /** Has the holds been received so much longer ago, so that a test does not wait for them to end. */
  age(milliseconds: number): void {
    this.#holds = new Map([...this.#holds].map(([conversation, hold]) => [conversation, { ...hold, receivedAt: hold.receivedAt - milliseconds }]));
  }

  /** The hold that a conversation is under, unless nobody renewed it. */
  #standing(conversation: string): Hold | undefined {
    const hold = this.#holds.get(conversation);
    return hold !== undefined && performance.now() - hold.receivedAt < LEASE ? hold : undefined;
  }

  /** The sessions whose requests are refused now. */
  get held(): string[] {
    return [...this.#holds.keys()].filter((conversation) => this.#standing(conversation) !== undefined).map((conversation) => conversation.split(" ")[1]!);
  }

  async remove(id: string, response: ServerResponse): Promise<void> {
    const [before, later] = this.takes();
    const sender = this.#sender;
    if (before > 0) await sleep(before);
    if (sender !== this.#sender) return void response.destroy();
    this.deleted.push(id);
    for (const [conversation, hold] of this.#holds) if (hold.id === id) this.#holds.delete(conversation);
    this.#waiting.delete(id);
    const nowMs = this.nowMs();
    if (later > 0) await sleep(later);
    if (sender !== this.#sender) return void response.destroy();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ holds: [], refusals: [], ...(this.legacy ? {} : { now_ms: nowMs }) }));
  }

  async put(body: unknown, response: ServerResponse): Promise<void> {
    const [before, later] = this.takes();
    const sender = this.#sender;
    if (before > 0) await sleep(before);
    await this.after();
    if (sender !== this.#sender) return void response.destroy();
    const { holds } = body as { readonly holds: readonly Hold[] };
    const send = (status: number, answer: unknown): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    const conversationOf = ({ client_id: client, session_key: session }: Hold): string => `${client} ${session}`;
    if (this.legacy && holds.some((hold) => hold.asked_at_ms !== undefined)) return send(422, { error: { message: "unknown field `asked_at_ms`" } });
    if (holds.some((hold) => hold.quiet_since_ms === null && hold.wait_until_ms === null && (hold.asked_at_ms ?? null) === null)) return send(400, { error: { message: "a hold needs quiet_since_ms, wait_until_ms or asked_at_ms" } });
    if (new Set(holds.map(({ id }) => id)).size < holds.length || new Set(holds.map(conversationOf)).size < holds.length) return send(400, { error: { message: "two holds share an ID or a conversation" } });
    if (holds.some((hold) => [...this.#holds].some(([conversation, standing]) => standing.id === hold.id && conversation !== conversationOf(hold) && this.#standing(conversation)))) return send(409, { error: { message: "the ID holds another conversation" } });
    this.sets.push(holds.map(({ session_key: session }) => session));
    const listed = new Set(holds.map(({ id }) => id));
    for (const [conversation, { id }] of this.#holds) if (!listed.has(id)) this.#holds.delete(conversation);
    for (const id of this.#waiting) if (!listed.has(id)) this.#waiting.delete(id);
    const became = await Promise.all(holds.map(async (hold) => ({ id: hold.id, status: await this.#take(conversationOf(hold), hold) })));
    // Capture now_ms when Xolotl builds the answer (after any wait settles, before return network transit).
    const nowMs = this.nowMs();
    if (later > 0) await sleep(later);
    if (sender !== this.#sender) return void response.destroy();
    // It also lists what it refused after a number that the question names. Broam names one after which there is nothing.
    send(200, { holds: became, refusals: [], ...(this.legacy ? {} : { now_ms: nowMs }) });
  }

  async #take(conversation: string, hold: Hold): Promise<"held" | "busy" | "late"> {
    const receivedAt = performance.now();
    const up = (): "held" => (this.#holds.set(conversation, { ...hold, receivedAt }), "held");
    if (this.#standing(conversation)?.id === hold.id) return up();
    const { quiet_since_ms: quiet, wait_until_ms: until } = hold;
    const asked = hold.asked_at_ms ?? null;
    const isLate = (): boolean => (until !== null && this.nowMs() >= until) || performance.now() - receivedAt >= LEASE;
    const now = (): Conversation => this.#conversations.get(conversation) ?? { inFlight: 0, startedAt: 0, endedAt: 0 };
    if (isLate()) return "late";
    if (asked !== null && (asked <= this.#startedAt || now().startedAt >= asked)) return "busy";
    if (quiet === null) {
      for (this.#waiting.add(hold.id); now().inFlight > 0; await sleep(5)) {
        if (isLate() || !this.#waiting.has(hold.id)) {
          this.#waiting.delete(hold.id);
          return "late";
        }
        if (asked !== null && now().startedAt >= asked) {
          this.#waiting.delete(hold.id);
          return "busy";
        }
      }
      this.#waiting.delete(hold.id);
      if (isLate()) return "late";
      if (asked !== null && now().startedAt >= asked) return "busy";
      return up();
    }
    return now().inFlight > 0 || now().endedAt > quiet ? "busy" : up();
  }

  /** Answers a request of Claude Code or Codex, or refuses it as each of them takes it. */
  async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { headers } = request;
    const isClaude = request.url === "/claude/v1/messages";
    const own = String(headers[isClaude ? "x-claude-code-session-id" : "session-id"]);
    const isSubagent = isClaude ? headers["x-claude-code-agent-id"] !== undefined : headers["thread-id"] !== own;
    const session = sessionDigest(isClaude ? "claude-code" : "codex", own);
    const conversation = `${this.#clientOf(headers.authorization?.replace("Bearer ", "") ?? "")} ${session}`;
    const hold = isSubagent ? undefined : this.#standing(conversation);
    this.asked.push({ session, at: Date.now(), isSubagent, isRefused: hold !== undefined, run: headers["x-run"] === undefined ? null : String(headers["x-run"]) });
    if (hold !== undefined) {
      const left = Math.max(1, hold.reopens_at - Math.floor(Date.now() / 1000));
      const said = isClaude
        ? { type: "error", error: { type: "rate_limit_error", message: `${hold.reason} (reset after ${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m ${left % 60}s)` } }
        : { error: { type: "usage_limit_reached", message: hold.reason, resets_at: hold.reopens_at, resets_in_seconds: left } };
      return void response.writeHead(429, { "content-type": "application/json", ...(isClaude ? { "retry-after": String(Math.max(120, left)) } : {}) }).end(JSON.stringify(said));
    }
    const state = this.#conversations.getOrInsert(conversation, { inFlight: 0, startedAt: 0, endedAt: 0 });
    if (!isSubagent) {
      state.inFlight++;
      state.startedAt = Math.max(state.startedAt, this.nowMs());
    }
    response.once("close", () => {
      if (isSubagent) return;
      state.inFlight--;
      state.endedAt = Math.max(state.endedAt, this.nowMs());
    });
    await sleep(Number(headers["x-takes"] ?? 0));
    if (!response.destroyed) response.writeHead(200, { "content-type": "application/json" }).end("{}");
  }
}
