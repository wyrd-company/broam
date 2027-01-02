import type { Label, LabelSource, Source, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { intervalAt, type Seconds } from "../pools/types.ts";
import { LABEL_PARTS, type KnownEvent, type LabelPart, type Place, type Purpose, type Speaker, type Store } from "../store/store.ts";

/** Which owner each source gives the threads in it, by the source's key. */
export type Covers = ReadonlyMap<string, string>;
export function sourceKey(source: Source): string {
  if (source.kind === "workspace") return JSON.stringify([source.kind, source.workspace]);
  if (source.kind === "project") return JSON.stringify([source.kind, source.workspace, source.project]);
  return JSON.stringify([source.kind, source.kind === "work-type" ? source["work-type"] : source["thread-group"]]);
}
export function sourceOf(key: string): Source {
  const [kind, first, second] = JSON.parse(key) as [Source["kind"], string, string];
  if (kind === "workspace") return { kind, workspace: first };
  if (kind === "project") return { kind, workspace: first, project: second };
  return kind === "work-type" ? { kind, "work-type": first } : { kind, "thread-group": first };
}

/** Which owner effectively covers a source: for a project, its own cover or else its workspace's; for any other, its own cover. */
export function effectiveCover(source: Source, covers: Covers): string | null {
  if (source.kind === "project") return covers.get(sourceKey(source)) ?? covers.get(sourceKey({ kind: "workspace", workspace: source.workspace })) ?? null;
  return covers.get(sourceKey(source)) ?? null;
}

/** What a page calls a work type, such as "Dependency updates". */
export const typeName = (type: WorkType): string => `${type.charAt(0).toUpperCase()}${type.slice(1)}`.replaceAll("-", " ");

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

/** What threads are for: each part of it comes from the thread itself or the thread that started it, and the owner else from what covers its work type, its thread group, its project or its workspace. */
export class Labels {
  readonly #store: Store;
  readonly #covers: () => Covers;
  readonly #now: () => Seconds;
  /** What happened, while nothing was added to or undone in it, with what was worked out from so many of it. */
  #kept: { readonly now: string | null; readonly events: ReturnType<Store["labelHistory"]>; readonly histories: Map<string, History> } | undefined;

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

  /** Some threads or waiting starts, each with what it is for now. */
  withLabels<One extends { readonly workspace: string; readonly thread: string; readonly label?: Label }>(threads: readonly One[]): (One & { readonly label: Label })[] {
    const history = this.history();
    return threads.map((one) => ({ ...one, label: one.label ?? history.present(one) }));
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

  /** What everything was for in each interval, as far as it is known, or was at a time. */
  history(until = Infinity): History {
    return this.histories()(until);
  }

  /** What everything was for strictly before a recorded action order number, for settling a workspace removal once. */
  historyBefore(beforeNumber: number): History {
    return new History(this.#store.labelHistory().filter(({ number, undoneNumber }) => number < beforeNumber && (undoneNumber === null || undoneNumber > beforeNumber)));
  }

  /** Reads what happened, and gives what follows from as much of it as stood at a time. */
  histories(): (until: Seconds) => History {
    const now = this.#store.labelEventsNow();
    if (now === null || this.#kept?.now !== now) this.#kept = { now, events: this.#store.labelHistory(), histories: new Map() };
    const { events, histories } = this.#kept;
    return (until) => {
      const count = events.findLastIndex(({ at: time }) => time < until) + 1;
      const undone: number[] = [];
      for (let index = 0; index < count; index++) {
        const { undoneAt } = events[index]!;
        if (undoneAt !== null && undoneAt < until) undone.push(index);
      }
      const key = undone.length === 0 ? `${count}` : `${count}:${undone.join(",")}`;
      // Each takes room for every thread, and only a few are asked for in turn: now, one interval, and the end of a week.
      if (!histories.has(key) && histories.size > 3) histories.delete(histories.keys().next().value!);
      return histories.getOrInsertComputed(key, () => new History(undone.length === 0 ? events.slice(0, count) : events.slice(0, count).filter(({ undoneAt }) => undoneAt === null || undoneAt >= until)));
    };
  }
}

/** The same as what some work was for. */
export const purposeBy = ({ owner, "work-type": type, operator }: Label): Purpose => ({ owner: owner.value, "work-type": type.value, operator: operator.value });

/** What is so now, for one thread at a time. */
export interface Facts {
  readonly covers: Covers;
  readonly place: (workspace: string, thread: string) => Place | undefined;
  /** What was last said of a part of a thread's label, or `undefined` when nothing is said of it. */
  readonly said: (workspace: string, thread: string, part: LabelPart) => string | undefined;
}

/** What a thread is for now, by the same rules, without everything that ever happened to every thread. */
export function labelNow(workspace: string, thread: string, { covers, place, said }: Facts): Label {
  const events: (KnownEvent & { readonly at: Seconds })[] = [...covers].map(([source, budget]) => ({ at: 0, kind: "covered", source, budget, isWhole: false, change: null }));
  const seen = new Set<string>();
  for (let id: string | null = thread; id !== null && !seen.has(id); ) {
    const [there, at]: [Place | undefined, string] = [place(workspace, id), id];
    seen.add(id);
    if (there !== undefined) events.push({ at: 0, kind: "placed", workspace, thread: at, place: there });
    for (const part of LABEL_PARTS) {
      const value = said(workspace, at, part);
      if (value !== undefined) events.push({ at: 0, kind: "said", workspace, thread: at, part, value });
    }
    id = there?.parent ?? null;
  }
  return new History(events).present({ workspace, thread });
}

/** The same facts, but for what one thread says of itself: these parts are taken for said of it already. */
export const asIfSaid = (facts: Facts, workspace: string, thread: string, parts: Partial<Purpose>): Facts => ({ ...facts, said: (of, id, part) => (of === workspace && id === thread && parts[part] !== undefined ? (parts[part] ?? undefined) : facts.said(of, id, part)) });

/** Where the thread of some work is, or will be once it is there. */
export interface There {
  readonly thread: string;
  /** The work type that the thread will have. */
  readonly type: string;
  readonly project: string | null;
  readonly parent: string | null;
}
/** What work is for now that has nothing of its own to say it, by the same rules: by its thread, or else by the place that this will have. */
export function labelThere(workspace: string, { thread, type, project, parent }: There, known: Facts): Label {
  const facts = asIfSaid(known, workspace, thread, { "work-type": type });
  const there: Place = { project: project ?? (parent === null ? undefined : facts.place(workspace, parent)?.project) ?? "", parent, group: null };
  return labelNow(workspace, thread, { ...facts, place: (of, id) => facts.place(of, id) ?? (of === workspace && id === thread ? there : undefined) });
}

/** From when a question is asked: by the events before this one. */
interface AsOf {
  /** What a thread said and where it was. */
  readonly known: number;
  /** What holds for a whole period, and for what was before it. */
  readonly all: number;
}
const NOW: AsOf = { known: Infinity, all: Infinity };
type Numbered<Kind extends KnownEvent["kind"]> = Extract<KnownEvent, { kind: Kind }> & { readonly number: number };

/** A thread and the threads that T3 Code recorded as having started it, the thread itself first. */
export function ancestorsFrom(workspace: string, thread: string, place: (workspace: string, thread: string) => Pick<Place, "parent"> | undefined): readonly string[] {
  const chain: string[] = [thread];
  const seen = new Set<string>(chain);
  for (let id = place(workspace, thread)?.parent ?? null; id !== null && !seen.has(id); id = place(workspace, id)?.parent ?? null) {
    seen.add(id);
    chain.push(id);
  }
  return chain;
}

/** A thread, or what a workspace used outside of any, with everything that happened to it. */
interface Known {
  readonly id: string;
  readonly workspace: string;
  readonly said: Readonly<Record<LabelPart, Numbered<"said">[]>>;
  readonly placed: { readonly number: number; readonly parent: Known | null; readonly place: Place; readonly sources: Sources }[];
  readonly moved: number[];
  /** What can cover it while nobody knows where it is. */
  readonly sources: Sources;
}
/** What a budget can cover a thread by, the closest first, each with the budgets that covered it. */
type Sources = readonly (readonly [Source["kind"], readonly Numbered<"covered">[]])[];
/** What is asked of more than one thread while it is worked out what one is for. */
interface Asking {
  /** Whether a first label counts for everything that its thread used. */
  readonly isFirst: (thread: Known, first: Numbered<"said">) => boolean;
  /** The budgets that covered a work type. */
  readonly typed: (type: string) => readonly Numbered<"covered">[];
}

/** What work was for in the interval in which it was done, worked out from everything that happened. */
export class History {
  readonly #threads = new Map<string, Known>();
  readonly #sources = new Map<string, Numbered<"covered">[]>();
  /** When each event happened. A clock that was set back does not put one before another. */
  readonly #times: Seconds[] = [];
  // What was worked out already.
  readonly #free = new Map<Numbered<"said">, boolean>();
  readonly #stretches = new Map<string, { readonly from: readonly Seconds[]; readonly purposes: (Purpose | undefined)[] }>();

  constructor(events: readonly (KnownEvent & { readonly at: Seconds })[]) {
    for (const [number, event] of events.entries()) {
      this.#times.push(Math.max(event.at, this.#times.at(-1) ?? 0));
      if (event.kind === "covered") this.#source(event.source).push({ ...event, number });
      else {
        const { workspace } = event;
        const thread = this.#thread(workspace, event.thread);
        if (event.kind === "said") thread.said[event.part].push({ ...event, number });
        else if (event.kind === "moved") thread.moved.push(number);
        else thread.placed.push({ number, parent: event.place.parent === null ? null : this.#thread(workspace, event.place.parent), place: event.place, sources: this.#sourcesOf(workspace, event.place) });
      }
    }
  }

  #source = (key: string): Numbered<"covered">[] => this.#sources.getOrInsertComputed(key, () => []);
  #sourcesOf(workspace: string, place?: Place): Sources {
    const sources: Source[] = [{ kind: "workspace", workspace }];
    if (place !== undefined) sources.unshift({ kind: "project", workspace, project: place.project });
    if (place !== undefined && place.group !== null) sources.unshift({ kind: "thread-group", "thread-group": place.group });
    return sources.map((source) => [source.kind, this.#source(sourceKey(source))]);
  }
  #typed = (type: string): Numbered<"covered">[] => this.#source(sourceKey({ kind: "work-type", "work-type": type }));
  #thread(workspace: string, thread: string): Known {
    return this.#threads.getOrInsertComputed(at(workspace, thread), () => ({ id: thread, workspace, said: { owner: [], "work-type": [], operator: [] }, placed: [], moved: [], sources: this.#sourcesOf(workspace) }));
  }
  #worker = ({ workspace, thread }: Worker): Known => this.#thread(workspace ?? "", thread ?? OUTSIDE);

  /** A thread and those T3 Code recorded as having started it, the thread itself first, as far as this history knows. */
  ancestorsOf(workspace: string, thread: string): readonly string[] {
    const chain: string[] = [thread];
    const seen = new Set<string>(chain);
    for (let current = this.#threads.get(at(workspace, thread)) ?? null; current !== null; ) {
      const parent = parentAt(current, NOW, []);
      if (parent === null || seen.has(parent.id)) break;
      seen.add(parent.id);
      chain.push(parent.id);
      current = parent;
    }
    return chain;
  }

  present(worker: Worker): Label {
    const thread = this.#worker(worker);
    const said = (part: LabelPart): Said | null => saidBy(thread, part, NOW, this.#asking);
    return { owner: said("owner") ?? coverOf(thread, NOW, this.#asking) ?? NOTHING, "work-type": said("work-type") ?? NOTHING, operator: said("operator") ?? NOTHING };
  }

  /** The sources that can cover `worker` in `interval`, in the exact precedence order `coverOf` checks (root ancestor first, and for each the work type, then group, project, workspace). */
  sourcesAt(worker: Worker, interval: Seconds): readonly Source[] {
    if (worker.workspace === null) return [];
    const thread = this.#worker(worker);
    const asOf = { known: countBy(this.#times, (time) => intervalAt(time) <= interval), all: Infinity };
    const moved = { known: Math.max(asOf.known, thread.moved.at(-1) ?? 0), all: Infinity };
    const chain: Known[] = [];
    for (let current: Known | null = thread; current !== null && !chain.includes(current); current = parentAt(current, moved, chain)) chain.push(current);
    const out: Source[] = [];
    for (const current of chain.toReversed()) {
      const type = saidBy(current, "work-type", moved, this.#asking)?.value ?? null;
      if (type !== null) out.push({ kind: "work-type", "work-type": type });
      const place = placeAt(current, moved)?.place;
      if (place !== undefined && place.group !== null) out.push({ kind: "thread-group", "thread-group": place.group });
      if (place !== undefined) out.push({ kind: "project", workspace: current.workspace, project: place.project });
      if (current.workspace !== "") out.push({ kind: "workspace", workspace: current.workspace });
    }
    return out;
  }

  /** What work in an interval was for. */
  at(worker: Worker, interval: Seconds): Purpose {
    // What it was for changes only where something happened, so each stretch between two of these is worked out once.
    const { from, purposes } = this.#stretches.getOrInsertComputed(at(worker.workspace ?? "", worker.thread ?? OUTSIDE), () => ({ from: [-Infinity, ...this.#intervalsOf(this.#eventsOf(this.#worker(worker)))], purposes: [] }));
    const stretch = countBy(from, (start) => start <= interval) - 1;
    return (purposes[stretch] ??= this.#purposeAt(this.#worker(worker), from[stretch]!));
  }

  /** Who a worker was for when an interval ended, by what was known then. `at` lets a first label and what a budget covers count for what was before them. */
  ownerThen(worker: Worker, interval: Seconds): string | null {
    const [thread, count] = [this.#worker(worker), countBy(this.#times, (time) => intervalAt(time) <= interval)];
    const then = { known: count, all: count };
    return (saidBy(thread, "owner", then, this.#asking) ?? coverOf(thread, then, this.#asking))?.value ?? null;
  }

  /** When a worker can have begun to be for something else. What is added up between two of these stays as true as its parts, also when a change of a person is undone. */
  changes(worker: Worker): Seconds[] {
    // What a person has a budget cover counts for a whole period. A thread was always where it was first seen.
    return this.#intervalsOf(this.#eventsOf(this.#worker(worker)).filter(({ covered, isFirstSeen }) => (covered === undefined ? !isFirstSeen : !covered.isWhole)));
  }

  /** Whether a thread that a change of a person covers, or covers no more, was labelled or moved after it. */
  isChangedSince(change: string): boolean {
    return [...this.#threads.values()].some((thread) => {
      const events = this.#eventsOf(thread);
      const since = events.find(({ covered }) => covered?.change === change)?.number;
      return since !== undefined && events.some(({ number, covered, isFirstSeen }) => number > since && covered === undefined && !isFirstSeen);
    });
  }

  /** The intervals from which some events count, in their order. */
  #intervalsOf(events: readonly { readonly number: number }[]): Seconds[] {
    return [...new Set(events.map(({ number }) => intervalAt(this.#times[number]!)))].sort((one, other) => one - other);
  }

  #purposeAt(thread: Known, interval: Seconds): Purpose {
    const asOf = { known: countBy(this.#times, (time) => intervalAt(time) <= interval), all: Infinity };
    // A period that a person moved is judged by what was known then, until something newer happened.
    const moved = { known: Math.max(asOf.known, thread.moved.at(-1) ?? 0), all: Infinity };
    return {
      owner: (saidBy(thread, "owner", moved, this.#asking) ?? coverOf(thread, moved, this.#asking))?.value ?? null,
      "work-type": saidBy(thread, "work-type", moved, this.#asking)?.value ?? null,
      operator: saidBy(thread, "operator", asOf, this.#asking)?.value ?? null,
    };
  }

  /** Whether nothing said or covered a thread before the first label that it got for itself, so that this one counts for everything it used. */
  #isFirst = (thread: Known, first: Numbered<"said">): boolean =>
    this.#free.getOrInsertComputed(first, () =>
      this.#eventsOf(thread).filter(({ number }) => number < first.number).every(({ number }) => {
        const then = { known: number + 1, all: number + 1 };
        return saidBy(thread, first.part, then, this.#asking) === null && (first.part !== "owner" || coverOf(thread, then, this.#asking) === null);
      }),
    );
  readonly #asking: Asking = { isFirst: this.#isFirst, typed: this.#typed };
  #eventsOf = (thread: Known): ReturnType<typeof eventsOf> => eventsOf(thread, this.#typed);
}

/** Where a thread was. It was always where it was first seen. */
const placeAt = ({ placed }: Known, { known }: AsOf): Known["placed"][number] | undefined => placed.findLast(({ number }) => number < known) ?? placed[0];
/** T3 Code's record of who started whom has no end in a loop. */
function parentAt(thread: Known, asOf: AsOf, below: readonly Known[]): Known | null {
  const parent = placeAt(thread, asOf)?.parent ?? null;
  return parent === null || parent === thread || below.includes(parent) ? null : parent;
}

/** What a thread said of a part of its label, or else the thread that started it. */
function saidBy(thread: Known, part: LabelPart, asOf: AsOf, asking: Asking, below: readonly Known[] = []): Said | null {
  // Taking away what was not there says nothing.
  const first = thread.said[part].find(({ value }) => value !== null);
  if (first !== undefined && first.number < asOf.all) {
    const isKnown = first.number < asOf.known;
    const { value } = isKnown ? thread.said[part].findLast(({ number }) => number < asOf.known)! : first;
    if (value !== null && (isKnown || asking.isFirst(thread, first))) return { value, from: "thread" };
  }
  const parent = parentAt(thread, asOf, below);
  const inherited = parent === null ? null : saidBy(parent, part, asOf, asking, [...below, thread]);
  return inherited === null ? null : { value: inherited.value, from: "parent-thread" };
}

/** The budget that covers a thread: that of the thread that started it, or else of its work type, its group, its project or its workspace. */
function coverOf(thread: Known, asOf: AsOf, asking: Asking, below: readonly Known[] = []): Said | null {
  const parent = parentAt(thread, asOf, below);
  const inherited = parent === null ? null : coverOf(parent, asOf, asking, [...below, thread]);
  if (inherited !== null) return { value: inherited.value, from: "parent-thread" };
  const type = saidBy(thread, "work-type", asOf, asking, below)?.value ?? null;
  const ofType: Sources[number][] = type === null ? [] : [["work-type", asking.typed(type)]];
  for (const [kind, events] of [...ofType, ...(placeAt(thread, asOf) ?? thread).sources]) {
    const budget = events.findLast(({ number, isWhole }) => number < asOf.all && (isWhole || number < asOf.known))?.budget ?? null;
    if (budget !== null) return { value: budget, from: kind };
  }
  return null;
}

/** Everything that can change what a thread is for: what it and those who started it said, where they were, which weeks were moved, and what covered them. */
function eventsOf(thread: Known, typed: Asking["typed"], seen = new Set<Known>()): { readonly number: number; readonly covered?: Numbered<"covered">; readonly isFirstSeen?: boolean }[] {
  if (seen.has(thread)) return [];
  seen.add(thread);
  const { said, placed, moved } = thread;
  const sources = new Set([...[thread, ...placed].flatMap(({ sources: own }) => own.map(([, events]) => events)), ...said["work-type"].flatMap(({ value }) => (value === null ? [] : [typed(value)]))]);
  return [
    ...LABEL_PARTS.flatMap((part) => said[part]).map(({ number }) => ({ number })),
    ...placed.map(({ number }, index) => ({ number, isFirstSeen: index === 0 })),
    ...moved.map((number) => ({ number })),
    ...[...sources].flat().map((covered) => ({ number: covered.number, covered })),
    ...[...new Set(placed.map(({ parent }) => parent))].flatMap((parent) => (parent === null ? [] : eventsOf(parent, typed, seen))),
  ];
}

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
