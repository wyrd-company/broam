import { tenth } from "../budgets/tenths.ts";
import type { Percent, Time, UnreadProviders } from "../interface/v0-2/http-api.generated.ts";
import { providerName } from "../pools/limits.ts";
import type { UnreadProvider } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";

export const time = (at: Seconds): Time => new Date(at * 1000).toISOString().replace(".000Z", "Z");
export const timeOrNull = (at: Seconds | null): Time | null => (at === null ? null : time(at));
export const unreadView = (unread: readonly UnreadProvider[]): UnreadProviders => unread.map(({ provider, since }) => ({ provider: { id: provider, name: providerName(provider) }, since: time(since) }));
export const tenthOrNull = (percent: number | null): Percent | null => (percent === null ? null : tenth(percent));
