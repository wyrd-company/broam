import type { KnownProvider, PoolId } from "../interface/v0-2/http-api.generated.ts";

/** A time in Unix seconds. */
export type Seconds = number;

export const MINUTE = 60;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
/** How long an interval of measured usage is. Each begins at a multiple of it. */
export const INTERVAL = 5 * MINUTE;

/** The interval in progress at a time, by its start. */
export const intervalAt = (at: Seconds): Seconds => Math.floor(at / INTERVAL) * INTERVAL;
/** When an interval ends. */
export const endOf = ({ start }: Pick<Interval, "start">): Seconds => start + INTERVAL;
/** The first interval that begins at a time or after it. */
export const intervalFrom = (at: Seconds): Seconds => Math.ceil(at / INTERVAL) * INTERVAL;

/** What a provider said about one of its limits. */
export interface Reading {
  /** When the provider was read. */
  readonly at: Seconds;
  /** Percent of the limit that is used. */
  readonly used: number;
  /** `null` when the provider named no reset, as for a limit that nobody has used yet. */
  readonly resetsAt: Seconds | null;
}

/** What one session did with one model in one interval. */
export interface Usage {
  /** The subscription account that it was used from, or an empty text when nothing says. */
  readonly account: string;
  /** The workspace that had the client key then, or `null` when none had it. */
  readonly workspace: string | null;
  /** What Xolotl calls the client key, or `null` for a request without one. */
  readonly client: string | null;
  /** Xolotl's digest of the conversation, or `null` for a request that names none. */
  readonly session: string | null;
  /** One of Broam's providers, or another name for a provider that has no pool. */
  readonly provider: string;
  readonly model: string | null;
  readonly requests: number;
  /** All tokens, those of requests without a price included. */
  readonly tokens: number;
  /** The list price, in US dollars, of the requests that have one. */
  readonly price: number;
  /** The tokens of the requests that have no price. */
  readonly unpricedTokens: number;
}

export interface Interval<Use = Usage> {
  readonly start: Seconds;
  readonly usage: readonly Use[];
}
/** A use with the interval that it belongs to, by its start. `named` is when it became known that it was another account's, where nothing had said so. */
export type UsageIn = Usage & { readonly interval: Seconds; readonly named?: Seconds };

/** A person's statement that a provider multiplies a limit by `factor` until a time. */
export interface Promotion {
  readonly factor: number;
  readonly until: Seconds;
}

/** A provider's limit as the provider names it, before anything was read from it. */
export interface Limit {
  readonly provider: KnownProvider;
  /** The subscription account that has it. Another account's limit of the same name is another pool. */
  readonly account: string;
  /** The provider's name for its usage window, such as `7d-fable`. */
  readonly window: string;
  /** `null` when the provider does not say. */
  readonly length: Seconds | null;
}

export const poolId = (limit: Pick<Limit, "provider" | "window">): PoolId => `${limit.provider}/${limit.window}`;
