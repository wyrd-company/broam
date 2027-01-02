import { NEARLY } from "../budgets/payments.ts";
import { Stand } from "../decisions/combined.ts";
import { roomOf, type Stands } from "../decisions/decisions.ts";
import type { BudgetId } from "../interface/http-api.generated.ts";
import type { ReadyEvent } from "../interface/gate-events.generated.ts";
import type { KnownProvider, Owner, PoolId, ReadyItemId, ReadyWork } from "../interface/v0-2/http-api.generated.ts";
import { HOUR, poolId, type Seconds } from "../pools/types.ts";
import type { Launch } from "../starts/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { READY, READY_ORDER, type Store } from "../store/store.ts";
import type { StoredRelease, TurnStore } from "../store/turn-store.ts";
import { byBudget, IDLE, isReleasedTo, openReleases, type OpenRelease, type ReleasedTo } from "./releases.ts";

/** What a person marked, as it is set. */
export interface ReadyMark {
  readonly work: ReadyWork;
  /** The providers that it may use, or `null` for all. */
  readonly providers: readonly KnownProvider[] | null;
}
/** Work that may use what a pool would leave over, with whom that is charged to. */
export interface ReadyItem extends ReadyMark {
  readonly id: ReadyItemId;
  /** `null` for a workflow whose workspace is gone. Nothing is released for it. */
  readonly owner: Owner | null;
  /** The workspace of a workflow. */
  readonly workspace: { readonly id: string; readonly name: string } | null;
}

export const isSameWork = (one: ReadyWork, other: ReadyWork): boolean => (one.kind === "owner" ? other.kind === "owner" && other.owner === one.owner : other.kind === "workflow" && other.workspace === one.workspace && other.workflow === one.workflow);

/** The ready work in its order. What nobody put in a place comes last, as it was added or put back. */
export function readyItems(store: Pick<Store, "settings" | "workflows" | "workspaces">): ReadyItem[] {
  const settings = [...store.settings()];
  const marks = settings.filter(([name]) => name.startsWith(READY("")));
  if (marks.length === 0) return [];
  // The order says nothing of what was marked or put back after it.
  const said = settings.findIndex(([name]) => name === READY_ORDER);
  const before = new Set(settings.slice(0, Math.max(0, said)).map(([name]) => name));
  const order = said === -1 ? [] : (settings[said]![1] as readonly ReadyItemId[]).filter((id) => before.has(READY(id)));
  const placeOf = (id: ReadyItemId): number => (order.includes(id) ? order.indexOf(id) : order.length);
  const [workflows, workspaces] = [store.workflows(), store.workspaces()];
  return marks.map(([name, value]): ReadyItem => {
    const [id, mark] = [name.slice(READY("").length), value as ReadyMark];
    const { work } = mark;
    if (work.kind === "owner") return { id, ...mark, owner: work.owner, workspace: null };
    const [there, workflow] = [workspaces.find((one) => one.id === work.workspace), workflows.find((one) => one.workspace === work.workspace && one.workflow === work.workflow)];
    return { id, ...mark, owner: there === undefined ? null : (workflow?.owner ?? null), workspace: there === undefined ? null : { id: there.id, name: there.name } };
  }).sort((one, other) => placeOf(one.id) - placeOf(other.id));
}

/** What a release gives of combined capacity at most, in percent of it, and what has to be left above the reserve before a series of them begins. One of a week's windfall gives all that there is of that. */
const PART = 2;
/** Less than this is not given, in percent of combined capacity. */
const LEAST = 0.1;
/** How soon after a release that nobody picked up an item gets another. */
export const RETRY = HOUR;

/** When an item that nobody picked up is released again at the earliest, or `null` when it is not waiting for that. */
export function retryAt(releases: readonly StoredRelease[], item: ReadyItemId, now: Seconds): Seconds | null {
  const last = releases.findLast((one) => one.item === item && one.endedAt !== null && !one.hasRun);
  return last === undefined || last.at + RETRY <= now ? null : last.at + RETRY;
}
/** Whether a workflow was launched and is done, so that it has left the order. */
export const isDone = (releases: readonly StoredRelease[], item: ReadyItemId): boolean => releases.some((one) => one.item === item && one.isDone);

/** A thread that works, or one that Broam goes on with by itself once nothing blocks it. */
export interface Working {
  readonly workspace: string;
  readonly lineage: readonly string[];
  /** The budget that it counts in. */
  readonly owner: BudgetId | null;
  readonly isRunning: boolean;
  /** Whether its workspace does not answer, so that this is only what was seen last. */
  readonly isSilent: boolean;
}

/** That no event goes out. */
export interface EventsStopped {
  /** `null` when no NATS server is set. */
  readonly since: Seconds | null;
}
/** Why an item is not launched, whether or not its turn has come. */
export type WaitsFor = { readonly kind: "workspace"; readonly workspace: string } | ({ readonly kind: "events" } & EventsStopped);

export interface Parts {
  readonly store: Pick<TurnStore, "transaction" | "releases" | "addRelease" | "followRelease" | "startsByLaunch" | "publishedNotices">;
  readonly items: () => readonly ReadyItem[];
  readonly standing: () => Stands;
  /** The threads that run or are held, or were when their workspace was last seen, or `null` while Broam still has to hear of some. */
  readonly working: () => readonly Working[] | null;
  /** Whether what Broam knows is current. */
  readonly isCurrent: () => boolean;
  /** Whether what the providers said is known as it is now, and not only remembered. */
  readonly isPresent: () => boolean;
  /** Whether anybody would hear of a release that has to begin something. */
  readonly canLaunch: () => boolean;
  /** That no event can go out, and since when, which is `null` when that is not set up at all. `null` while they do. */
  readonly eventsStopped: () => EventsStopped | null;
  readonly now: () => Seconds;
}

/** The week that a release is for, or an empty text for one of combined capacity. */
const placeOf = (limit: StoredRelease["limit"]): PoolId | "" => (limit === null ? "" : poolId(limit));

/** The ID of the event that has a release begun. */
const noticeId = ({ id }: Pick<StoredRelease, "id">): string => `ready:${id}`;

/** The launch with which an item would be begun now, by its releases. A workflow is launched once. An owner's work is launched again once a run of the launch before has begun. */
function launchOf({ id, work }: Pick<ReadyItem, "id" | "work">, releases: readonly StoredRelease[]): Pick<StoredRelease, "launch" | "launchNumber"> {
  const last = releases.findLast(({ item }) => item === id);
  const launchNumber = last === undefined ? 1 : last.launchNumber + (work.kind === "owner" && last.hasBegun ? 1 : 0);
  return { launch: `launch-${id}-${launchNumber}`, launchNumber };
}

/** Gives ready work what would be left over, of combined capacity a part at a time and of a week all that would expire, and has it begin once. */
export class Ready {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Every release that is kept, for what is counted and shown, with the providers that its work may use now. */
  releases(): StoredRelease[] {
    const releases = this.#parts.store.releases();
    if (releases.length === 0) return releases;
    const providers = new Map(this.#parts.items().map((item) => [item.id, item.providers]));
    return releases.map((one) => (providers.get(one.item) == null ? one : { ...one, providers: providers.get(one.item)! }));
  }

  /** The releases that are open now. */
  open(stands: Pick<Stands, "pools" | "released" | "combined">, releases: readonly StoredRelease[] = this.releases()): OpenRelease[] {
    const { pools, released, combined: { budgets, paths } } = stands;
    const weeks = new Map([...pools].flatMap(([id, { beganAt, resetsAt }]) => (beganAt === null || resetsAt === null ? [] : [[id, beganAt] as const])));
    return openReleases(byBudget(releases, paths), released, this.#parts.now(), { weeks, isActive: (id) => budgets.has(id) });
  }

  /** Ends releases and makes others, as what is known now says. Gives whether it did. It is called whenever that can have changed. */
  review(): boolean {
    const { store, items: read, isCurrent, working } = this.#parts;
    const items = read();
    if (!isCurrent() || (items.length === 0 && store.releases().every(({ endedAt }) => endedAt !== null))) return false;
    const all = working();
    if (all === null) return false;
    return store.transaction(() => {
      const going = new Set(store.releases().flatMap(({ endedAt, limit }) => (endedAt === null ? [placeOf(limit)] : [])));
      const hasEnded = this.#follow(all);
      return this.#release(items, all, going) || hasEnded;
    });
  }

  /** Writes down what became of each open release and of each workflow that was launched. */
  #follow(all: readonly Working[]): boolean {
    const { store, standing, now: clock } = this.#parts;
    const [now, stands, releases] = [clock(), standing(), store.releases()];
    let hasEnded = false;
    for (const one of releases) {
      const isLast = releases.findLast(({ item }) => item === one.item) === one;
      if (one.endedAt !== null && (one.isDone || !isLast || (one.work.kind === "owner" && one.hasBegun))) continue;
      const own = all.filter((worker) => isReleasedTo(this.#named(one.to, stands), worker));
      const isRunning = own.some((worker) => worker.isRunning);
      const hasBegun = one.hasBegun || store.startsByLaunch(one.launch).some(({ runId }) => runId !== null);
      const idleSince = isRunning ? null : (one.idleSince ?? now);
      const isIdle = idleSince !== null && now >= idleSince + IDLE;
      // Without a run for too long, spent, or its week or its epic is over.
      const isOver = this.open(stands, [{ ...one, idleSince }]).length === 0;
      const next: StoredRelease = { ...one, hasRun: one.hasRun || (isRunning && one.endedAt === null), idleSince, hasBegun, endedAt: one.endedAt ?? (isOver ? now : null), isDone: one.work.kind === "workflow" && hasBegun && isIdle && own.length === 0 };
      if (JSON.stringify(next) !== JSON.stringify(one)) store.followRelease(next);
      hasEnded ||= next.endedAt !== one.endedAt || next.isDone !== one.isDone;
    }
    return hasEnded;
  }

  /** Who has an item's work, by what was launched of it. */
  #toOf({ id, work }: Pick<ReadyItem, "id" | "work">, releases = this.releases()): ReleasedTo {
    return this.#named(work.kind === "owner" ? { owner: work.owner } : (releases.findLast(({ item }) => item === id)?.to ?? { roots: [] }), this.#parts.standing());
  }
  /** The same with the budget by its ID, which a path of 0.2 leads to. */
  #named = (to: ReleasedTo, { combined: { paths } }: Pick<Stands, "combined">): ReleasedTo => byBudget([{ to }], paths)[0]!.to;

  /**
   * What each item waits for that is not launched: the workspace that does not answer in which it was last seen to run or
   * to be held, because it is launched nowhere else until more is known of it, or that no event goes out to have it begun.
   */
  waitsFor(): ReadonlyMap<ReadyItemId, WaitsFor> {
    const { items: read, working, eventsStopped, store, now } = this.#parts;
    const items = read();
    const all = items.length === 0 ? null : working();
    // Until it is known what runs, nobody can say what would have to be launched.
    if (all === null) return new Map();
    const stopped = eventsStopped();
    const releases = this.releases();
    const published = stopped === null ? new Set() : store.publishedNotices();
    // A workspace that heard of a launch can begin it until the item is due for another try. Then it has to be announced again.
    const isAnnounced = (item: ReadyItem): boolean => {
      const [{ launch }, isDue] = [launchOf(item, releases), retryAt(releases, item.id, now()) === null];
      return releases.some((one) => one.launch === launch && published.has(noticeId(one)) && (one.endedAt === null || !isDue));
    };
    return new Map(items.flatMap((item): [ReadyItemId, WaitsFor][] => {
      const own = all.filter((worker) => isReleasedTo(this.#toOf(item, releases), worker));
      const silent = own.find(({ isSilent }) => isSilent);
      if (silent !== undefined) return [[item.id, { kind: "workspace", workspace: silent.workspace }]];
      return stopped === null || own.length > 0 || isAnnounced(item) ? [] : [[item.id, { kind: "events", ...stopped }]];
    }));
  }

  /**
   * Gives the items in their order what would be left over: the windfall of each week that has one, and a part of combined
   * capacity as long as more than a part is left above the reserve. `going` has where it had begun, and there it goes on
   * until nothing is left.
   */
  #release(items: readonly ReadyItem[], all: readonly Working[], going: ReadonlySet<PoolId | "">): boolean {
    const { store, standing, canLaunch, isPresent, now: clock } = this.#parts;
    const [now, stands] = [clock(), standing()];
    const { combined, pools, claims } = stands;
    const { capacity, reserve, used } = combined;
    // What was used while Broam was stopped, or while Xolotl does not answer, is in none of this.
    if (!stands.isLimited || !isPresent() || capacity === null) return false;
    const part = (PART / 100) * capacity;
    const live = new Stand(combined, claims);
    const set = [...combined.budgets.keys()].reduce((sum, id) => sum + live.liveOf(id), 0);
    const sources = [
      ...[...combined.windfalls].flatMap(([id, { expiring, refill }]) => (pools.get(id)?.resetsAt == null ? [] : [{ pool: pools.get(id)!, over: expiring + refill, begins: NEARLY, most: Infinity }])),
      { pool: null, over: capacity * (1 - reserve / 100) - used - set, begins: part, most: part },
    ];
    let hasReleased = false;
    for (const { pool, over, begins, most } of sources) {
      if (over <= begins + NEARLY && !going.has(pool?.id ?? "")) continue;
      let room = this.open(stands).reduce((left, one) => (one.pool === (pool?.id ?? null) ? left - one.left : left), over);
      for (const { id: item, work, owner, providers } of items) {
        if (room < (LEAST / 100) * capacity) break;
        const releases = store.releases();
        const own = releases.filter((one) => one.item === item);
        if (owner === null || isDone(own, item) || retryAt(own, item, now) !== null || (pool !== null && !(providers?.includes(pool.limit.provider) ?? true)) || own.some((one) => one.endedAt === null && placeOf(one.limit) === (pool?.id ?? ""))) continue;
        const isWorking = all.some((worker) => isReleasedTo(this.#toOf({ id: item, work }, own), worker));
        if (!isWorking && !canLaunch()) continue;
        const amount = Math.min(most, room);
        store.addRelease({ item, work, limit: pool?.limit ?? null, amount, at: now, idleSince: now, ...launchOf({ id: item, work }, own), launches: !isWorking });
        room -= amount;
        hasReleased = true;
      }
    }
    return hasReleased;
  }

  /** What a start with a launch ID may begin, or `null` when nothing waits under it any more. */
  launch(id: string): Launch | null {
    const [releases, stands] = [this.releases(), this.#parts.standing()];
    const last = releases.findLast(({ launch }) => launch === id);
    if (last === undefined || last.hasBegun || last.isDone || releases.findLast(({ item }) => item === last.item)!.launch !== id) return null;
    const item = this.#parts.items().find((one) => one.id === last.item);
    if (item === undefined || item.owner === null) return null;
    const { work, owner, providers } = item;
    return { id, owner, providers, workflow: work.kind === "workflow" ? { workspace: work.workspace, name: work.workflow } : null, open: stands.releases.filter((one) => one.item === item.id && roomOf(stands, one) > NEARLY) };
  }

  /** What the workspaces are to begin. Nothing is, until it is known what runs already, which can have changed while Broam was stopped. */
  notices(): ReadyEvent[] {
    const releases = this.releases();
    if (releases.every(({ endedAt, launches }) => endedAt !== null || !launches) || !this.#parts.isCurrent() || this.#parts.working() === null) return [];
    const { combined: { paths, budgets } } = this.#parts.standing();
    const [items, open] = [new Map(this.#parts.items().map((one) => [one.id, one])), new Set(this.open(this.#parts.standing()).map(({ id }) => id))];
    return releases.flatMap(({ id, item, at, launch, launches, hasBegun }): ReadyEvent[] => {
      const found = items.get(item);
      if (!open.has(id) || !launches || hasBegun || found === undefined || found.owner === null) return [];
      const { work, owner, workspace } = found;
      return [{ id: noticeId({ id }), type: "broam.ready.released", at: new Date(at * 1000).toISOString().replace(".000Z", "Z"), "launch-id": launch, owner, budget: budgets.has(paths.get(owner) ?? owner) ? (paths.get(owner) ?? owner) : UNASSIGNED_BUDGET, item: work.kind === "owner" ? { kind: "owner" } : { kind: "workflow", workflow: work.workflow, workspace: workspace! } }];
    });
  }
}
