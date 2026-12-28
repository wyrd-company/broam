import { createHash } from "node:crypto";
import { z } from "zod";

import type { KnownProvider } from "../interface/http-api.generated.ts";
import type { Interval, Seconds } from "../pools/types.ts";
import type { HeldReset, LimitReading, Used } from "../store/store.ts";
import { below, whyNoAnswer } from "./reach.ts";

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
const Accounts = z.array(Account.extend({ held_resets: z.array(z.object({ expires_at: z.int().nullable(), count: z.int() })).nullable() }));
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

/** What Broam asks of Xolotl. */
export class Xolotl {
  readonly url: string;
  readonly #readKey: () => Promise<string>;
  #key: Promise<string> | undefined;

  constructor(url: string, readKey: () => Promise<string>) {
    this.url = url;
    this.#readKey = readKey;
  }

  /** The closed intervals from a time on, and where to go on. */
  async intervals(since: Seconds): Promise<{ readonly next: Seconds; readonly intervals: readonly IntervalRead[] }> {
    const { next_since: next, intervals } = await this.#ask(`/admin/usage/intervals?since=${since}`, IntervalPage);
    return {
      next,
      intervals: intervals.map(({ starts_at: start, usage, accounts }) => ({ interval: { start, usage: usage.map(usageOf) }, accounts: accounts.flatMap(accountOf) })),
    };
  }

  /** The latest readings of each account, with the resets that it holds. */
  async accounts(): Promise<readonly AccountNow[]> {
    const accounts = await this.#ask("/admin/usage/accounts", Accounts);
    return accounts.flatMap((account) => accountOf(account).map((own) => ({ ...own, heldResets: account.held_resets?.map(({ expires_at: expiresAt, count }) => ({ expiresAt, count })) ?? null })));
  }

  /** What Xolotl calls the client key with a SHA-256, or `null` when it has none. */
  async clientOf(sha256: string): Promise<string | null> {
    return (await this.#ask(`/admin/key-lookup/${sha256}`, KeyLookup)).client_id;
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

  async #ask<Answer>(path: string, schema: z.ZodType<Answer>): Promise<Answer> {
    const key = await this.#currentKey();
    let answer = await this.#fetch(path, key);
    if (answer.status === 401 || answer.status === 403) {
      // Somebody may have replaced the key since it was read.
      this.#key = undefined;
      const again = await this.#currentKey();
      if (again !== key) answer = await this.#fetch(path, again);
    }
    if (answer.status === 401) throw new XolotlError("refused", `${this.url} does not know this key. Copy it again from OpenBao, where Xolotl keeps it. If it is not there, make it: xolotl keys issue`);
    const body: unknown = await answer.json().catch(() => null);
    if (answer.status === 403) throw new XolotlError("refused", `${Failure.safeParse(body).data?.error.message ?? "The key may not read usage"}. Broam needs a key whose policy has the scope "budget".`);
    const read = schema.safeParse(body);
    if (!answer.ok || !read.success) throw new XolotlError("silent", `${this.url} gave an answer that Broam does not understand (status ${answer.status} for ${path.split("?")[0]}).`, read.error);
    return read.data;
  }

  async #fetch(path: string, key: string): Promise<Response> {
    try {
      return await fetch(below(this.url, path), { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new XolotlError("silent", whyNoAnswer(this.url, error), error);
    }
  }
}

/** An account of a provider whose limits Broam reads from Xolotl. */
function accountOf({ account_id: account, provider: name, windows }: z.infer<typeof Account>): AccountReadings[] {
  const provider = PROVIDERS.find((one) => one === name);
  if (provider === undefined) return [];
  return [{ provider, account, readings: (windows ?? []).map((window) => ({ provider, account, window: window.name, length: window.window_secs, at: window.fetched_at, used: window.used_percent, resetsAt: window.resets_at })) }];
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
