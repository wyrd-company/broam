import type { Decision } from "../decisions/decisions.ts";
import type { Blocker, Reopening } from "../interface/http-api.generated.ts";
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
export const toldOf = ({ reasons, reopens }: Pick<Decision, "reasons" | "reopens">, now: Seconds): Told => ({
  reason: `${reasonOf(reasons)}${reopens?.about ? `. Opens ${timeOf(reopens)}` : ""}`,
  reopensAt: reopens === null ? now : Math.ceil(Date.parse(reopens.at) / 1000),
});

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
/** T3 Code sends this to nobody. It is what its own applications write there. */
export const RESUME = "Continue where you left off.";
