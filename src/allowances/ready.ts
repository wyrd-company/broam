import { NEARLY } from "../budgets/payments.ts";
import { roomIn, type Stands } from "../decisions/decisions.ts";
import type { ReadyEvent } from "../interface/gate-events.generated.ts";
import type { KnownProvider, Owner, ReadyItemId, ReadyWork } from "../interface/http-api.generated.ts";
import { HOUR, MINUTE, poolId, type Seconds } from "../pools/types.ts";
import type { Launch } from "../starts/types.ts";
import { READY, READY_ORDER, type Store } from "../store/store.ts";
import type { StoredRelease, TurnStore } from "../store/turn-store.ts";
import { isReleasedTo, openReleases, type OpenRelease } from "./releases.ts";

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

/** The ready work in its order. What nobody put in a place comes last, as it was added. */
export function readyItems(store: Pick<Store, "settings" | "workflows" | "workspaces">): ReadyItem[] {
  const settings = store.settings();
  const marks = [...settings].filter(([name]) => name.startsWith(READY("")));
  if (marks.length === 0) return [];
  const order = (settings.get(READY_ORDER) as readonly ReadyItemId[] | undefined) ?? [];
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

/** What a release gives at most, in percent of the pool, and what has to be left over before a series of them begins. */
const PART = 2;
/** Less than what a page shows is not given. */
const LEAST = 0.1;
/** After how long without a run of its work a release ends. */
const IDLE = 10 * MINUTE;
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
  readonly owner: Owner | null;
  readonly isRunning: boolean;
}

export interface Parts {
  readonly store: Pick<TurnStore, "transaction" | "releases" | "addRelease" | "followRelease" | "startsByLaunch">;
  readonly items: () => readonly ReadyItem[];
  readonly standing: () => Stands;
  /** The threads that run or are held in the workspaces that Broam reaches, or `null` while it does not know all of them. */
  readonly working: () => readonly Working[] | null;
  /** Whether what Broam knows is current. */
  readonly isCurrent: () => boolean;
  /** Whether anybody hears of a release that has to begin something. */
  readonly canLaunch: boolean;
  readonly now: () => Seconds;
}

/** Gives ready work what a pool would leave over, a part at a time, and has it begin once. */
export class Ready {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Every release that is kept, for what is counted and shown. */
  releases(): StoredRelease[] {
    return this.#parts.store.releases();
  }

  /** The releases that are open on the present periods. */
  open({ pools, released }: Pick<Stands, "pools" | "released">): OpenRelease[] {
    return openReleases(this.releases(), pools, released);
  }

  /** Ends releases and makes others, as what is known now says. Gives whether it did. It is called whenever that can have changed. */
  review(): boolean {
    const { store, items: read, isCurrent, working } = this.#parts;
    const items = read();
    if (!isCurrent() || (items.length === 0 && store.releases().every(({ endedAt }) => endedAt !== null))) return false;
    const all = working();
    if (all === null) return false;
    return store.transaction(() => {
      const hasEnded = this.#follow(all);
      return this.#release(items, all) || hasEnded;
    });
  }

  /** Writes down what became of each open release and of each workflow that was launched. */
  #follow(all: readonly Working[]): boolean {
    const { store, standing, now: clock } = this.#parts;
    const [now, { pools, released }, releases] = [clock(), standing(), store.releases()];
    let hasEnded = false;
    for (const one of releases) {
      const isLast = releases.findLast(({ item }) => item === one.item) === one;
      if (one.endedAt !== null && (one.isDone || !isLast || (one.work.kind === "owner" && one.hasBegun))) continue;
      const own = all.filter((worker) => isReleasedTo(one.to, worker));
      const isRunning = own.some((worker) => worker.isRunning);
      const hasBegun = one.hasBegun || store.startsByLaunch(one.launch).some(({ runId }) => runId !== null);
      const idleSince = isRunning ? null : (one.idleSince ?? now);
      const isIdle = idleSince !== null && now >= idleSince + IDLE;
      // It is spent, or its week is over.
      const isOver = openReleases([one], pools, released).length === 0;
      const next: StoredRelease = { ...one, hasRun: one.hasRun || (isRunning && one.endedAt === null), idleSince, hasBegun, endedAt: one.endedAt ?? (isIdle || isOver ? now : null), isDone: one.work.kind === "workflow" && hasBegun && isIdle && own.length === 0 };
      if (JSON.stringify(next) !== JSON.stringify(one)) store.followRelease(next);
      hasEnded ||= next.endedAt !== one.endedAt || next.isDone !== one.isDone;
    }
    return hasEnded;
  }

  /** Gives the items in their order a part of what each pool would leave over, until its forecast with that lands on its reserve. */
  #release(items: readonly ReadyItem[], all: readonly Working[]): boolean {
    const { store, standing, canLaunch, now: clock } = this.#parts;
    const [now, stands] = [clock(), standing()];
    if (!stands.isLimited) return false;
    let hasReleased = false;
    for (const { id: pool, limit, kind, resetsAt, reserveLeft, forecast } of stands.pools.values()) {
      if (kind !== "weekly" || resetsAt === null || reserveLeft === null || forecast === null) continue;
      const over = 100 - reserveLeft - forecast.pool.forecast;
      if (over <= PART + NEARLY) continue;
      let room = over - this.open(stands).reduce((sum, one) => (one.pool === pool ? sum + one.left : sum), 0);
      for (const { id: item, work, owner, providers } of items) {
        if (room < LEAST) break;
        const releases = store.releases();
        const own = releases.filter((one) => one.item === item);
        if (owner === null || isDone(own, item) || retryAt(own, item, now) !== null || !(providers?.includes(limit.provider) ?? true) || own.some((one) => one.endedAt === null && poolId(one.limit) === pool)) continue;
        const last = own.at(-1);
        const to = work.kind === "owner" ? { owner } : (last?.to ?? { roots: [] });
        const isWorking = all.some((worker) => isReleasedTo(to, worker));
        if (!isWorking && !canLaunch) continue;
        // A workflow is launched once. An owner's work is launched again once a run of the launch before has begun.
        const number = last === undefined ? 1 : last.launchNumber + (work.kind === "owner" && last.hasBegun ? 1 : 0);
        const amount = Math.min(PART, room);
        store.addRelease({ item, work, limit, amount, at: now, idleSince: now, launch: `launch-${item}-${number}`, launchNumber: number, launches: !isWorking });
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
    return { id, owner, providers, workflow: work.kind === "workflow" ? { workspace: work.workspace, name: work.workflow } : null, openPools: roomIn(stands, stands.releases.filter((one) => one.item === item.id)) };
  }

  /** What the workspaces are to begin. */
  notices(): ReadyEvent[] {
    const items = new Map(this.#parts.items().map((one) => [one.id, one]));
    return this.releases().flatMap(({ id, item, at, endedAt, launch, launches, hasBegun }): ReadyEvent[] => {
      const found = items.get(item);
      if (endedAt !== null || !launches || hasBegun || found === undefined || found.owner === null) return [];
      const { work, owner, workspace } = found;
      return [{ id: `ready:${id}`, type: "broam.ready.released", at: new Date(at * 1000).toISOString().replace(".000Z", "Z"), "launch-id": launch, owner, item: work.kind === "owner" ? { kind: "owner" } : { kind: "workflow", workflow: work.workflow, workspace: workspace! } }];
    });
  }
}
