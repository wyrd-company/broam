import type { ThreadWork } from "../store/store.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import { expectedKey } from "./claims.ts";

/** How many finished threads it takes before their work says what the next one takes. */
const ENOUGH = 5;

/** The median work of finished threads, for each type of work and model of which there are enough. A thread counts as finished once it has worked nothing for a day. */
export function medianWork(all: Iterable<ThreadWork>, now: Seconds): ReadonlyMap<string, number> {
  const threads = new Map<string, Map<string, { work: number; latest: Seconds }>>();
  for (const { type, model, workspace, thread, work, latest } of all) {
    const own = threads.getOrInsertComputed(expectedKey(type, model), () => new Map());
    const sum = own.getOrInsertComputed(`${workspace}\n${thread}`, () => ({ work: 0, latest }));
    sum.work += work;
    sum.latest = Math.max(sum.latest, latest);
  }
  return new Map([...threads].flatMap(([key, own]) => {
    const works = [...own.values()].filter(({ latest }) => latest < now - DAY).map(({ work }) => work).sort((one, other) => one - other);
    const middle = works.length / 2;
    return works.length < ENOUGH ? [] : [[key, (works[Math.ceil(middle) - 1]! + works[Math.floor(middle)]!) / 2]];
  }));
}
