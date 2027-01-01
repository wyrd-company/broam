import { createHash } from "node:crypto";
import { z } from "zod";

import type { KnownProvider } from "../interface/http-api.generated.ts";
import { isLimit } from "../pools/limits.ts";
import type { Interval, Seconds } from "../pools/types.ts";
import type { HeldReset, LimitReading, Used } from "../store/store.ts";
import type { Hold } from "../turns/types.ts";
import { below, isConnectionReset, retryLostRead, whyNoAnswer } from "./reach.ts";

const Window = z.object({ name: z.string(), used_percent: z.number(), resets_at: z.int().nullable(), window_secs: z.int().nullable(), fetched_at: z.int() });
const Account = z.object({ account_id: z.string(), provider: z.string(), windows: z.array(Window).nullable() });
const IntervalPage = z.object({
  next_since: z.int(),
  intervals: z.array(
    z.object({
      starts_at: z.int(),
      usage: z.array(
        z.object({
          client_id: z.string().nullable(),
          session_key: z.string().nullable(),
          provider: z.string(),
          account_id: z.string().nullable(),
          model: z.string().nullable(),
          requests: z.int(),
          input_tokens: z.int(),
          output_tokens: z.int(),
          api_equivalent_cost: z.number().nullable(),
          priced_requests: z.int(),
          unpriced_requests: z.int(),
        }),
      ),
      accounts: z.array(Account),
    }),
  ),
});
/** The last two are not there before Xolotl 0.9.6, and `null` for a kind that Xolotl does not know. */
const HeldResetThere = z.object({ expires_at: z.int().nullable(), count: z.int(), refills: z.array(z.string()).nullish(), gives_back_weekly: z.boolean().nullish() });
const Accounts = z.array(Account.extend({ held_resets: z.array(HeldResetThere).nullable() }));
const HoldsAnswer = z.object({ holds: z.array(z.object({ id: z.string(), status: z.enum(["held", "busy", "late"]) })), now_ms: z.int().optional() });
/** Xolotl also lists the requests that it refused after one of them. Broam does not need them, and none comes after this one. */
const NO_REFUSALS = Number.MAX_SAFE_INTEGER;
/** Unused hold ID for reading Xolotl's holds clock with `DELETE /admin/holds/{id}`, which changes no standing hold. */
const CLOCK_PROBE_ID = "broam-clock";
const KeyLookup = z.object({ client_id: z.string().nullable() });
const Failure = z.object({ error: z.object({ message: z.string() }) });

const PROVIDERS = ["claude", "codex"] as const satisfies readonly KnownProvider[];
/** The host of the API that Antigravity's requests go to, through Xolotl's forward proxy. */
const ANTIGRAVITY_HOST = /(^|[.-])cloudcode-pa\.googleapis\.com$/u;

/** Xolotl did not do what it was asked. The message says what is wrong and what to do. */
export class XolotlError extends Error {
  /** `silent`: there was no usable answer, so asking again later can help. `refused`: the key has to be corrected. */
  readonly kind: "silent" | "refused";
  constructor(kind: "silent" | "refused", message: string, cause?: unknown) {
    super(message, { cause });
    this.kind = kind;
  }
}

/** One subscription account, with what its provider said of its limits. */
export interface AccountReadings {
  readonly provider: KnownProvider;
  readonly account: string;
  readonly readings: readonly LimitReading[];
}
export interface AccountNow extends AccountReadings {
  readonly heldResets: readonly Omit<HeldReset, "provider">[] | null;
}
export interface IntervalRead {
  readonly interval: Interval<Used>;
  /** Every account that Xolotl had when the interval ended, with its readings then. */
  readonly accounts: readonly AccountReadings[];
}

/**
 * What became of a hold. `held`: the conversation's requests are refused from now on. `busy`: a turn has begun there.
 * `late`: the hook that asked for it no longer waits, or the hold had ended. Xolotl has forgotten the last two.
 */
export type HoldStatus = "held" | "busy" | "late";
/** Which settles the hold when it stands for several client keys: a turn that has begun under any of them goes on. */
const STRONGEST: readonly HoldStatus[] = ["busy", "late", "held"];
/** A change of holds is answered once every hook that asks for one has stopped waiting, which takes two seconds. */
const HOLD_TIMEOUT = 5000;

interface Request {
  readonly method?: "GET" | "PUT" | "DELETE";
  readonly body?: string;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
}

/** What Broam asks of Xolotl. */
export class Xolotl {
  readonly url: string;
  readonly #readKey: () => Promise<string>;
  readonly #monotonic: () => number;
  #key: Promise<string> | undefined;
  /** `now_ms - arrival` on Broam's monotonic clock, from the newest holds answer of the running Xolotl. */
  #offset: number | null = null;
  /** Whether the running Xolotl returned `now_ms` (`true` for 0.9.5+, `false` for older, `undefined` until probed or after a failure). */
  #supportsClock: boolean | undefined;
  #probing: Promise<number | null> | undefined;

  constructor(url: string, readKey: () => Promise<string>, monotonic: () => number = () => performance.now()) {
    this.url = url;
    this.#readKey = readKey;
    this.#monotonic = monotonic;
  }

  /** Whether the running Xolotl reported `now_ms` (`false` when older than 0.9.5). */
  get supportsClock(): boolean | undefined {
    return this.#supportsClock;
  }

  /** Broam's monotonic clock in milliseconds, shared with `Holds` so offsets and event times use the same clock. */
  nowMonotonic(): number {
    return this.#monotonic();
  }

  /** Reads Xolotl's holds clock without changing any hold, via `DELETE` of an unused ID. Returns the monotonic offset, or `null` on Xolotl older than 0.9.5. */
  async clock(): Promise<number | null> {
    try {
      const { now_ms: nowMs } = await this.#read(`/admin/holds/${CLOCK_PROBE_ID}?refusals_after=${NO_REFUSALS}`, HoldsAnswer, { method: "DELETE", timeout: HOLD_TIMEOUT });
      return this.#recordClock(nowMs);
    } catch (error) {
      this.#clearClock();
      throw error;
    }
  }

  /** Current monotonic offset to Xolotl's clock, probing with `DELETE` first when there is no reading yet or after a failed call. Returns `null` on Xolotl older than 0.9.5. */
  offset(): Promise<number | null> {
    if (this.#offset !== null) return Promise.resolve(this.#offset);
    if (this.#supportsClock === false) return Promise.resolve(null);
    this.#probing ??= this.clock().finally(() => {
      this.#probing = undefined;
    });
    return this.#probing;
  }

  #recordClock(nowMs: number | undefined): number | null {
    if (nowMs === undefined) {
      this.#offset = null;
      this.#supportsClock = false;
      return null;
    }
    this.#offset = nowMs - this.#monotonic();
    this.#supportsClock = true;
    return this.#offset;
  }

  #clearClock(): void {
    this.#offset = null;
    this.#supportsClock = undefined;
  }

  /** The closed intervals from a time on, and where to go on. */
  async intervals(since: Seconds): Promise<{ readonly next: Seconds; readonly intervals: readonly IntervalRead[] }> {
    const { next_since: next, intervals } = await this.#read(`/admin/usage/intervals?since=${since}`, IntervalPage);
    return {
      next,
      intervals: intervals.map(({ starts_at: start, usage, accounts }) => ({ interval: { start, usage: usage.map(usageOf) }, accounts: accounts.flatMap(accountOf) })),
    };
  }

  /** The latest readings of each account, with the resets that it holds. */
  async accounts(): Promise<readonly AccountNow[]> {
    const accounts = await this.#read("/admin/usage/accounts", Accounts);
    return accounts.flatMap((account) => accountOf(account).map((own) => ({ ...own, heldResets: account.held_resets === null ? null : heldIn(account.held_resets) })));
  }

  /** Puts exactly these conversations on hold and ends every other hold. Gives what became of each, by its ID. */
  async hold(holds: readonly Hold[]): Promise<ReadonlyMap<string, HoldStatus>> {
    // A conversation is one of a client key, and which of its workspace's keys it has is not known before its first request.
    const sendAskedAt = this.#supportsClock !== false;
    const all = holds.flatMap((hold) =>
      hold.clients.map((client, index) => ({
        hold,
        sent: {
          id: `${hold.id}:${index}`,
          client_id: client,
          session_key: hold.session,
          reason: hold.reason,
          reopens_at: hold.reopensAt,
          quiet_since_ms: hold.quietSince,
          wait_until_ms: hold.waitsUntil,
          ...(sendAskedAt && hold.hookAskedAt != null ? { asked_at_ms: hold.hookAskedAt } : {}),
        },
      })),
    );
    let answer: z.infer<typeof HoldsAnswer>;
    try {
      answer = await this.#ask(`/admin/holds?refusals_after=${NO_REFUSALS}`, HoldsAnswer, { method: "PUT", body: JSON.stringify({ holds: all.map(({ sent }) => sent) }), timeout: HOLD_TIMEOUT });
    } catch (error) {
      this.#clearClock();
      throw error;
    }
    this.#recordClock(answer.now_ms);
    const statuses = new Map(answer.holds.map(({ id, status }) => [id, status]));
    const settled = Map.groupBy(all, ({ hold }) => hold.id);
    return new Map([...settled].map(([id, own]) => [id, STRONGEST.find((status) => own.some(({ sent }) => (statuses.get(sent.id) ?? "late") === status))!]));
  }

  /** What Xolotl calls the client key with a SHA-256, or `null` when it has none. */
  async clientOf(sha256: string): Promise<string | null> {
    return (await this.#read(`/admin/key-lookup/${sha256}`, KeyLookup)).client_id;
  }

  /** What Xolotl calls Broam's own key. */
  async self(): Promise<string | null> {
    return this.clientOf(createHash("sha256").update(await this.#currentKey()).digest("hex"));
  }

  #currentKey(): Promise<string> {
    this.#key ??= this.#readKey();
    this.#key.catch(() => (this.#key = undefined));
    return this.#key;
  }

  async #ask<Answer>(path: string, schema: z.ZodType<Answer>, request: Request = {}): Promise<Answer> {
    try {
      const key = await this.#currentKey();
      let answer = await this.#fetch(path, key, request);
      if (answer.status === 401 || answer.status === 403) {
        // Somebody may have replaced the key since it was read.
        this.#key = undefined;
        const again = await this.#currentKey();
        if (again !== key) answer = await this.#fetch(path, again, request);
      }
      if (answer.status === 401) throw new XolotlError("refused", `${this.url} does not know this key. Copy it again from OpenBao, where Xolotl keeps it. If it is not there, make it: xolotl keys issue`);
      const body: unknown = await answer.json().catch((error) => {
        if (isConnectionReset(error)) throw new XolotlError("silent", whyNoAnswer(this.url, error), error);
        return null;
      });
      if (answer.status === 403) throw new XolotlError("refused", `${Failure.safeParse(body).data?.error.message ?? "The key may not read usage"}. Broam needs a key whose policy has the scope "budget".`);
      const read = schema.safeParse(body);
      if (!answer.ok || !read.success) throw new XolotlError("silent", `${this.url} gave an answer that Broam does not understand (status ${answer.status} for ${path.split("?")[0]}).`, read.error);
      return read.data;
    } catch (error) {
      this.#clearClock();
      throw error;
    }
  }

  #read<Answer>(path: string, schema: z.ZodType<Answer>, request: Request = {}): Promise<Answer> {
    const signal = AbortSignal.timeout(request.timeout ?? 30_000);
    return retryLostRead(() => this.#ask(path, schema, { ...request, signal }), signal);
  }

  async #fetch(path: string, key: string, { timeout = 30_000, body, method = "GET", signal = AbortSignal.timeout(timeout) }: Request): Promise<Response> {
    try {
      return await fetch(below(this.url, path), { method, headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, redirect: "error", signal, ...(body === undefined ? {} : { body }) });
    } catch (error) {
      throw new XolotlError("silent", whyNoAnswer(this.url, error), error);
    }
  }
}

/** The held resets of an account, with those added up that refill the same and expire at the same time. */
function heldIn(resets: readonly z.infer<typeof HeldResetThere>[]): Omit<HeldReset, "provider">[] {
  const sums = new Map<string, Omit<HeldReset, "provider">>();
  for (const { expires_at: expiresAt, count, refills: windows, gives_back_weekly: back } of resets) {
    const refills = windows == null || windows.length === 0 ? null : [...new Set(windows)].sort();
    const givesBack = refills !== null && back === true;
    const key = JSON.stringify([expiresAt, refills, givesBack]);
    sums.set(key, { expiresAt, count: (sums.get(key)?.count ?? 0) + count, refills, givesBack });
  }
  return [...sums.values()];
}

/** An account of a provider whose limits Broam reads from Xolotl. */
function accountOf({ account_id: account, provider: name, windows }: z.infer<typeof Account>): AccountReadings[] {
  const provider = PROVIDERS.find((one) => one === name);
  if (provider === undefined) return [];
  return [{ provider, account, readings: (windows ?? []).map((window) => ({ provider, account, window: window.name, length: window.window_secs, at: window.fetched_at, used: window.used_percent, resetsAt: window.resets_at })).filter(isLimit) }];
}

function usageOf(row: z.infer<typeof IntervalPage>["intervals"][number]["usage"][number]): Used {
  const provider = ANTIGRAVITY_HOST.test(row.provider) ? "antigravity" : row.provider;
  const tokens = row.input_tokens + row.output_tokens;
  const counted = row.priced_requests + row.unpriced_requests;
  return {
    account: row.account_id,
    client: row.client_id,
    session: row.session_key,
    provider,
    // A client can name a model with its provider in front.
    model: row.model === null ? null : row.model.slice(row.model.startsWith(`${provider}/`) ? provider.length + 1 : 0),
    requests: row.requests,
    tokens,
    price: row.api_equivalent_cost ?? 0,
    unpricedTokens: counted === 0 ? 0 : (tokens * row.unpriced_requests) / counted,
  };
}
