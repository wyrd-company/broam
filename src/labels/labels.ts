import type { Label, LabelSource, PoolId, Source } from "../interface/http-api.generated.ts";
import { intervalAt, type Seconds } from "../pools/types.ts";
import { LABEL_PARTS, type KnownThread, type LabelPart, type LabelSince, type Person, type Relabelled, type Store } from "../store/store.ts";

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
type Present = Readonly<Record<LabelPart, Said>>;
interface Apart {
  readonly said: Present;
  readonly covered: Said;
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

  constructor(store: Store, covers: () => Covers, now: () => Seconds) {
    this.#store = store;
    this.#covers = covers;
    this.#now = now;
  }

  /** What each thread is for now. One that Broam has not seen has only what was said of it. */
  present(): (workspace: string, thread: string | null) => Present {
    const apart = this.#apart();
    return (workspace, thread) => {
      const { said, covered } = apart(workspace, thread ?? OUTSIDE);
      return said.owner.value === null ? { ...said, owner: covered } : said;
    };
  }

  /** What each thread, or one that started it, says of itself, apart from the owner that it has from what a budget covers. */
  #apart(): (workspace: string, thread: string) => Apart {
    const covers = this.#covers();
    const threads = new Map(this.#store.threads().map((thread) => [at(thread.workspace, thread.id), thread]));
    const own = new Map(this.#store.labels().map(({ workspace, thread, part, value }) => [`${at(workspace, thread)}\n${part}`, value]));
    const known = new Map<string, Apart>();
    const coveredBy = (from: LabelSource, source: Source): Said | null => {
      const owner = covers.get(sourceKey(source));
      return owner === undefined ? null : { value: owner, from };
    };
    const inherited = (from: Said | undefined): Said | null => (from === undefined || from.value === null ? null : { value: from.value, from: "parent-thread" });
    const find = (workspace: string, id: string, below: ReadonlySet<string>): Apart => {
      const thread: KnownThread | undefined = threads.get(at(workspace, id));
      // T3 Code's record of who started whom has no end in a loop.
      const starter = thread?.parent == null || below.has(thread.parent) ? undefined : of(workspace, thread.parent, new Set([...below, id]));
      const said = (part: LabelPart): Said => {
        const itself = own.get(`${at(workspace, id)}\n${part}`);
        return itself === undefined ? (inherited(starter?.said[part]) ?? NOTHING) : { value: itself, from: "thread" };
      };
      const covered =
        inherited(starter?.covered) ??
        (thread?.group == null ? null : coveredBy("thread-group", { kind: "thread-group", "thread-group": thread.group })) ??
        (thread === undefined ? null : coveredBy("project", { kind: "project", workspace, project: thread.project })) ??
        coveredBy("workspace", { kind: "workspace", workspace }) ??
        NOTHING;
      return { said: { owner: said("owner"), "work-type": said("work-type"), operator: said("operator") }, covered };
    };
    const of = (workspace: string, id: string, below: ReadonlySet<string> = new Set()): Apart => {
      const before = known.get(at(workspace, id));
      if (before !== undefined) return before;
      const found = find(workspace, id, below);
      if (below.size === 0) known.set(at(workspace, id), found);
      return found;
    };
    return of;
  }

  /** The label of one thread, as an answer gives it. */
  labelOf(workspace: string, thread: string): Label {
    return this.present()(workspace, thread) as Label;
  }

  /** Changes what a thread itself says it is for. `null` takes a part away, and one that is not named stays as it is. */
  say(workspace: string, thread: string, parts: Partial<Purpose>, by: Person | { readonly workspace: string }): void {
    for (const part of LABEL_PARTS) if (parts[part] !== undefined) this.#store.addLabel(workspace, thread, part, parts[part], this.#now(), by);
  }

  /**
   * Keeps since when each thread is for something else than before. What a thread says of itself counts from the present
   * interval on. What covers it does too, unless `isWhole`: then a person changed what a budget covers, in `change`, and
   * that holds for all of each pool's present period.
   */
  follow(change: string | null = null, isWhole = false): void {
    const now = this.#now();
    const apart = this.#apart();
    const last = new Map(this.#store.labelsSince().map(({ workspace, thread, part, value }) => [`${at(workspace, thread)}\n${part}`, value]));
    const keep = (workspace: string, thread: string): void => {
      const { said, covered } = apart(workspace, thread);
      const add = (part: LabelSince["part"], since: Seconds, value: string | null, rest: Partial<LabelSince> = {}): void => this.#store.addLabelSince({ workspace, thread, part, since, value, isWhole: false, change: null, ...rest });
      for (const part of LABEL_PARTS) {
        // A part that was never there is not kept, so that the first one can count for everything before it.
        if ((last.get(`${at(workspace, thread)}\n${part}`) ?? null) !== said[part].value) add(part, intervalAt(now), said[part].value);
      }
      let before = last.get(`${at(workspace, thread)}\ncovered`);
      if (before === undefined) {
        // It is seen for the first time, so what covers it now did from its beginning, but for what this change makes of it.
        before = change === null ? covered.value : null;
        add("covered", 0, before);
      }
      if (before !== covered.value) add("covered", isWhole ? now : intervalAt(now), covered.value, { isWhole, change });
    };
    this.#store.transaction(() => {
      for (const { id } of this.#store.workspaces()) keep(id, OUTSIDE);
      for (const { workspace, id } of this.#store.threads()) keep(workspace, id);
    });
  }

  /** Moves what a thread used in some periods to what it is for now. `periods` has the first interval of each pool's present one. */
  movePeriod(workspace: string, thread: string, periods: ReadonlyMap<PoolId, Seconds>): void {
    const until = intervalAt(this.#now());
    const { said, covered } = this.#apart()(workspace, thread);
    const rows = this.#store.labelsSince().filter((one) => one.workspace === workspace && one.thread === thread);
    // A part that the thread never had is left open, so that the first one counts for this period too.
    for (const part of ["owner", "work-type"] as const) {
      if (rows.some((row) => row.part === part)) for (const [pool, since] of periods) this.#store.relabel({ workspace, thread, pool, since, until, part, value: said[part].value });
    }
    const last = rows.findLast((row) => row.part === "covered");
    if (last !== undefined && !last.isWhole && [...periods.values()].some((from) => from < last.since)) this.#store.addLabelSince({ ...last, since: this.#now(), value: covered.value, isWhole: true });
  }

  /** What everything was for in each interval. */
  history(): History {
    return new History(this.#store.labelsSince(), this.#store.relabelled());
  }
}

/** A row with its place among all of them. */
type Row = Pick<LabelSince, "since" | "value" | "isWhole"> & { readonly number: number };

/** What work was for in the interval in which it was done. */
export class History {
  /** The rows of each worker, by the part. */
  readonly #since = new Map<string, Record<LabelSince["part"], Row[]>>();
  readonly #moved: ReadonlyMap<string, Relabelled[]>;

  constructor(labels: readonly LabelSince[], moved: readonly Relabelled[]) {
    for (const [number, { workspace, thread, part, since, value, isWhole }] of labels.entries()) this.#since.getOrInsertComputed(at(workspace, thread), () => ({ owner: [], "work-type": [], operator: [], covered: [] }))[part].push({ since, value, isWhole, number });
    this.#moved = Map.groupBy(moved, ({ workspace, thread }) => at(workspace, thread));
  }

  /** What work was for, as far as one pool is concerned. `end` is when the pool's period ended, so that it keeps what covered the work then. With `null`, what budgets cover now counts. */
  at(pool: PoolId, { workspace, thread }: Worker, interval: Seconds, end: Seconds | null): Purpose {
    const key = at(workspace ?? "", thread ?? OUTSIDE);
    const rows = this.#since.get(key);
    const moved = this.#moved.get(key);
    const said = (part: LabelPart): string | null => {
      const move = moved?.findLast((one) => one.pool === pool && one.part === part && one.since <= interval && interval < one.until);
      return move === undefined ? saidAt(rows?.[part] ?? [], part === "owner" ? (rows?.covered ?? []) : [], interval) : move.value;
    };
    return { owner: said("owner") ?? coveredAt(rows?.covered ?? [], interval, end), "work-type": said("work-type"), operator: said("operator") };
  }

  /** When a worker began to be for something else, as far as one pool is concerned. What is added up between two of these stays as true as its parts. */
  changes(pool: PoolId, { workspace, thread }: Worker): Seconds[] {
    const key = at(workspace ?? "", thread ?? OUTSIDE);
    const { owner = [], "work-type": type = [], operator = [], covered = [] } = this.#since.get(key) ?? {};
    const moved = this.#moved.get(key)?.filter((one) => one.pool === pool) ?? [];
    // The first owner that a thread names does not count for what was before it when something covered the thread then.
    const began = [...owner, ...type.slice(1), ...operator.slice(1), ...covered.slice(1).filter(({ isWhole }) => !isWhole)].map(({ since }) => since);
    return [...new Set([...began, ...moved.flatMap(({ since, until }) => [since, until])])].sort((one, other) => one - other);
  }
}

/** What a worker said of itself in an interval. The first label that it got counts for everything before it, and what covered it by then was a label too. */
function saidAt(rows: readonly Row[], covered: readonly Row[], interval: Seconds): string | null {
  const row = rows.findLast(({ since }) => since <= interval);
  if (row !== undefined) return row.value;
  const [first] = rows;
  return first === undefined || covered.some(({ value, number }) => value !== null && number < first.number) ? null : first.value;
}

/** What covered a worker in an interval of a period: what the last change in the period or before it says of all of it, or else of its time. */
function coveredAt(rows: readonly Row[], interval: Seconds, end: Seconds | null): string | null {
  return rows.findLast(({ since, isWhole }) => (end === null || since < end) && (isWhole || since <= interval))?.value ?? null;
}
