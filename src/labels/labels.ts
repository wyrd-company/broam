import type { Label, LabelSource, Source } from "../interface/http-api.generated.ts";
import { intervalAt, type Seconds } from "../pools/types.ts";
import { LABEL_PARTS, type KnownEvent, type LabelPart, type Place, type Speaker, type Store } from "../store/store.ts";

/** Which owner each source gives the threads in it, by the source's key. */
export type Covers = ReadonlyMap<string, string>;
export const sourceKey = (source: Source): string => JSON.stringify(source.kind === "workspace" ? [source.kind, source.workspace] : source.kind === "project" ? [source.kind, source.workspace, source.project] : [source.kind, source["thread-group"]]);
export function sourceOf(key: string): Source {
  const [kind, first, second] = JSON.parse(key) as [Source["kind"], string, string];
  return kind === "workspace" ? { kind, workspace: first } : kind === "project" ? { kind, workspace: first, project: second } : { kind, "thread-group": first };
}

/** What some work was for. */
export type Purpose = Readonly<Record<LabelPart, string | null>>;
/** Who did some work: a thread, or a workspace outside of any. */
export interface Worker {
  readonly workspace: string | null;
  readonly thread: string | null;
}

interface Said {
  readonly value: string | null;
  readonly from: LabelSource;
}
const NOTHING: Said = { value: null, from: null };
/** What a workspace used outside of any thread is kept under. */
const OUTSIDE = "";
const at = (workspace: string, thread: string): string => `${workspace}\n${thread}`;

/** What threads are for: each part of it comes from the thread itself, the thread that started it, its thread group, its project or its workspace. */
export class Labels {
  readonly #store: Store;
  readonly #covers: () => Covers;
  readonly #now: () => Seconds;
  /** The history while nothing was added to it, with what was worked out from it. */
  #kept: { readonly now: string; readonly history: History } | undefined;

  constructor(store: Store, covers: () => Covers, now: () => Seconds) {
    this.#store = store;
    this.#covers = covers;
    this.#now = now;
  }

  /** What each thread is for now. One that Broam has not seen has only what was said of it, and what covers its workspace. */
  present(): (workspace: string, thread: string | null) => Label {
    const history = this.history();
    return (workspace, thread) => history.present({ workspace, thread });
  }

  /** The label of one thread, as an answer gives it. */
  labelOf(workspace: string, thread: string): Label {
    return this.present()(workspace, thread);
  }

  /** Changes what a thread itself says it is for. `null` takes a part away, and one that is not named stays as it is. */
  say(workspace: string, thread: string, parts: Partial<Purpose>, by: Speaker): void {
    this.#store.transaction(() => {
      for (const part of LABEL_PARTS) if (parts[part] !== undefined) this.#store.addLabelEvent({ kind: "said", workspace, thread, part, value: parts[part], by }, this.#now());
    });
  }

  /** Moves what a thread used in the present period of each pool to what it is for now. */
  movePeriod(workspace: string, thread: string, by: Speaker): void {
    this.#store.addLabelEvent({ kind: "moved", workspace, thread, by }, this.#now());
  }

  /**
   * Keeps where T3 Code has each thread, and which budget covers each source, when that is something else than before.
   * What covers a source counts from now on, or when `isWhole` for all of each pool's present period. `change` is the one
   * of a person that it comes from.
   */
  follow(change: string | null = null, isWhole = false): void {
    const places = new Map<string, Place>();
    const budgets = new Map<string, string | null>();
    for (const event of this.#store.labelEvents("placed", "covered")) {
      if (event.kind === "placed") places.set(at(event.workspace, event.thread), event.place);
      else budgets.set(event.source, event.budget);
    }
    const covers = this.#covers();
    this.#store.transaction(() => {
      for (const { workspace, id, project, parent, group } of this.#store.threads()) {
        const last = places.get(at(workspace, id));
        if (last?.project !== project || last.parent !== parent || last.group !== group) this.#store.addLabelEvent({ kind: "placed", workspace, thread: id, place: { project, parent, group } }, this.#now());
      }
      for (const source of new Set([...budgets.keys(), ...covers.keys()])) {
        const budget = covers.get(source) ?? null;
        if ((budgets.get(source) ?? null) !== budget) this.#store.addLabelEvent({ kind: "covered", source, budget, isWhole, change }, this.#now());
      }
    });
  }

  /** What everything was for in each interval. */
  history(): History {
    const now = this.#store.labelEventsNow();
    if (now === null) return new History(this.#store.labelEvents());
    if (this.#kept?.now !== now) this.#kept = { now, history: new History(this.#store.labelEvents()) };
    return this.#kept.history;
  }
}

/** From when a question is asked: which events had happened by then. */
interface AsOf {
  /** What a thread said and where it was, by the events before this one. */
  readonly known: number;
  /** What covered the sources for the whole period, by the events before this one. */
  readonly end: number;
  /** The events that there are at all. A first label among them counts for what was before it. */
  readonly all: number;
}
type Numbered<Kind extends KnownEvent["kind"]> = Extract<KnownEvent, { kind: Kind }> & { readonly number: number };

/** A thread, or what a workspace used outside of any, with everything that happened to it. */
interface Known {
  readonly said: Readonly<Record<LabelPart, Numbered<"said">[]>>;
  readonly placed: { readonly number: number; readonly place: Place; readonly parent: Known | null; readonly coveredBy: readonly Covering[] }[];
  readonly moved: number[];
  /** What covers it while nobody knows where it is. */
  readonly coveredBy: readonly Covering[];
}
/** A source, with the budgets that covered it. */
interface Covering {
  readonly kind: Source["kind"];
  readonly events: Numbered<"covered">[];
}

/** What work was for in the interval in which it was done, worked out from everything that happened. */
export class History {
  readonly #threads = new Map<string, Known>();
  readonly #sources = new Map<string, Numbered<"covered">[]>();
  /** The interval that each event happened in, and its time. A clock that was set back does not put one before another. */
  readonly #intervals: Seconds[] = [];
  readonly #times: Seconds[] = [];
  // What was worked out already.
  readonly #free = new Map<Numbered<"said">, boolean>();
  readonly #stretches = new Map<string, { readonly from: readonly Seconds[]; readonly purposes: (Purpose | undefined)[] }>();

  constructor(events: readonly (KnownEvent & { readonly at: Seconds })[]) {
    for (const [number, event] of events.entries()) {
      const time = Math.max(event.at, this.#times.at(-1) ?? 0);
      this.#times.push(time);
      this.#intervals.push(intervalAt(time));
      if (event.kind === "covered") this.#source(event.source).push({ ...event, number });
      else {
        const { workspace } = event;
        const thread = this.#thread(workspace, event.thread);
        if (event.kind === "said") thread.said[event.part].push({ ...event, number });
        else if (event.kind === "moved") thread.moved.push(number);
        else thread.placed.push({ number, place: event.place, parent: event.place.parent === null ? null : this.#thread(workspace, event.place.parent), coveredBy: this.#coverings(workspace, event.place) });
      }
    }
  }

  #source = (key: string): Numbered<"covered">[] => this.#sources.getOrInsertComputed(key, () => []);
  #coverings = (workspace: string, place?: Place): Covering[] => sourcesOf(workspace, place).map((source) => ({ kind: source.kind, events: this.#source(sourceKey(source)) }));
  #thread(workspace: string, thread: string): Known {
    return this.#threads.getOrInsertComputed(at(workspace, thread), () => ({ said: { owner: [], "work-type": [], operator: [] }, placed: [], moved: [], coveredBy: this.#coverings(workspace) }));
  }
  #worker = ({ workspace, thread }: Worker): Known => this.#thread(workspace ?? "", thread ?? OUTSIDE);

  present(worker: Worker): Label {
    const now = { known: Infinity, end: Infinity, all: Infinity };
    const thread = this.#worker(worker);
    return { owner: saidBy(thread, "owner", now, this.#isFirst) ?? coverOf(thread, now) ?? NOTHING, "work-type": saidBy(thread, "work-type", now, this.#isFirst) ?? NOTHING, operator: saidBy(thread, "operator", now, this.#isFirst) ?? NOTHING };
  }

  /** What work was for. `end` is when the pool's period ended, so that it keeps what covered the work then. With `null`, what budgets cover now counts. */
  at(worker: Worker, interval: Seconds, end: Seconds | null): Purpose {
    // What it was for changes only where something happened, so each stretch between two of these is worked out once.
    const { from, purposes } = this.#stretches.getOrInsertComputed(`${at(worker.workspace ?? "", worker.thread ?? OUTSIDE)}\n${end}`, () => ({ from: [-Infinity, ...this.#intervalsOf(eventsOf(this.#worker(worker)))], purposes: [] }));
    const stretch = countBy(from, (start) => start <= interval) - 1;
    return (purposes[stretch] ??= this.#purposeAt(this.#worker(worker), from[stretch]!, end));
  }

  /** When a worker can have begun to be for something else. What is added up between two of these stays as true as its parts, also when a change of a person is undone. */
  changes(worker: Worker): Seconds[] {
    return this.#intervalsOf(eventsOf(this.#worker(worker)).filter(({ number, event, thread }) => {
      // What covers a source counts for a whole period, or from now on. A thread was always where it was first seen.
      if (event === undefined) return thread.placed[0]!.number !== number;
      if (event.kind === "covered") return !event.isWhole;
      const first = firstOf(thread, event.part);
      return first !== undefined && number >= first.number && !(number === first.number && this.#isFirst(thread, first));
    }));
  }

  /** The intervals from which some events count, in their order. */
  #intervalsOf(events: readonly { readonly number: number }[]): Seconds[] {
    return [...new Set(events.map(({ number }) => this.#intervals[number]!))].sort((one, other) => one - other);
  }

  #purposeAt(thread: Known, interval: Seconds, end: Seconds | null): Purpose {
    const before = countBy(this.#intervals, (one) => one <= interval);
    const asOf = { known: before, end: end === null ? Infinity : countBy(this.#times, (time) => time < end), all: Infinity };
    // A period that a person moved is judged by what was known then, until something newer happened.
    const moved = { ...asOf, known: Math.max(before, thread.moved.findLast((number) => number < asOf.end) ?? 0) };
    return {
      owner: (saidBy(thread, "owner", moved, this.#isFirst) ?? coverOf(thread, moved))?.value ?? null,
      "work-type": saidBy(thread, "work-type", moved, this.#isFirst)?.value ?? null,
      operator: saidBy(thread, "operator", asOf, this.#isFirst)?.value ?? null,
    };
  }

  /** Whether nothing said or covered a thread before the first label that it got for itself, so that this one counts for everything it used. */
  #isFirst = (thread: Known, first: Numbered<"said">): boolean =>
    this.#free.getOrInsertComputed(first, () =>
      eventsOf(thread).filter(({ number }) => number < first.number).every(({ number }) => {
        const then = { known: number + 1, end: number + 1, all: number + 1 };
        return saidBy(thread, first.part, then, this.#isFirst) === null && (first.part !== "owner" || coverOf(thread, then) === null);
      }),
    );
}

const NOBODY: readonly Known[] = [];
/** The first time that something was said of a part of a thread's label. Taking away what was not there says nothing. */
const firstOf = ({ said }: Known, part: LabelPart): Numbered<"said"> | undefined => said[part].find(({ value }) => value !== null);
/** Where a thread was. It was always where it was first seen. */
const placeAt = ({ placed }: Known, { known }: AsOf): Known["placed"][number] | undefined => placed.findLast(({ number }) => number < known) ?? placed[0];
/** T3 Code's record of who started whom has no end in a loop. */
function parentAt(thread: Known, asOf: AsOf, below: readonly Known[]): Known | null {
  const parent = placeAt(thread, asOf)?.parent ?? null;
  return parent === null || parent === thread || below.includes(parent) ? null : parent;
}

/** What a thread said of a part of its label, or else the thread that started it. */
function saidBy(thread: Known, part: LabelPart, asOf: AsOf, isFirst: (thread: Known, first: Numbered<"said">) => boolean, below = NOBODY): Said | null {
  const first = firstOf(thread, part);
  if (first !== undefined && first.number < asOf.all) {
    const isKnown = first.number < asOf.known;
    const { value } = isKnown ? thread.said[part].findLast(({ number }) => number < asOf.known)! : first;
    if (value !== null && (isKnown || isFirst(thread, first))) return { value, from: "thread" };
  }
  const parent = parentAt(thread, asOf, below);
  const inherited = parent === null ? null : saidBy(parent, part, asOf, isFirst, [...below, thread]);
  return inherited === null ? null : { value: inherited.value, from: "parent-thread" };
}

/** The budget that covers a thread: that of the thread that started it, or else of its group, its project or its workspace. */
function coverOf(thread: Known, asOf: AsOf, below = NOBODY): Said | null {
  const parent = parentAt(thread, asOf, below);
  const inherited = parent === null ? null : coverOf(parent, asOf, [...below, thread]);
  if (inherited !== null) return { value: inherited.value, from: "parent-thread" };
  for (const { kind, events } of (placeAt(thread, asOf) ?? thread).coveredBy) {
    const budget = events.findLast(({ number, isWhole }) => number < asOf.end && (isWhole || number < asOf.known))?.budget ?? null;
    if (budget !== null) return { value: budget, from: kind };
  }
  return null;
}

/** Everything that can change what a thread is for: what it and those who started it said, where they were, and what covered that. Where one was has no `event`. */
function eventsOf(thread: Known, seen = new Set<Known>()): { readonly number: number; readonly thread: Known; readonly event?: Numbered<"said"> | Numbered<"covered"> }[] {
  if (seen.has(thread)) return [];
  seen.add(thread);
  const found: ReturnType<typeof eventsOf> = [];
  for (const part of LABEL_PARTS) for (const event of thread.said[part]) found.push({ number: event.number, thread, event });
  for (const { number } of thread.placed) found.push({ number, thread });
  const coverings = new Set([thread, ...thread.placed].flatMap(({ coveredBy }) => coveredBy.map(({ events }) => events)));
  for (const events of coverings) for (const event of events) found.push({ number: event.number, thread, event });
  for (const parent of new Set(thread.placed.map((one) => one.parent))) if (parent !== null) found.push(...eventsOf(parent, seen));
  return found;
}

/** What a budget can cover a thread by, the closest first. */
const sourcesOf = (workspace: string, place: Place | undefined): Source[] => [
  ...(place?.group == null ? [] : [{ kind: "thread-group", "thread-group": place.group } as const]),
  ...(place === undefined ? [] : [{ kind: "project", workspace, project: place.project } as const]),
  { kind: "workspace", workspace },
];

/** How many of some numbers, which only grow, are so. */
function countBy(numbers: readonly number[], isSo: (one: number) => boolean): number {
  let from = 0;
  for (let to = numbers.length; from < to; ) {
    const middle = (from + to) >>> 1;
    if (isSo(numbers[middle]!)) from = middle + 1;
    else to = middle;
  }
  return from;
}
