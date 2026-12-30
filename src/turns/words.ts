import type { ActiveOverride } from "../allowances/overrides.ts";
import { tenth } from "../budgets/tenths.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Amount, Blocker, Reopening } from "../interface/http-api.generated.ts";
import { nameOf } from "../pools/limits.ts";
import { type Limit, type Seconds } from "../pools/types.ts";

/** Everything that blocks a turn, as one text. Each reason can hold a comma. */
export const reasonOf = (reasons: readonly Pick<Blocker, "text">[]): string => reasons.map(({ text }) => text).join(". ");

/** A reopening time as people and models read it. One that is an estimate says so. */
const timeOf = ({ at, about }: Reopening): string => `${about ? "about " : ""}${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What a coding agent and the gateway are told of a turn that has to wait. They take the time apart from the text and show it as an exact one, so the text says it as well when it is an estimate. */
export interface Told {
  readonly reason: string;
  readonly reopensAt: Seconds;
}
export const toldOf = ({ reasons, reopens, atLatest }: Pick<Decision, "reasons" | "reopens" | "atLatest">, now: Seconds): Told => {
  const at = reopens?.at ?? atLatest;
  return {
    reason: `${reasonOf(reasons)}${reopens?.about ? `. Opens ${timeOf(reopens)}` : atLatest === undefined ? "" : reasons.every(({ kind }) => kind === "narrowed") ? ". Opens as soon as that run has ended, and at the latest at the reset" : ". It has no known time, and opens at the latest at the reset"}`,
    reopensAt: at === undefined ? now : Math.ceil(Date.parse(at) / 1000),
  };
};

/** What ends an Antigravity turn. T3 Code reads a provider's limit, its reasons and its reset time in this form alone. */
export function refusalOf({ reason, reopensAt }: Told, now: Seconds): string {
  const left = Math.max(1, Math.ceil(reopensAt - now));
  return `Error 429, Message: ${reason}. Resets in ${Math.floor(left / 3600)}h${Math.floor((left % 3600) / 60)}m${left % 60}s, Status: RESOURCE_EXHAUSTED`;
}

/** What the model is told in a turn that background work began in a thread that has to wait. */
export const pauseNote = ({ reasons, reopens }: Pick<Decision, "reasons" | "reopens">): string =>
  `This thread has to wait${reopens === null ? "" : ` until ${timeOf(reopens)}`}: ${reasonOf(reasons)}. Start nothing and use no tools now. Say in one line what you will do next, and end your turn. You get a message when you can carry on.`;

/** What goes on with a thread whose coding agent needs a message for it. */
export const CARRY_ON = "This thread had to wait for its budget, and that is open now. Carry on with what you were asked to do.";
/** What goes on with a held thread when a person grants an override. Its run's hook brings the amount. */
export const OVERRIDE_CARRY_ON = "This thread had to wait for its budget, and a person lets it go on. Carry on with what you were asked to do.";
/** T3 Code sends this to nobody. It is what its own applications write there. */
export const RESUME = "Continue where you left off.";

const list = new Intl.ListFormat("en-GB", { type: "conjunction" });
const weekOf = (limit: Limit): string => {
  const [name, rest] = nameOf(limit).split(", ");
  return `${name}'s week${rest === undefined ? "" : ` for ${rest}`}`;
};
const formatAmount = (amount: number): string => `${tenth(amount)}%`;

/** Adds up what all overrides in force allow and leave on each weekly pool (`no-limit` wins on that pool). */
export function amountsByPool(overrides: readonly ActiveOverride[]): { readonly limit: Limit; readonly amount: Amount; readonly left: number }[] {
  const byPool = new Map<string, { readonly limit: Limit; amount: Amount; left: number }>();
  for (const one of overrides) {
    for (const [id, { limit, left }] of one.pools) {
      const prev = byPool.get(id);
      if (prev === undefined) byPool.set(id, { limit, amount: one.amount, left: one.amount === "no-limit" ? Infinity : left });
      else if (prev.amount === "no-limit" || one.amount === "no-limit") {
        prev.amount = "no-limit";
        prev.left = Infinity;
      } else {
        prev.amount = tenth(prev.amount + one.amount);
        prev.left += left;
      }
    }
  }
  return [...byPool.values()];
}

const phraseFor = (amount: Amount, weeks: string): string =>
  amount === "no-limit" ? `${weeks} without a limit until the reset` : `${formatAmount(amount)} of ${weeks} in all, beyond its budget`;

/** Summarizes what every override in force allows the thread to use in all, naming each pool separately when amounts differ across pools. */
function allowanceOf(entries: readonly { readonly limit: Limit; readonly amount: Amount }[]): string {
  const first = entries[0]!.amount;
  if (entries.every(({ amount }) => amount === first)) return phraseFor(first, list.format(entries.map(({ limit }) => weekOf(limit))));
  if (entries.every(({ amount }) => amount !== "no-limit")) return `${list.format(entries.map(({ limit, amount }) => `${formatAmount(amount as number)} of ${weekOf(limit)}`))} in all, beyond its budget`;
  return list.format(entries.map(({ limit, amount }) => phraseFor(amount, weekOf(limit))));
}

/** Summarizes about how much of the finite overrides in force is left. */
function remainingText(entries: readonly { readonly limit: Limit; readonly amount: Amount; readonly left: number }[]): string | null {
  const finite = entries.filter(({ amount }) => amount !== "no-limit");
  if (finite.length === 0) return null;
  const first = tenth(finite[0]!.left);
  if (entries.every(({ amount }) => amount === entries[0]!.amount) && finite.every(({ left }) => tenth(left) === first)) return `About ${formatAmount(first)} of that is left.`;
  return `About ${list.format(finite.map(({ limit, left }) => `${formatAmount(left)} of ${weekOf(limit)}`))} is left.`;
}

/** What the hook adds to the prompt of every turn while an override covers the thread. */
export function overrideNote(overrides: readonly ActiveOverride[]): string {
  const entries = amountsByPool(overrides);
  const left = remainingText(entries);
  const allowed = `A person lets this thread use ${allowanceOf(entries)}.`;
  return left === null ? allowed : `${allowed} ${left} Stop at a good point if it is not enough.`;
}
