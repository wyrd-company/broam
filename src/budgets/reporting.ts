import type { BudgetId, BudgetUse, EpicReport, KnownProvider, Leaks, OldWeek, Report } from "../interface/http-api.generated.ts";
import { attributions, budgetsOfUse, threadsBySession, type Attributions } from "../labels/attribution.ts";
import { typeName } from "../labels/labels.ts";
import { fullNameOf, nameOf, providerName } from "../pools/limits.ts";
import { DAY, poolId, WEEK, type Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { SettledWeek, StoredBudget, StoredUse, WeekOfBudget, WeekPart } from "../store/books.ts";
import type { PrunedFor, Store } from "../store/store.ts";
import { living } from "./catalog.ts";
import { progressOf, type Progress } from "./progress.ts";
import { tenth } from "./tenths.ts";

// What capacity was used for, by weeks from Monday 00:00 UTC and for each epic over all of its weeks.

/** The Monday 00:00 UTC that a time is in the week of. 1970 began on a Thursday. */
export const weekOf = (at: Seconds): Seconds => Math.floor((at + 3 * DAY) / WEEK) * WEEK - 3 * DAY;

/** What only whoever measures the pools knows. */
export interface Capacities {
  /** What all provider weeks take together, on average from one time until another, in US dollars for seven days. `null` while nobody knows. */
  readonly capacity: (from: Seconds, to: Seconds) => number | null;
  /** What others borrowed of each budget in that time. */
  readonly lent: (from: Seconds, to: Seconds) => ReadonlyMap<BudgetId, number>;
}

/** What one thread used of one provider on one day. */
interface Use extends StoredUse {
  readonly day: Seconds;
  readonly budget: BudgetId;
  readonly thread: string | null;
}

interface Stand {
  readonly from: Seconds;
  readonly isFrozen: boolean;
  readonly capacity: number | null;
  /** What part of a week the time is, by which a share of a week's capacity counts in it. */
  readonly part: number;
  /** Those that used something or had a share, in the order of a page. */
  readonly budgets: readonly WeekOfBudget[];
  readonly parts: readonly WeekPart[];
}

const sumOf = <One>(all: readonly One[], of: (one: One) => number): number => all.reduce((sum, one) => sum + of(one), 0);

export interface ReportOptions {
  /** The first day, and the day after the last one, each at 00:00 UTC. */
  readonly from: Seconds;
  readonly to: Seconds;
  readonly now: Seconds;
}

type Reported = Pick<Store, "books" | "threadSessions" | "oldestInterval" | "lifetimeSpend" | "stoodIn" | "chargedIn">;

/** Works the report out from what the store has. Make another one after anything has changed. */
export class Reporting {
  readonly #store: Reported;
  readonly #by: Attributions;
  readonly #capacities: Capacities;
  readonly #budgets: readonly StoredBudget[];
  readonly #shares: ReadonlyMap<BudgetId, readonly (readonly { readonly at: Seconds; readonly share: number }[])[]>;

  constructor(store: Reported, capacities: Capacities, by: Attributions = attributions(store)) {
    this.#store = store;
    this.#by = by;
    this.#capacities = capacities;
    const all = store.books.budgets();
    const byId = new Map(all.map((one) => [one.id, one]));
    this.#budgets = all.filter(({ parent, status }) => parent === null && status !== "merged");
    // What a budget had that became a part of another was that one's from the beginning, because what it used is too.
    const histories = [...Map.groupBy(store.books.shares(), ({ budget }) => budget)].map(([id, history]) => {
      // The update from 0.2 wrote the first share down later than the budget began.
      history[0] = { ...history[0]!, at: id === UNASSIGNED_BUDGET ? -Infinity : Math.min(history[0]!.at, byId.get(id)!.createdAt) };
      return { id: living(id, (one) => byId.get(one))!.id, history };
    });
    this.#shares = new Map([...Map.groupBy(histories, ({ id }) => id)].map(([id, own]) => [id, own.map(({ history }) => history)]));
  }

  /** Everything that was used from a time on, each with the budget that it counts in. */
  #usesFrom(from: Seconds): Use[] {
    const whose = threadsBySession(this.#store);
    return this.#store.books.uses(from, this.#by.cuts).map((use) => {
      const { workspace, thread } = whose(use);
      // Between two of the times at which a budget was closed, all of a conversation counts in the same one.
      return { ...use, day: use.first - (use.first % DAY), budget: this.#by.of(workspace, thread, use.first).budget.id, workspace, thread };
    });
  }
  /** All of it, read once. */
  #uses: readonly Use[] | undefined;
  #usesIn = (from: Seconds, to: Seconds): readonly Use[] => (this.#uses ??= this.#usesFrom(0)).filter((one) => one.day >= from && one.day < to);

  /** The share of a budget, on average from one time until another. */
  #shareIn(id: BudgetId, from: Seconds, to: Seconds): number {
    return sumOf(this.#shares.get(id) ?? [], (history) => sumOf(history.map((one, index) => ({ ...one, until: history[index + 1]?.at ?? Infinity })), ({ at, until, share }) => (share * Math.max(0, Math.min(until, to) - Math.max(at, from))) / (to - from)));
  }

  /** How everybody stood in some time of one week, as far as it is over. */
  #stoodIn(from: Seconds, to: Seconds, now: Seconds, part = 1): Stand {
    const until = Math.max(from + 1, Math.min(to, now));
    const uses = this.#usesIn(from, to);
    const [capacity, lent] = [this.#capacities.capacity(from, until), this.#capacities.lent(from, to)];
    const byBudget = Map.groupBy(uses, ({ budget }) => budget);
    const budgets = this.#budgets.flatMap(({ id: budget, name, kind }): WeekOfBudget[] => {
      const own = byBudget.get(budget) ?? [];
      const [share, used] = [this.#shareIn(budget, from, until), sumOf(own, ({ usd }) => usd)];
      if (used === 0 && share === 0 && kind !== "system") return [];
      const allowance = capacity === null ? null : (share / 100) * capacity * part;
      const gave = lent.get(budget) ?? 0;
      return [{
        budget, name, kind, share, used, lent: gave,
        borrowed: allowance === null ? 0 : Math.max(0, used - sumOf(own, ({ paid }) => paid) - allowance),
        expired: allowance === null ? 0 : Math.max(0, allowance - used - gave),
        override: sumOf(own, ({ override }) => override),
      }];
    });
    const by = (dimension: WeekPart["dimension"], keyOf: (use: Use) => string | null): WeekPart[] =>
      [...Map.groupBy(uses, (use) => keyOf(use) ?? "")].map(([key, own]) => ({ dimension, key, used: sumOf(own, ({ usd }) => usd), unassigned: sumOf(own.filter(({ budget }) => budget === UNASSIGNED_BUDGET), ({ usd }) => usd), override: sumOf(own, ({ override }) => override) }));
    const parts = [...by("repo", ({ workspace, thread }) => this.#by.repo(workspace, thread)), ...by("provider", ({ provider }) => provider), ...by("work_type", ({ workspace, thread }) => this.#by.reportedType(workspace, thread))];
    return { from, isFrozen: false, capacity, part, budgets, parts };
  }

  /** The weeks that the store can still work out, from the one of its first interval. */
  #weeks(before: Seconds): Seconds[] {
    const oldest = this.#store.oldestInterval();
    const frozen = this.#store.books.frozenWeeks();
    const weeks: Seconds[] = [];
    for (let week = oldest === null ? Infinity : weekOf(oldest); week < before; week += WEEK) if (!frozen.has(week)) weeks.push(week);
    return weeks;
  }

  /** Works out again how everybody stood in every week that is not frozen, or only in those that began before a time. Call it after every change that reaches back. */
  refresh(now: Seconds, before: Seconds = now): void {
    const { books } = this.#store;
    books.transaction(() => {
      for (const week of this.#weeks(Math.min(before, now))) books.setWeek(week, this.#stoodIn(week, week + WEEK, now));
    });
  }

  /** A week as it is written down. A budget of then can have become a part of another since, and keeps its row in a week that is frozen. */
  #written(from: Seconds): Stand {
    const week = this.#store.books.week(from);
    const placeOf = ({ budget }: WeekOfBudget): number => this.#budgets.findIndex((one) => one.id === budget);
    return { ...week, from, part: 1, isFrozen: true, budgets: week.budgets.toSorted((one, other) => placeOf(one) - placeOf(other)) };
  }

  /** The weeks of some days, the newest first. One that is not frozen is worked out now, and only its days among these count. */
  #standsIn({ from, to, now }: ReportOptions): Stand[] {
    const stands: Stand[] = [];
    const open = new Set(this.#weeks(now));
    const written = this.#store.books.frozenWeeks();
    for (let week = weekOf(from); week < Math.min(to, now); week += WEEK) {
      if (written.has(week)) stands.push(this.#written(week));
      else if (open.has(week)) {
        const [first, last] = [Math.max(week, from), Math.min(week + WEEK, to)];
        // A week that goes on has all of its capacity, also where it is asked for until today.
        const end = last >= now ? week + WEEK : last;
        stands.push(this.#stoodIn(first, last, now, (end - first) / WEEK));
      }
    }
    return stands.reverse();
  }

  /** What each epic used in all, with how far it is. */
  epics(now: Seconds): ReadonlyMap<BudgetId, { readonly epic: StoredBudget; readonly spent: number; readonly spent7d: number; readonly activeDays: ReadonlySet<Seconds>; readonly progress: Progress }> {
    const before = this.#store.lifetimeSpend();
    const all = Map.groupBy(this.#usesIn(0, Infinity), ({ budget }) => budget);
    const recent = Map.groupBy(this.#usesFrom(now - WEEK), ({ budget }) => budget);
    const capacity = this.#capacities.capacity(now, now);
    return new Map(this.#budgets.filter(({ kind }) => kind === "epic").map((epic) => {
      const own = all.get(epic.id) ?? [];
      const [spent, spent7d] = [(before.get(epic.id) ?? 0) + sumOf(own, ({ usd }) => usd), sumOf(recent.get(epic.id) ?? [], ({ usd }) => usd)];
      const firstUse = own.length === 0 ? null : own.reduce((least, { first }) => Math.min(least, first), Infinity);
      const progress = progressOf({ isActive: epic.status === "active", createdAt: epic.createdAt, firstUse, estimate: epic.estimateUsd, spent, spent7d, tasksTotal: epic.tasksTotal, tasksDone: epic.tasksDone, share: epic.share, capacity }, now);
      return [epic.id, { epic, spent, spent7d, activeDays: new Set(own.filter(({ usd }) => usd > 0).map(({ day }) => day)), progress }];
    }));
  }

  /** What `Store.deleteBefore` asks for, so that what is deleted stays in the report: whose each use was, and every week for the last time. */
  pruning(now: Seconds): { readonly budgetOf: PrunedFor; readonly snapshot: (before: Seconds) => void } {
    return { budgetOf: budgetsOfUse(this.#store, this.#by), snapshot: (before) => this.refresh(now, before) };
  }

  report({ from, to, now }: ReportOptions): Omit<Report, "next"> {
    const stands = this.#standsIn({ from, to, now });
    const inOrder = [...this.#budgets.filter(({ kind }) => kind !== "epic").map(({ id }) => id)];
    const ongoing = Map.groupBy(stands.flatMap((stand) => stand.budgets.filter(({ kind }) => kind !== "epic").map((stood) => ({ stand, stood }))), ({ stood }) => stood.budget);
    const length = sumOf(stands, ({ part }) => part);
    return {
      at: time(now),
      from: day(from),
      to: day(to),
      weeks: stands.map((stand) => ({ "week-start": day(weekOf(stand.from)), frozen: stand.isFrozen, "capacity-usd": centsOrNull(stand.capacity), budgets: stand.budgets.map((stood) => useOf([{ stand, stood }], stand.part)) })),
      ongoing: [...ongoing.values()].toSorted((one, other) => inOrder.indexOf(one[0]!.stood.budget) - inOrder.indexOf(other[0]!.stood.budget)).map((own) => useOf(own, length)),
      epics: this.#epicReports({ from, to, now }, new Set(stands.flatMap(({ budgets }) => budgets.filter(({ used }) => used > 0).map(({ budget }) => budget)))),
      leakage: {
        repos: leaksOf(stands, "repo", (repo) => repo, "No repository"),
        providers: leaksOf(stands, "provider", (provider) => providerName(provider as KnownProvider) ?? provider, "No provider"),
        "work-types": leaksOf(stands, "work_type", typeName, "No work type"),
      },
      "old-weeks": oldWeeks(this.#store, from, to),
    };
  }

  #epicReports({ from, to, now }: ReportOptions, used: ReadonlySet<BudgetId>): EpicReport[] {
    return [...this.epics(now).values()]
      .filter(({ epic }) => used.has(epic.id) || (epic.closedAt !== null && epic.closedAt >= from && epic.closedAt < to))
      .toSorted((one, other) => Number(one.epic.status !== "active") - Number(other.epic.status !== "active"))
      .map(({ epic, spent, activeDays, progress }) => ({
        budget: { id: epic.id, name: epic.name },
        "estimate-usd": epic.estimateUsd,
        "spent-usd": cents(spent),
        "variance-usd": epic.estimateUsd === null ? null : cents(spent - epic.estimateUsd),
        "bet-status": progress.betStatus,
        "eta-days": progress.etaDays,
        "tasks-total": epic.tasksTotal,
        "tasks-done": epic.tasksDone ?? 0,
        "created-at": time(epic.createdAt),
        "closed-at": epic.closedAt === null ? null : time(epic.closedAt),
        "duration-days": tenth(Math.max(0, (epic.closedAt ?? now) - epic.createdAt) / DAY),
        "active-days": activeDays.size,
      }));
  }
}

const time = (at: Seconds): string => new Date(at * 1000).toISOString().replace(".000Z", "Z");
const day = (at: Seconds): string => time(at).slice(0, 10);
const cents = (usd: number): number => Math.round(usd * 100) / 100;
const centsOrNull = (usd: number | null): number | null => (usd === null ? null : cents(usd));

/** One budget in some weeks, as an answer has it. `length` is how many weeks they are, also those in which it had neither a share nor a use. */
function useOf(own: readonly { readonly stand: Stand; readonly stood: WeekOfBudget }[], length: number): BudgetUse {
  const { stood: { budget, name, kind } } = own[0]!;
  const isKnown = own.every(({ stand }) => stand.capacity !== null);
  const sum = (of: "used" | "lent" | "borrowed" | "expired" | "override"): number => cents(sumOf(own, ({ stood }) => stood[of]));
  return {
    budget: { id: budget, name },
    kind,
    "avg-share": tenth(sumOf(own, ({ stand, stood }) => stood.share * stand.part) / length),
    "allowance-usd": isKnown ? cents(sumOf(own, ({ stand, stood }) => (stood.share / 100) * stand.capacity! * stand.part)) : null,
    "used-usd": sum("used"),
    "lent-usd": sum("lent"),
    "borrowed-usd": sum("borrowed"),
    "expired-usd": isKnown ? sum("expired") : null,
    "override-usd": sum("override"),
  };
}

/** How many of each a report has. */
const MOST = 20;
function leaksOf(stands: readonly Stand[], of: WeekPart["dimension"], named: (key: string) => string, none: string): Leaks {
  return [...Map.groupBy(stands.flatMap(({ parts }) => parts.filter(({ dimension }) => dimension === of)), ({ key }) => key)]
    .map(([key, own]) => ({ key: key === "" ? null : key, name: key === "" ? none : named(key), "unassigned-usd": cents(sumOf(own, ({ unassigned }) => unassigned)), "override-usd": cents(sumOf(own, ({ override }) => override)) }))
    .filter((one) => one["unassigned-usd"] > 0 || one["override-usd"] > 0)
    .toSorted((one, other) => other["unassigned-usd"] + other["override-usd"] - one["unassigned-usd"] - one["override-usd"] || (one.name < other.name ? -1 : 1))
    .slice(0, MOST);
}

/** The weeks of single pools that 0.1 and 0.2 had settled, the newest first. Those that were settled after the update are none of them. */
function oldWeeks(store: Reported, from: Seconds, to: Seconds): OldWeek[] {
  const updated = store.books.budget(UNASSIGNED_BUDGET)!.createdAt;
  return store.books.settledWeeks(from, to, updated).map((week) => {
    const stood = store.stoodIn(week);
    return {
      pool: { id: poolId(week), provider: week.provider, name: nameOf(week), "full-name": fullNameOf(week) },
      "began-at": time(week.start),
      "ended-at": time(week.end),
      "used-pct": tenth(week.used),
      rows: stood.length > 0 ? stoodRows(stood) : ownerRows(store, week),
    };
  });
}
/** A product's row has its epics in it, as it had in 0.2. */
const stoodRows = (stood: ReturnType<Store["stoodIn"]>): OldWeek["rows"] =>
  stood.map(({ budget, name, product, used, share }) => {
    const inside = stood.filter((one) => one.product === budget);
    return { name, product: product === null ? null : (stood.find((one) => one.budget === product)?.name ?? product), "used-pct": tenth(used + sumOf(inside, (one) => one.used)), share: tenth(share + sumOf(inside, (one) => one.share)) };
  });
/** A week from before 0.2 has whom each charge was for, and not which budgets there were. */
function ownerRows(store: Reported, week: SettledWeek): OldWeek["rows"] {
  const used = new Map<string, number>();
  for (const { name, percent } of store.chargedIn(week, "owner")) {
    const owner = name ?? "unassigned";
    used.set(owner, (used.get(owner) ?? 0) + percent);
    const product = owner.split("/")[0]!;
    used.set(product, used.get(product) ?? 0);
  }
  const placeOf = (owner: string): string => (owner === "unassigned" ? "1" : `0${owner.replace("/", "\u0000")}`);
  return [...used].toSorted(([one], [other]) => (placeOf(one) < placeOf(other) ? -1 : 1)).map(([owner, percent]) => {
    const [product, epic] = owner.split("/") as [string, string?];
    const all = percent + (epic === undefined ? sumOf([...used].filter(([other]) => other.startsWith(`${owner}/`)), ([, one]) => one) : 0);
    return { name: owner === "unassigned" ? "Unassigned" : (epic ?? product), product: epic === undefined ? null : product, "used-pct": tenth(all), share: null };
  });
}
