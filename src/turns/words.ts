import type { ActiveOverride } from "../allowances/overrides.ts";
import type { Decision } from "../decisions/decisions.ts";
import type { Blocker, Reopening } from "../interface/v0-2/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";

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
    reason: `${reasonOf(reasons)}${reopens?.about ? `. Opens ${timeOf(reopens)}` : atLatest === undefined ? "" : reasons.every(({ kind }) => kind === "narrowed") ? ". Opens as soon as that run has ended" : ". It has no known time, and goes on by itself as soon as it can"}`,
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

/** An amount that somebody reads, such as "$12.50". */
const dollars = (usd: number): string => `$${usd.toFixed(2).replace(/\.00$/u, "")}`;

/** What the hook adds to the prompt of every turn while an override covers the thread. */
export function overrideNote(overrides: readonly ActiveOverride[]): string {
  // The one that holds the longest says until when, and one without a limit allows everything as long as it does.
  const until = (all: readonly ActiveOverride[]): string => timeOf({ at: new Date(Math.max(...all.map((one) => one.until)) * 1000).toISOString(), about: false });
  const unlimited = overrides.filter(({ amount }) => amount === "no-limit");
  if (unlimited.length > 0) return `A person lets this thread go on without a limit until ${until(unlimited)}.`;
  const [granted, left] = [overrides.reduce((sum, one) => sum + one.granted, 0), overrides.reduce((sum, one) => sum + one.left, 0)];
  // Nobody knows yet what the amount comes to, so there is none to name.
  const what = granted === Infinity ? `go on beyond its budget until ${until(overrides)}.` : `use ${dollars(granted)} in all, beyond its budget, until ${until(overrides)}. About ${dollars(left)} of that is left.`;
  return `A person lets this thread ${what} Stop at a good point if it is not enough.`;
}
