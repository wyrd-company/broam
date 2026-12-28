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
    const covers = this.#covers();
    const threads = new Map(this.#store.threads().map((thread) => [at(thread.workspace, thread.id), thread]));
    const own = new Map(this.#store.labels().map(({ workspace, thread, part, value }) => [`${at(workspace, thread)}\n${part}`, value]));
    const known = new Map<string, Present>();
    const covered = (from: LabelSource, source: Source): Said | null => {
      const owner = covers.get(sourceKey(source));
      return owner === undefined ? null : { value: owner, from };
    };
    const find = (workspace: string, id: string, below: ReadonlySet<string>): Present => {
      const thread: KnownThread | undefined = threads.get(at(workspace, id));
      // T3 Code's record of who started whom has no end in a loop.
      const starter = thread?.parent == null || below.has(thread.parent) ? null : of(workspace, thread.parent, new Set([...below, id]));
      const said = (part: LabelPart): Said => {
        const itself = own.get(`${at(workspace, id)}\n${part}`);
        if (itself !== undefined) return { value: itself, from: "thread" };
        const inherited = starter?.[part].value ?? null;
        return inherited === null ? NOTHING : { value: inherited, from: "parent-thread" };
      };
      const owner = said("owner");
      const source =
        owner.value !== null
          ? owner
          : ((thread?.group == null ? null : covered("thread-group", { kind: "thread-group", "thread-group": thread.group })) ??
            (thread === undefined ? null : covered("project", { kind: "project", workspace, project: thread.project })) ??
            covered("workspace", { kind: "workspace", workspace }) ??
            NOTHING);
      return { owner: source, "work-type": said("work-type"), operator: said("operator") };
    };
    const of = (workspace: string, id: string, below: ReadonlySet<string> = new Set()): Present => {
      const before = known.get(at(workspace, id));
      if (before !== undefined) return before;
      const found = find(workspace, id, below);
      if (below.size === 0) known.set(at(workspace, id), found);
      return found;
    };
    return (workspace, thread) => of(workspace, thread ?? OUTSIDE);
  }

  /** The label of one thread, as an answer gives it. */
  labelOf(workspace: string, thread: string): Label {
    return this.present()(workspace, thread) as Label;
  }

  /** Changes what a thread itself says it is for. `null` takes a part away, and one that is not named stays as it is. */
  say(workspace: string, thread: string, parts: Partial<Purpose>, by: Person | { readonly workspace: string }): void {
    for (const part of LABEL_PARTS) if (parts[part] !== undefined) this.#store.addLabel(workspace, thread, part, parts[part], this.#now(), by);
  }

  /** Keeps from which interval on each thread is for something else than before. `change` is what a person changed that made it so. */
  follow(change: string | null = null): void {
    const since = intervalAt(this.#now());
    const present = this.present();
    const last = new Map(this.#store.labelsSince().map(({ workspace, thread, part, value }) => [`${at(workspace, thread)}\n${part}`, value]));
    const keep = (workspace: string, thread: string): void => {
      const now = present(workspace, thread);
      for (const part of LABEL_PARTS) {
        const before = last.get(`${at(workspace, thread)}\n${part}`);
        // A label that was never there is not kept, so that the first one counts for everything before it.
        if ((before ?? null) !== now[part].value) this.#store.addLabelSince({ workspace, thread, part, since, value: now[part].value }, change);
      }
    };
    this.#store.transaction(() => {
      for (const { id } of this.#store.workspaces()) keep(id, OUTSIDE);
      for (const { workspace, id } of this.#store.threads()) keep(workspace, id);
    });
  }

  /** Moves what a thread used in some periods to what it is for now. `periods` has the first interval of each pool's present one. */
  movePeriod(workspace: string, thread: string, periods: ReadonlyMap<PoolId, Seconds>): void {
    const until = intervalAt(this.#now());
    const now = this.present()(workspace, thread);
    const labelled = new Set(this.#store.labelsSince().filter((one) => one.workspace === workspace && one.thread === thread).map(({ part }) => part));
    for (const [pool, since] of periods) {
      // A part that the thread never had is left open, so that the first one counts for this period too.
      for (const part of ["owner", "work-type"] as const) if (labelled.has(part)) this.#store.relabel({ workspace, thread, pool, since, until, part, value: now[part].value });
    }
  }

  /** What everything was for in each interval. */
  history(): History {
    return new History(this.#store.labelsSince(), this.#store.relabelled());
  }
}

type Row = Pick<LabelSince, "since" | "value">;

/** What work was for in the interval in which it was done. */
export class History {
  /** The rows of each worker, by the part. */
  readonly #since = new Map<string, Record<LabelPart, Row[]>>();
  readonly #moved: ReadonlyMap<string, Relabelled[]>;

  constructor(labels: readonly LabelSince[], moved: readonly Relabelled[]) {
    for (const { workspace, thread, part, since, value } of labels) this.#since.getOrInsertComputed(at(workspace, thread), () => ({ owner: [], "work-type": [], operator: [] }))[part].push({ since, value });
    this.#moved = Map.groupBy(moved, ({ workspace, thread }) => at(workspace, thread));
  }

  /** What work was for, as far as one pool is concerned. */
  at(pool: PoolId, { workspace, thread }: Worker, interval: Seconds): Purpose {
    const key = at(workspace ?? "", thread ?? OUTSIDE);
    const rows = this.#since.get(key);
    const moved = this.#moved.get(key);
    const part = (which: LabelPart): string | null => {
      const move = moved?.findLast((one) => one.pool === pool && one.part === which && one.since <= interval && interval < one.until);
      return move === undefined ? (rows?.[which][indexAt(rows[which], interval)]?.value ?? null) : move.value;
    };
    return { owner: part("owner"), "work-type": part("work-type"), operator: part("operator") };
  }

  /** When a worker began to be for something else, as far as one pool is concerned. What is added up between two of these stays as true as its parts. */
  changes(pool: PoolId, { workspace, thread }: Worker): Seconds[] {
    const key = at(workspace ?? "", thread ?? OUTSIDE);
    const rows = this.#since.get(key);
    const moved = this.#moved.get(key)?.filter((one) => one.pool === pool) ?? [];
    return [...new Set([...LABEL_PARTS.flatMap((part) => rows?.[part].slice(1).map(({ since }) => since) ?? []), ...moved.flatMap(({ since, until }) => [since, until])])].sort((one, other) => one - other);
  }
}

/** Which row counts in an interval: the last that had begun, or the first for everything before it. */
function indexAt(rows: readonly Row[], interval: Seconds): number {
  let index = 0;
  while (index + 1 < rows.length && rows[index + 1]!.since <= interval) index++;
  return index;
}
