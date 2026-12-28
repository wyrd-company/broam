import assert from "node:assert/strict";
import { test } from "node:test";

import { divisionView } from "../src/api/division.ts";
import { Budgets, COVERING, isSound, Refused, withEditedBudget, withNewBudget, withoutOne, withShares, type Budgeting, type There } from "../src/budgets/budgets.ts";
import { boundsOf, budgetFor, shareOf, UNASSIGNED } from "../src/budgets/division.ts";
import { Changes } from "../src/changes/changes.ts";
import { Standings } from "../src/decisions/standing.ts";
import type { ShareTarget, Source } from "../src/interface/http-api.generated.ts";
import { Labels, sourceKey } from "../src/labels/labels.ts";
import { measure, type Charge } from "../src/pools/measure.ts";
import { Pools } from "../src/pools/pools.ts";
import { DAY, HOUR, INTERVAL, MINUTE, poolId, WEEK, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import { Store, type Person } from "../src/store/store.ts";
import { whose } from "../src/workspaces/whose.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";

const END = MONDAY + 13 * DAY;
const LIMITS = [{ provider: "claude", account: "claude-1", window: "7d", length: WEEK }, { provider: "claude", account: "claude-1", window: "7d-fable", length: WEEK }] as const;
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
/** The threads with their projects and who started them. The last conversation belongs to none. */
const THREADS = [{ id: "a", project: "shop", parent: null }, { id: "b", project: "docs", parent: null }, { id: "c", project: "docs", parent: "a" }] as const;
const SESSIONS = ["a", "b", "c", "terminal"];
const SOURCES: readonly Source[] = [{ kind: "workspace", workspace: "box" }, { kind: "project", workspace: "box", project: "shop" }, { kind: "project", workspace: "box", project: "docs" }];
const OWNERS = ["shop", "shop/one", "shop/two", "docs", "docs/site"];
const TYPES = ["building", "review"];

type Random = () => number;

/** Thirteen days of two weekly limits of one account. The second is for one family of models, and its weeks begin at other times. */
function weeks(random: Random): ReadonlyMap<Limit, Told> {
  const usage = new Map<Seconds, Usage[]>();
  for (let start = MONDAY; start < END; start += INTERVAL) {
    usage.set(start, random() < 0.6 ? [] : SESSIONS.filter(() => random() < 0.4).map((session) => used(session, random(), { model: random() < 0.5 ? "claude-fable-5-2" : "claude-opus-5-6" })));
  }
  const outside = new Map([...usage.keys()].map((start) => [start, random() < 0.02 ? random() * 2 : 0]));
  const story = (first: Seconds, early: Seconds, takes: number, isOwn: (one: Usage) => boolean): Told => {
    const starts = [first];
    while (starts.at(-1)! < END) starts.push(early > starts.at(-1)! && early < starts.at(-1)! + WEEK ? early : starts.at(-1)! + WEEK);
    return told({ from: MONDAY, to: END, weeks: starts.map((start) => ({ start })), work: (start) => usage.get(start)!.filter(isOwn), outside: (start) => outside.get(start)!, takes: () => takes });
  };
  const at = (from: number, days: number): Seconds => Math.floor(MONDAY + (from + random() * days) * DAY);
  const all = story(at(-6, 5), at(2, 9), 14, () => true);
  const fable = story(at(-6, 5), at(2, 9), 7, ({ model }) => model === "claude-fable-5-2");
  // What went through the account is what its first limit has.
  return new Map<Limit, Told>([[LIMITS[0], all], [LIMITS[1], fable]]);
}

interface Event {
  readonly worker: string;
  /** `owner` and `type` are what a thread or one that started it said, and `covered` is the owner that a budget gives. */
  readonly part: "owner" | "type" | "covered";
  readonly at: Seconds;
  readonly value: string | null;
  /** Whether it holds for the whole week in which it happened. */
  readonly isWhole: boolean;
  readonly change: string | null;
}

/** What the test knows by itself of who was for what: a count of its own, to hold Broam's against. It goes through what happened from the beginning each time. */
class Count {
  readonly said = new Map<string, string | null>();
  /** The project that each thread is in now. */
  readonly projects = new Map<string, string>(THREADS.map(({ id, project }) => [id, project]));
  #events: Event[] = SESSIONS.map((worker) => ({ worker, part: "covered", at: 0, value: null, isWhole: false, change: null }));
  readonly #moved: { readonly worker: string; readonly pool: string; readonly from: Seconds; readonly until: Seconds; readonly part: string; readonly value: string | null }[] = [];

  #now(worker: string, part: Event["part"], covers: Budgeting["covers"]): string | null {
    const parent = THREADS.find(({ id }) => id === worker)?.parent ?? null;
    const own = this.said.get(`${worker} ${part}`) ?? (parent === null ? null : this.#now(parent, part, covers));
    if (own !== null || part !== "covered") return own;
    const sources: Source[] = [...(worker === "terminal" ? [] : [{ kind: "project", workspace: "box", project: this.projects.get(worker)! } as const]), SOURCES[0]!];
    return sources.map((source) => covers.get(sourceKey(source))).find((owner) => owner !== undefined) ?? null;
  }
  follow(at: Seconds, covers: Budgeting["covers"], change: string | null = null, isWhole = false): void {
    for (const worker of SESSIONS) for (const part of ["owner", "type", "covered"] as const) {
      const value = this.#now(worker, part, covers);
      const last = this.#events.findLast((one) => one.worker === worker && one.part === part);
      if (value !== (last?.value ?? null)) this.#events.push({ worker, part, at, value, isWhole: part === "covered" && isWhole, change: part === "covered" ? change : null });
    }
  }
  forget(change: string): void {
    this.#events = this.#events.filter((one) => one.change !== change);
  }
  move(worker: string, now: Seconds, covers: Budgeting["covers"], periods: ReadonlyMap<string, Seconds>): void {
    for (const part of ["owner", "type"] as const) {
      // What a thread never was for is still open, and its first label counts for it.
      if (this.#events.some((one) => one.worker === worker && one.part === part)) for (const [pool, from] of periods) this.#moved.push({ worker, pool, from, until: intervalOf(now), part, value: this.#now(worker, part, covers) });
    }
    const last = this.#events.findLast((one) => one.worker === worker && one.part === "covered")!;
    if (!last.isWhole && last.at > 0) this.#events.push({ ...last, at: now, isWhole: true });
  }
  /** Gives what a worker was for in an interval of a pool's week. `end` is when that was over, or `null`. */
  of(pool: string, worker: string, part: "owner" | "type", end: Seconds | null): (interval: Seconds) => string | null {
    const events = this.#events.filter((one) => one.worker === worker);
    const moves = this.#moved.filter((one) => one.worker === worker && one.part === part && one.pool === pool);
    const first = events.findIndex((one) => one.part === part);
    const isFirst = part === "type" || events.slice(0, first).every(({ part: which, value }) => which !== "covered" || value === null);
    return (interval) => {
      let said = first !== -1 && isFirst ? events[first]!.value : null;
      let covered: string | null = null;
      for (const event of events) {
        if (event.part === part && intervalOf(event.at) <= interval) said = event.value;
        const isIn = event.isWhole ? end === null || event.at < end : intervalOf(event.at) <= interval;
        if (event.part === "covered" && isIn) covered = event.value;
      }
      for (const move of moves) if (move.from <= interval && interval < move.until) said = move.value;
      return part === "owner" ? (said ?? covered) : said;
    };
  }
}
const intervalOf = (at: Seconds): Seconds => Math.floor(at / INTERVAL) * INTERVAL;

for (const seed of [1, 2]) {
  test(`whatever people change in random weeks, the budgets add up to the provider's figure and each has what was for it ${seed}`, async () => {
    let state = seed * 7919;
    const random: Random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
    let now = MONDAY + 3 * HOUR;
    const store = new Store(null);
    const budgets = new Budgets(store);
    const labels = new Labels(store, () => budgets.now().covers, () => now);
    const whoseOf = () => whose(store);
    const pools = new Pools(store, asXolotl(weeks(random), () => now), [], () => {
      const [history, find] = [labels.history(), whoseOf()];
      return (pool) => (charge) => history.changes(pool, find(charge));
    }, () => now);
    const standings = new Standings({ pools, budgets, labels, whoseOf });
    const changes = new Changes(store, () => isSound(budgets.now()), (change, action) => labels.follow(change, COVERING.includes(action)), () => now);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    store.saveThreads(THREADS.map((thread) => ({ ...thread, workspace: "box", title: thread.id, group: null, latestRun: "run", latestRunAt: now })));
    for (const { id } of THREADS) store.saveSessions("box", id, "run", [id]);
    labels.follow();

    const count = new Count();
    const there: There = { pools: new Map(LIMITS.map((limit) => [poolId(limit), limit.window])), sources: new Set(SOURCES.map(sourceKey)) };
    const undoable: string[] = [];
    const happened = new Map<string, number>();
    const someCovers = (): readonly Source[] => SOURCES.filter(() => random() < 0.3);
    const periods = (): Map<string, Seconds> => new Map(pools.latest.pools.flatMap(({ id, state }) => (state?.present ? [[id, Math.min(state.present.start, state.present.from)] as const] : [])));

    const changeOne = (step: number): void => {
      const before = budgets.now();
      const id = `change-${step}`;
      const has = [...before.division.budgets.keys()];
      const kind = oneOf(["share", "share", "add", "add", "edit", "remove", "label", "label", "move", "project", "undo", "undo"]);
      const make = (action: string, changed: () => Budgeting): void => {
        changes.make(id, action, PERSON, () => ({ settings: budgets.settingsFor(changed()) }));
        count.follow(now, budgets.now().covers, id, action !== "budget.remove");
        undoable.push(id);
      };
      try {
        if (kind === "share") {
          const target: ShareTarget = random() < 0.2 ? { kind: "reserve" } : random() < 0.2 ? { kind: "type-cap", "work-type": oneOf(TYPES) } : { kind: "budget", budget: oneOf([...has, "shop"]) };
          const pool = random() < 0.4 ? oneOf([...there.pools.keys()]) : null;
          const { least, most } = shareOf(before.division, target, pool) === null ? { least: 0, most: 100 } : boundsOf(before.division, target, pool);
          make("shares.save", () => withShares(before, [{ target, pool, share: pool !== null && random() < 0.3 ? null : least + random() * (most - least) }], there));
        } else if (kind === "add") {
          const owner = oneOf(OWNERS);
          const { least, most } = boundsOf(before.division, { kind: "budget", budget: owner }, null);
          make("budget.add", () => withNewBudget(before, { name: owner, owner, product: null, share: least + random() * 0.6 * (most - least), covers: someCovers() }, there));
        } else if (kind === "edit") make("budget.edit", () => withEditedBudget(before, oneOf([...has, "none"]), `Name ${step}`, someCovers(), there));
        else if (kind === "remove" && random() < 0.4) make("budget.remove", () => withoutOne(before, oneOf([...has, "none"])));
        else if (kind === "undo" && undoable.length > 0) {
          const undone = undoable.pop()!;
          changes.undo(id, undone, PERSON);
          count.forget(undone);
          count.follow(now, budgets.now().covers);
        } else if (kind === "project") {
          const thread = oneOf(THREADS);
          count.projects.set(thread.id, oneOf(["shop", "docs"]));
          store.saveThreads([{ ...thread, project: count.projects.get(thread.id)!, workspace: "box", title: thread.id, group: null, latestRun: "run", latestRunAt: now }]);
          labels.follow();
          count.follow(now, before.covers);
        } else if (kind === "label" || kind === "move") {
          const { id: thread } = oneOf(THREADS);
          const [owner, type] = [random() < 0.2 ? null : oneOf([...OWNERS, UNASSIGNED]), oneOf(TYPES)];
          store.transaction(() => {
            if (kind === "label") {
              labels.say("box", thread, random() < 0.7 ? { owner } : { "work-type": type }, PERSON);
              for (const { part, value } of store.labels().filter((one) => one.thread === thread)) count.said.set(`${thread} ${part === "owner" ? "owner" : "type"}`, value);
              if (!store.labels().some((one) => one.thread === thread && one.part === "owner")) count.said.delete(`${thread} owner`);
            }
            labels.follow();
            count.follow(now, before.covers);
            if (kind === "move") {
              labels.movePeriod("box", thread, periods());
              count.move(thread, now, before.covers, periods());
            }
          });
        } else return;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        happened.set("refused", (happened.get("refused") ?? 0) + 1);
        return;
      }
      happened.set(kind, (happened.get(kind) ?? 0) + 1);
    };

    /** What each budget or work type should have of a pool's charges, by the test's own count. */
    const expected = (pool: string, charges: readonly Charge[], part: "owner" | "type", end: Seconds | null = null): Map<string, number> => {
      const { division } = budgets.now();
      const sums = new Map<string, number>();
      const at = new Map(SESSIONS.map((session) => [session, count.of(pool, session, part, end)]));
      for (const { session, interval, percent } of charges) {
        const value = at.get(session!)!(interval);
        const who = part === "owner" ? budgetFor(division, value) : (value ?? "none");
        sums.set(who, (sums.get(who) ?? 0) + percent);
      }
      return sums;
    };
    /** Every interval by itself, from the whole record: what Broam keeps adds them up. */
    const measured = (): ReturnType<typeof measure>[] => LIMITS.map((limit) => measure(limit, LIMITS, [], { beginning: null, learned: null, readings: store.readingsOf(limit), usage: store.usageOf(limit, 0), through: store.state("intervals-to")! }, now));
    const check = (raws: readonly ReturnType<typeof measure>[], what: string): void => {
      standings.refresh();
      const { division, covers } = budgets.now();
      assert.ok(isSound({ division, covers }), what);
      const view = divisionView({ now, measured: pools.latest, corrections: [], standing: standings.now, covers });
      for (const [index, limit] of LIMITS.entries()) {
        const id = poolId(limit);
        const { used: percent, slices, types } = standings.now.pools.get(id)!;
        const { present, notDivided } = pools.latest.pools.find((pool) => pool.id === id)!.state!;
        const raw = raws[index]!;
        if (present !== null) {
          close([...slices.values()].reduce((sum, slice) => sum + slice.used, 0) + present.before + (present.outside ?? 0) + notDivided, percent!, 0.0001);
          const own = expected(id, raw.state.present!.charges, "owner");
          for (const [budget, slice] of slices) close(slice.used, own.get(budget) ?? 0, 0.0001);
          const byType = expected(id, raw.state.present!.charges, "type");
          for (const [type, { used: sum }] of types) close(sum, byType.get(type) ?? 0, 0.0001);
        }
        // What the page shows adds up as it is shown, and so do the shares.
        const shown = view.pools[index]!;
        const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
        assert.equal(tenths([...view.budgets.map((budget) => budget.pools[index]!.own.used), shown.outside ?? 0, shown["before-measuring"], shown["not-divided"]]), tenths([shown.used ?? 0]), what);
        assert.equal(tenths([...view.budgets.map((budget) => budget.pools[index]!.own.share), view.reserve.pools[index]!.share]), 1000, what);
        assert.equal(tenths([...view.budgets.map((budget) => budget["share-beside-epics"]), view.reserve.share]), 1000, what);

        // A settled period stays as it was, whatever each part of it was for.
        const [history, find] = [labels.history(), whoseOf()];
        for (const period of store.periodsOf(limit)) {
          const { charges } = raw.ended.find((one) => one.period.end === period.end)!.period;
          const kept = new Map<string, number>();
          for (const charge of period.charges) {
            const budget = budgetFor(division, history.at(id, find(charge), charge.interval, period.end).owner);
            kept.set(budget, (kept.get(budget) ?? 0) + charge.percent);
          }
          const own = expected(id, charges, "owner", period.end);
          assert.deepEqual([...kept.keys()].sort(), [...own.keys()].sort(), what);
          for (const [budget, sum] of kept) close(sum, own.get(budget)!, 0.0001);
        }
      }
    };

    for (let step = 0; now < END - DAY; step++) {
      now += Math.floor(2 * HOUR + random() * 8 * HOUR);
      await pools.read();
      pools.pass();
      const raws = measured();
      check(raws, `after a pass, step ${step}`);
      for (let one = 0; one < 3; one++) {
        changeOne(step * 10 + one);
        check(raws, `after a change, step ${step}`);
        now += Math.floor(random() * 4 * MINUTE);
      }
    }
    for (const kind of ["share", "add", "edit", "remove", "label", "move", "project", "undo", "refused"]) assert.ok(happened.has(kind), `${kind} never happened`);
    assert.ok(LIMITS.every((limit) => store.periodsOf(limit).length > 0), "a week was settled");
  });
}
