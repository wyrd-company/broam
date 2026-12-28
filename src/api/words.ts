import { tenth } from "../budgets/tenths.ts";
import type { Percent, Time } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";

export const time = (at: Seconds): Time => new Date(at * 1000).toISOString().replace(".000Z", "Z");
export const timeOrNull = (at: Seconds | null): Time | null => (at === null ? null : time(at));
export const tenthOrNull = (percent: number | null): Percent | null => (percent === null ? null : tenth(percent));
