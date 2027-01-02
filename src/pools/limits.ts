import { tenth } from "../budgets/tenths.ts";
import type { ServiceConfiguration } from "../interface/configuration.generated.ts";
import type { KnownProvider, PoolId } from "../interface/v0-2/http-api.generated.ts";
import { DAY, HOUR, MINUTE, poolId, WEEK, type Limit } from "./types.ts";

export type Corrections = NonNullable<ServiceConfiguration["pools"]>;

/** Whether a provider's window is a limit at all. Codex's own client takes one with a length of zero for none, and a limit of less than a minute says nothing useful. */
export const isLimit = ({ length }: Pick<Limit, "length">): boolean => length === null || length >= MINUTE;

/** `weekly` holds shares, `short` only blocks when it is nearly full, and `other` is shown and blocks nothing. */
export type LimitKind = "weekly" | "short" | "other";

export function kindOf({ length }: Limit): LimitKind {
  if (length === null) return "other";
  // A provider can give a week in minutes, rounded down.
  if (Math.abs(length - WEEK) < HOUR) return "weekly";
  return length < DAY ? "short" : "other";
}

/** The parts of a window's name that say how long it is and nothing about models. */
const LENGTH_WORD = /^(\d+[mhdw]|weekly|monthly|primary|secondary|tertiary)$/u;
/** Antigravity's group for every model that has no group of its own. */
const OTHERS = "3p";

/** The word for the family of models that a limit is for, or `null` when it is for all of its provider's. */
const familyOf = ({ window }: Limit): string | null => window.toLowerCase().split("-").find((word) => word !== "" && !LENGTH_WORD.test(word)) ?? null;

const wordsOf = (model: string): string[] => model.toLowerCase().split(/[^a-z0-9]+/u);
const matches = (pattern: string, model: string): boolean => new RegExp(`^${pattern.split("*").map(RegExp.escape).join(".*")}$`, "iu").test(model);

/** Which limits a provider's model draws on. `limits` are all that were found, because one of them can be for the models of no other. */
export function drawsOn(limit: Limit, model: string | null, limits: readonly Limit[], corrections: Corrections): boolean {
  const correction = corrections.find(({ provider, window }) => provider === limit.provider && window === limit.window);
  if (correction?.models !== undefined) return model !== null && correction.models.some((pattern) => matches(pattern, model));
  const family = familyOf(limit);
  if (family === null) return true;
  if (model === null) return false;
  const words = wordsOf(model);
  if (family !== OTHERS) return words.includes(family);
  return !limits.some((other) => other.provider === limit.provider && words.includes(familyOf(other) ?? ""));
}

/** A family's weekly limit also draws on the whole account's week, when there is one. */
export const outerOf = (limit: Limit, limits: readonly Limit[]): Limit | null =>
  kindOf(limit) !== "weekly" || familyOf(limit) === null ? null : limits.find((other) => other.provider === limit.provider && other.account === limit.account && kindOf(other) === "weekly" && familyOf(other) === null) ?? null;

/** How much of its provider's whole week a limit for one family of models is, in percent, where no reading names it. docs/assumptions/fable-has-half-of-claudes-week.yml has the source. */
const PARTS: ReadonlyMap<PoolId, number> = new Map([["claude/7d-fable", 50]]);

/** The weekly limit of a whole account that everything of a weekly limit for one family of models counts in as well, and how much of that one it is, or `null` while nobody knows. `null` for a limit that is inside no other. */
export function insideOf(limit: Limit, limits: readonly Limit[], corrections: Corrections): { readonly pool: PoolId; readonly part: number | null } | null {
  const outer = outerOf(limit, limits);
  if (outer === null) return null;
  const correction = corrections.find(({ provider, window }) => provider === limit.provider && window === limit.window);
  return { pool: poolId(outer), part: correction?.part ?? PARTS.get(poolId(limit)) ?? null };
}

/** The limits that were found and that the configuration gives a part of another, although they are inside none. */
export const partsInVain = (limits: readonly Limit[], corrections: Corrections): PoolId[] =>
  limits.filter((limit) => corrections.some(({ provider, window, part }) => part !== undefined && provider === limit.provider && window === limit.window) && insideOf(limit, limits, corrections) === null).map(poolId);

/** Whether a short limit is for the same models as a weekly one, or for all of its provider's. */
export const isShortOf = (short: Limit, weekly: Limit): boolean => short.provider === weekly.provider && [null, familyOf(weekly)].includes(familyOf(short));

const PROVIDERS: Record<KnownProvider, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
export const providerName = (provider: KnownProvider): string => PROVIDERS[provider];
const capitalized = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** What people call Antigravity's allowance for some models. One for a family that Broam does not know is told apart by its word. */
const modelsOf = (family: string): string => `${family === OTHERS ? "Claude and GPT" : capitalized(family)} models`;
/** The models that one of Antigravity's allowances is for, or `null` for any other limit, which has its provider's own name in it. */
const allowanceOf = (limit: Limit): string | null => {
  const family = familyOf(limit);
  return limit.provider !== "antigravity" || family === null ? null : modelsOf(family);
};

/** What a limit is for beside its provider's name, such as "Fable" or "Gemini models", or `null` for all of its models. */
export const familyNameOf = (limit: Limit): string | null => {
  const family = familyOf(limit);
  return family === null ? null : (allowanceOf(limit) ?? capitalized(family));
};

/** What a page calls a limit beside its provider, such as "Claude", "Claude Fable" or "Gemini models". */
export function nameOf(limit: Limit): string {
  const family = familyOf(limit);
  return allowanceOf(limit) ?? (family === null ? PROVIDERS[limit.provider] : `${PROVIDERS[limit.provider]} ${capitalized(family)}`);
}

/** What a sentence calls it, which does not show the provider: "Claude", "Claude Fable" or "Antigravity's Gemini models". */
export function fullNameOf(limit: Limit): string {
  const models = allowanceOf(limit);
  return models === null ? nameOf(limit) : `${PROVIDERS[limit.provider]}'s ${models}`;
}

/** Something of a limit in a sentence, such as "Claude's week" or "the week for Antigravity's Gemini models". */
export const itsOf = (limit: Limit, what: string): string => (allowanceOf(limit) === null ? `${nameOf(limit)}'s ${what}` : `the ${what} for ${fullNameOf(limit)}`);
/** The same at the beginning of a sentence. */
export const startsWithItsOf = (limit: Limit, what: string): string => capitalized(itsOf(limit, what));

/** The order in which people read a provider's limits: Antigravity's Gemini models before those that have no group of their own. */
export const rankOf = (limit: Limit): number => (familyOf(limit) === OTHERS ? 1 : 0);

/** What a page calls a reset by what it refills, such as "Claude reset" for the whole week, "Fable reset" or "Claude 5-hour reset". One of which nobody knows that has the provider's name alone. */
export function resetNameOf({ provider, refills }: { readonly provider: KnownProvider; readonly refills: readonly string[] | null }, limits: readonly Limit[]): string {
  const whole = `${PROVIDERS[provider]} reset`;
  const own = (refills ?? []).map((window) => limits.find((one) => one.provider === provider && one.window === window) ?? { provider, account: "", window, length: null });
  const families = new Set(own.map(familyOf));
  if (!families.has(null)) return own.length === 0 ? whole : `${[...families].map((family) => capitalized(family!)).join(" and ")} reset`;
  return own.every((one) => kindOf(one) === "short") ? `${PROVIDERS[provider]} ${own.map((one) => windowNameOf(one).replace(/ limit$/u, "")).join(" and ")} reset` : whole;
}

/** What a page calls a limit beside others of its kind by its real length, such as "15-minute limit" or "5-hour limit". */
export function windowNameOf({ window, length }: Limit): string {
  if (length === null) return `${window} limit`;
  if (length < HOUR) return `${Math.round(length / MINUTE)}-minute limit`;
  return length < DAY ? `${tenth(length / HOUR)}-hour limit` : `${tenth(length / DAY)}-day limit`;
}
