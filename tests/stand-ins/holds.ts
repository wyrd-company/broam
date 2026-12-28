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
}
interface Conversation {
  inFlight: number;
  endedAt: number;
}
/** A request of a coding agent, and what became of it. */
export interface Asked {
  readonly session: string;
  readonly at: number;
  readonly isSubagent: boolean;
  readonly isRefused: boolean;
}

const LEASE = 15_000;

/** Stands in for Xolotl's holds as its guide for a budget service describes them, and for the providers behind it. */
export class HoldsStandIn {
  /** What every request asked, in its order. */
  readonly asked: Asked[] = [];
  /** How long the answers take, which a coding agent can say for one of its requests. */
  readonly #conversations = new Map<string, Conversation>();
  #holds = new Map<string, Hold & { readonly receivedAt: number }>();
  /** The holds that wait for a request to end. One that a later set leaves out waits no longer. */
  #waiting = new Set<string>();
  readonly #refusals: { readonly id: number; readonly refused_at_ms: number; readonly [name: string]: unknown }[] = [];
  /** Whether it can record what it refuses. */
  recordsRefusals = true;
  /** How long it takes until a refusal is saved, so that an answer can list it. */
  recordsAfter = 0;
  /** How long it takes before it looks at a set, as on a slow network. */
  delay = 0;
  /** How long it takes to answer once it has done what a set asks. */
  answersAfter = 0;
  /** How far its clock is behind. */
  behind = 0;
  /** What each set held, by the session. */
  readonly sets: string[][] = [];
  readonly #clientOf: (key: string) => string | undefined;

  constructor(clientOf: (key: string) => string | undefined) {
    this.#clientOf = clientOf;
  }

  /** Has the holds been received so much longer ago, so that a test does not wait for them to end. */
  age(milliseconds: number): void {
    this.#holds = new Map([...this.#holds].map(([conversation, hold]) => [conversation, { ...hold, receivedAt: hold.receivedAt - milliseconds }]));
  }

  /** The hold that a conversation is under, unless nobody renewed it. */
  #standing(conversation: string): Hold | undefined {
    const hold = this.#holds.get(conversation);
    return hold !== undefined && Date.now() - hold.receivedAt < LEASE ? hold : undefined;
  }

  /** The sessions whose requests are refused now. */
  get held(): string[] {
    return [...this.#holds.keys()].filter((conversation) => this.#standing(conversation) !== undefined).map((conversation) => conversation.split(" ")[1]!);
  }

  async put(body: unknown, after: number, response: ServerResponse): Promise<void> {
    if (this.delay > 0) await sleep(this.delay);
    const { holds } = body as { readonly holds: readonly Hold[] };
    const send = (status: number, answer: unknown): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    const conversationOf = ({ client_id: client, session_key: session }: Hold): string => `${client} ${session}`;
    if (holds.some((hold) => hold.quiet_since_ms === null && hold.wait_until_ms === null)) return send(400, { error: { message: "a hold needs quiet_since_ms or wait_until_ms" } });
    if (new Set(holds.map(({ id }) => id)).size < holds.length || new Set(holds.map(conversationOf)).size < holds.length) return send(400, { error: { message: "two holds share an ID or a conversation" } });
    if (holds.some((hold) => [...this.#holds].some(([conversation, standing]) => standing.id === hold.id && conversation !== conversationOf(hold) && this.#standing(conversation)))) return send(409, { error: { message: "the ID holds another conversation" } });
    this.sets.push(holds.map(({ session_key: session }) => session));
    const listed = new Set(holds.map(({ id }) => id));
    for (const [conversation, { id }] of this.#holds) if (!listed.has(id)) this.#holds.delete(conversation);
    for (const id of this.#waiting) if (!listed.has(id)) this.#waiting.delete(id);
    const became = await Promise.all(holds.map(async (hold) => ({ id: hold.id, status: await this.#take(conversationOf(hold), hold) })));
    if (this.answersAfter > 0) await sleep(this.answersAfter);
    send(200, { holds: became, refusals: this.#refusals.filter(({ id, refused_at_ms: at }) => id > after && Date.now() - this.recordsAfter >= at).slice(0, 500) });
  }

  async #take(conversation: string, hold: Hold): Promise<"held" | "busy" | "late"> {
    const up = (): "held" => (this.#holds.set(conversation, { ...hold, receivedAt: Date.now() }), "held");
    if (this.#standing(conversation)?.id === hold.id) return up();
    const { quiet_since_ms: quiet, wait_until_ms: until } = hold;
    const isLate = (): boolean => until !== null && Date.now() - this.behind >= until;
    const now = (): Conversation => this.#conversations.get(conversation) ?? { inFlight: 0, endedAt: 0 };
    if (isLate()) return "late";
    if (quiet === null) {
      for (this.#waiting.add(hold.id); now().inFlight > 0; await sleep(5)) if (isLate() || !this.#waiting.has(hold.id)) return "late";
      this.#waiting.delete(hold.id);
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
    this.asked.push({ session, at: Date.now(), isSubagent, isRefused: hold !== undefined });
    if (hold !== undefined) {
      if (this.recordsRefusals) this.#refusals.push({ id: this.#refusals.length + 1, hold_id: hold.id, client_id: hold.client_id, session_key: session, provider: isClaude ? "claude" : "codex", model: null, refused_at_ms: Date.now() - this.behind });
      const left = Math.max(1, hold.reopens_at - Math.floor(Date.now() / 1000));
      const said = isClaude
        ? { type: "error", error: { type: "rate_limit_error", message: `${hold.reason} (reset after ${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m ${left % 60}s)` } }
        : { error: { type: "usage_limit_reached", message: hold.reason, resets_at: hold.reopens_at, resets_in_seconds: left } };
      return void response.writeHead(429, { "content-type": "application/json", ...(isClaude ? { "retry-after": String(Math.max(120, left)) } : {}) }).end(JSON.stringify(said));
    }
    const state = this.#conversations.getOrInsert(conversation, { inFlight: 0, endedAt: 0 });
    if (!isSubagent) state.inFlight++;
    response.once("close", () => {
      if (isSubagent) return;
      state.inFlight--;
      state.endedAt = Date.now();
    });
    await sleep(Number(headers["x-takes"] ?? 0));
    if (!response.destroyed) response.writeHead(200, { "content-type": "application/json" }).end("{}");
  }
}
