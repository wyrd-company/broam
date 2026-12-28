import type { Blocker } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";

/** Everything that blocks a turn, as one text. Each reason can hold a comma. */
export const reasonOf = (reasons: readonly Pick<Blocker, "text">[]): string => reasons.map(({ text }) => text).join(". ");

/** A time as a model reads it. */
const inUtc = (at: Seconds): string => `${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What ends an Antigravity turn. T3 Code reads a provider's limit, its reasons and its reset time in this form alone. */
export function refusalOf(reason: string, reopensAt: Seconds, now: Seconds): string {
  const left = Math.max(1, Math.ceil(reopensAt - now));
  return `Error 429, Message: ${reason}. Resets in ${Math.floor(left / 3600)}h${Math.floor((left % 3600) / 60)}m${left % 60}s, Status: RESOURCE_EXHAUSTED`;
}

/** What the model is told in a turn that background work began in a thread that has to wait. */
export const pauseNote = (reason: string, reopensAt: Seconds): string =>
  `This thread has to wait until ${inUtc(reopensAt)}: ${reason}. Start nothing and use no tools now. Say in one line what you will do next, and end your turn. You get a message when you can carry on.`;

/** What goes on with a thread whose coding agent needs a message for it. */
export const CARRY_ON = "This thread had to wait for its budget, and that is open now. Carry on with what you were asked to do.";
/** T3 Code sends this to nobody. It is what its own applications write there. */
export const RESUME = "Continue where you left off.";
