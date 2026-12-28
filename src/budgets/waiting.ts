import type { BudgetId, Label, WorkType } from "../interface/http-api.generated.ts";
import { drawsOn, type Corrections } from "../pools/limits.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { DAY, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import type { Store, ThreadWork } from "../store/store.ts";
import { budgetFor, type Division } from "./division.ts";
import type { Percents } from "./lending.ts";

// What work is expected to use, and what waits. Everything here comes from what it is given, so an interval that is
// counted late and one that is counted at once have the same.

/** How many finished threads it takes before their work says what the next one takes. */
const ENOUGH = 5;
/** What a run is expected to use of a pool while nothing says it, in percent. */
const UNKNOWN = 0.5;

/** A thread that is held. */
export interface Held {
  readonly workspace: string;
  readonly thread: string;
  readonly provider: Limit["provider"];
  readonly model: string | null;
  /** Whether Broam goes on with it by itself once nothing blocks it, as far as its last look at it showed. */
  readonly goesOn: boolean;
}
/** The same with what it is for. */
export type HeldFor = Held & { readonly label: Label };

export type Expected = ReadonlyMap<string, number>;
export const expectedKey = (type: WorkType | null, model: string | null): string => JSON.stringify([type, model]);
/** What a run is expected to use of a pool, by what threads of its work type and model used. */
export const expectedOf = (expected: Expected, type: WorkType | null, model: string | null): number => expected.get(expectedKey(type, model)) ?? UNKNOWN;

/** The median work of finished threads, for each type of work and model of which there are enough. A thread counts as finished once it has worked nothing for a day. */
export function medianWork(all: Iterable<ThreadWork>, now: Seconds): Expected {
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

/** What threads worked in the settled weeks before one that began at a time, so that four weeks are looked at with that one. They are read again once another week is settled. */
export type WorkedBefore = (limit: Limit, start: Seconds) => readonly ThreadWork[];
export function workedBefore(store: Pick<Store, "workOfThreads" | "settledUntil">): WorkedBefore {
  const kept = new Map<string, { readonly of: string; readonly works: readonly ThreadWork[] }>();
  return (limit, start) => {
    const [key, of] = [`${limit.provider}/${limit.window}`, `${start} ${store.settledUntil(limit).beginning?.at}`];
    const before = kept.get(key);
    if (before?.of === of) return before.works;
    const works = store.workOfThreads(limit, start - 3 * WEEK);
    kept.set(key, { of, works });
    return works;
  };
}

/** What a run is expected to use of a pool, in percent, as a week of it stands. */
export function expectedIn(limit: Limit, week: MeasuredPeriod | null, before: WorkedBefore, whoseOf: WhoseOf, typeOf: (charge: Charge) => WorkType | null): Expected {
  if (week === null || week.workPerPercent === null) return new Map();
  const { workPerPercent, charges, start, to } = week;
  const works = charges.flatMap((charge): ThreadWork[] => {
    const { workspace, thread } = whoseOf(charge);
    return workspace === null || thread === null ? [] : [{ type: typeOf(charge), model: charge.model, workspace, thread, work: charge.work, latest: charge.interval }];
  });
  return new Map([...medianWork([...before(limit, start), ...works], to)].map(([key, work]) => [key, work / workPerPercent]));
}

/** What the threads that are held are expected to use of a pool, by their budget. */
export function waitingOn(limit: Limit, expected: Expected, held: readonly HeldFor[], division: Division, limits: readonly Limit[], corrections: Corrections): Percents {
  const waiting = new Map<BudgetId, number>();
  for (const { provider, model, label } of held) {
    if (provider !== limit.provider || !drawsOn(limit, model, limits, corrections)) continue;
    const budget = budgetFor(division, label.owner.value);
    waiting.set(budget, (waiting.get(budget) ?? 0) + expectedOf(expected, label["work-type"].value, model));
  }
  return waiting;
}
