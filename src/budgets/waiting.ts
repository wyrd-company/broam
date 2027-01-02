import type { BudgetId, Label, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { drawsOn, type Corrections } from "../pools/limits.ts";
import type { Charge, MeasuredPeriod } from "../pools/measure.ts";
import type { WhoseOf } from "../pools/pools.ts";
import { DAY, WEEK, type Limit, type Seconds } from "../pools/types.ts";
import type { SettledCharge } from "../store/store.ts";
import { budgetFor, type Division } from "./division.ts";
import type { Percents } from "./lending.ts";
import type { StartFacts } from "../labels/attribution.ts";
import { purposeBy } from "../labels/labels.ts";

// What work is expected to use, and what waits. Everything here comes from what it is given, and nothing is kept.

/** How many finished threads it takes before their work says what the next one takes. */
const ENOUGH = 5;
/** What a run is expected to use of a pool while nothing says it, in percent. */
const UNKNOWN = 0.5;

/** A thread that is held, or a waiting start that counts for lending and borrowing turns. */
export interface Held {
  /** Identity of a waiting start, so a multi-model start is counted at most once per pool in `waitingOn`. */
  readonly id?: string;
  readonly workspace: string;
  readonly thread: string;
  readonly provider: Limit["provider"];
  readonly model: string | null;
  /** Whether Broam goes on with it by itself once nothing blocks it, as far as its last look at it showed. */
  readonly goesOn: boolean;
  /** Explicit label for a waiting start whose thread is not labelled yet. */
  readonly label?: Label;
  /** For a waiting start: what says whom it is for. */
  readonly start?: StartFacts;
  /** Thread whose lineage's overrides may cover a waiting start (`for-thread` for a delegated start, or reused `thread`). */
  readonly overrideThread?: string;
}
/** The same with what it is for. */
export type HeldFor = Held & { readonly label: Label };

export type Expected = ReadonlyMap<string, number>;
export const expectedKey = (type: WorkType | null, model: string | null): string => JSON.stringify([type, model]);
/** What a run is expected to use of a pool, by what threads of its work type and model used. */
export const expectedOf = (expected: Expected, type: WorkType | null, model: string | null): number => expected.get(expectedKey(type, model)) ?? UNKNOWN;

/** What a thread worked with one model for one type of work, in US dollars at list price. */
export interface ThreadWork {
  readonly type: WorkType | null;
  readonly model: string | null;
  readonly workspace: string;
  readonly thread: string;
  readonly work: number;
  /** The last interval in which it did. */
  readonly latest: Seconds;
}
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

/** What was done in a week that is over, whether it is settled or not, as it stood at its end. */
export interface PastWeek {
  readonly end: Seconds;
  readonly works: readonly (Pick<SettledCharge, "interval" | "workspace" | "session" | "model" | "work" | "work-type"> & { readonly client?: string | null })[];
}
/** How many weeks before the present one say what a run is expected to use. */
export const WEEKS_BEFORE = 3;

/** What a run is expected to use of a pool, in percent, as a week of it stands, by that and the weeks before it. */
export function expectedIn(week: MeasuredPeriod | null, before: readonly PastWeek[], whoseOf: WhoseOf, typeOf: (charge: Charge) => WorkType | null): Expected {
  if (week === null || week.workPerPercent === null) return new Map();
  const { workPerPercent, charges, start, to } = week;
  const all = before.filter(({ end }) => end > start - WEEKS_BEFORE * WEEK && end <= to).flatMap(({ works }) => works);
  const works = [...all, ...charges.map((charge) => ({ ...charge, "work-type": typeOf(charge) }))].flatMap((charge): ThreadWork[] => {
    const { workspace, thread } = whoseOf(charge);
    return workspace === null || thread === null ? [] : [{ type: charge["work-type"], model: charge.model, workspace, thread, work: charge.work, latest: charge.interval }];
  });
  return new Map([...medianWork(works, to)].map(([key, work]) => [key, work / workPerPercent]));
}

/** What the threads that are held and starts that wait are expected to use of a pool, by their budget. */
export function waitingOn(limit: Limit, expected: Expected, held: readonly HeldFor[], division: Division, limits: readonly Limit[], corrections: Corrections): Percents {
  const waiting = new Map<BudgetId, number>();
  const seen = new Set<string>();
  for (const { id, provider, model, label } of held) {
    if (provider !== limit.provider || !drawsOn(limit, model, limits, corrections)) continue;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const budget = budgetFor(division, purposeBy(label));
    waiting.set(budget, (waiting.get(budget) ?? 0) + expectedOf(expected, label["work-type"].value, model));
  }
  return waiting;
}
