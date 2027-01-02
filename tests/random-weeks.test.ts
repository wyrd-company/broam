import assert from "node:assert/strict";
import { test } from "node:test";

import { divisionView } from "../src/api/division.ts";
import { report } from "../src/api/report.ts";
import { isSound, Refused, withEditedBudget, withFinished, withNewBudget, withoutLimit, withoutOne, withShares, type Budgeting, type There } from "../src/budgets/budgets.ts";
import { boundsOf, budgetFor, shareOf, UNASSIGNED, type Target } from "../src/budgets/division.ts";
import { gateOf } from "../src/decisions/decisions.ts";
import type { Source } from "../src/interface/v0-2/http-api.generated.ts";
import { sourceKey } from "../src/labels/labels.ts";
import { measure, type Charge } from "../src/pools/measure.ts";
import { DAY, HOUR, INTERVAL, MINUTE, poolId, WEEK, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import { Store, type Person } from "../src/store/store.ts";
import { setOldLimit } from "./old-limits.ts";
import { asXolotl, close } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired } from "./wired.ts";

const END = MONDAY + 11 * DAY;
const LIMITS = [{ provider: "claude", account: "claude-1", window: "7d", length: WEEK }, { provider: "claude", account: "claude-1", window: "7d-fable", length: WEEK }] as const;
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
/** The threads with their projects and who started them. The last conversation belongs to none. */
const THREADS = [{ id: "a", project: "shop", parent: null }, { id: "b", project: "docs", parent: null }, { id: "c", project: "docs", parent: "a" }] as const;
const SESSIONS = ["a", "b", "c", "terminal"];
const PLACES: readonly Source[] = [{ kind: "workspace", workspace: "box" }, { kind: "project", workspace: "box", project: "shop" }, { kind: "project", workspace: "box", project: "docs" }];
const TYPES = ["building", "review"];
const KINDS: readonly Source[] = TYPES.map((type) => ({ kind: "work-type", "work-type": type }));
const SOURCES = [...PLACES, ...KINDS];
const OWNERS = ["shop", "shop/one", "shop/two", "docs", "docs/site"];

type Random = () => number;

/** Eleven days of two weekly limits of one account. The second is for one family of models, and its weeks begin at other times. */
function weeks(random: Random): ReadonlyMap<Limit, Told> {
  const at = (from: number, days: number): Seconds => Math.floor(MONDAY + (from + random() * days) * DAY);
  /** When its weeks begin, one of them ahead of its date. */
  const startsOf = (first: Seconds, early: Seconds): Seconds[] => {
    const starts = [first];
    while (starts.at(-1)! < END) starts.push(early > starts.at(-1)! && early < starts.at(-1)! + WEEK ? early : starts.at(-1)! + WEEK);
    return starts;
  };
  const [all, fable] = [startsOf(at(-6, 5), at(2, 9)), startsOf(at(-6, 5), at(2, 9))];
  const usage = new Map<Seconds, Usage[]>();
  for (let start = MONDAY; start < END; start += INTERVAL) {
    // Everybody works while a week ends, because that interval is still the old week's.
    const isEnd = [...all, ...fable].some((reset) => start <= reset && reset < start + INTERVAL);
    usage.set(start, isEnd ? SESSIONS.map((session) => used(session, 1, { model: "claude-fable-5-2" })) : random() < 0.6 ? [] : SESSIONS.filter(() => random() < 0.4).map((session) => used(session, random(), { model: random() < 0.5 ? "claude-fable-5-2" : "claude-opus-5-6" })));
  }
  const outside = new Map([...usage.keys()].map((start) => [start, random() < 0.02 ? random() * 2 : 0]));
  const story = (starts: readonly Seconds[], takes: number, isOwn: (one: Usage) => boolean): Told => told({ from: MONDAY, to: END, weeks: starts.map((start) => ({ start })), work: (start) => usage.get(start)!.filter(isOwn), outside: (start) => outside.get(start)!, takes: () => takes });
  // What went through the account is what its first limit has.
  return new Map<Limit, Told>([[LIMITS[0], story(all, 14, () => true)], [LIMITS[1], story(fable, 7, ({ model }) => model === "claude-fable-5-2")]]);
}

type Event = { readonly at: Seconds } & (
  | { readonly kind: "said"; readonly thread: string; readonly part: "owner" | "type"; readonly value: string | null }
  | { readonly kind: "project"; readonly thread: string; readonly project: string }
  | { readonly kind: "covered"; readonly source: string; readonly budget: string | null; readonly isWhole: boolean; readonly change: string | null }
  | { readonly kind: "moved"; readonly thread: string }
);
const intervalOf = (at: Seconds): Seconds => Math.floor(at / INTERVAL) * INTERVAL;
const parentOf = (thread: string): string | null => THREADS.find(({ id }) => id === thread)?.parent ?? null;

/** What the test knows by itself of who was for what: a count of its own, to hold Broam's against. It plays everything that happened again for each question. */
class Count {
  #events: Event[] = [];
  readonly #known = new Map<string, string | null>();
  /** Whether what was charged before a share went to Unassigned stayed there although a budget covers its type. */
  hasStayed = false;
  /** When owners got a budget, and when one went, each until that is undone. */
  #budgets: { readonly owner: string; readonly endedAt: Seconds | null; readonly change: string }[] = [];

  /** Notes that an owner got a budget, or that its share went back to Unassigned. */
  budget(owner: string, endedAt: Seconds | null, change: string): void {
    this.#budgets.push({ owner, endedAt, change });
  }
  /** The budget that work falls in: the owner's, its product's, or the one for its type. What was charged before a share went to Unassigned stays there. */
  budgetOf(has: Budgeting, owner: string | null, type: string | null, interval = Infinity): string {
    if (owner === null || owner === UNASSIGNED) return UNASSIGNED;
    const line = owner.includes("/") ? [owner, owner.split("/")[0]!] : [owner];
    const own = line.find((one) => has.division.budgets.has(one));
    if (own !== undefined) return own;
    const isBefore = line.some((one) => interval < intervalOf(this.#budgets.findLast((last) => last.owner === one)?.endedAt ?? -Infinity));
    const ofType = type === null ? UNASSIGNED : (has.covers.get(sourceKey({ kind: "work-type", "work-type": type })) ?? UNASSIGNED);
    if (isBefore && ofType !== UNASSIGNED) this.hasStayed = true;
    return isBefore ? UNASSIGNED : ofType;
  }

  add(event: Event): void {
    this.#events.push(event);
    this.#known.clear();
  }
  /** Notes where T3 Code has a thread, when that is somewhere else than before. */
  place(at: Seconds, thread: string, project: string): void {
    const last = this.#events.findLast((event) => event.kind === "project" && event.thread === thread) as { readonly project: string } | undefined;
    if ((last?.project ?? THREADS.find(({ id }) => id === thread)!.project) !== project) this.add({ at, kind: "project", thread, project });
  }
  /** Notes what a change of a person made of what covers each source. */
  cover(at: Seconds, covers: Budgeting["covers"], change: string | null, isWhole: boolean): void {
    for (const source of SOURCES.map(sourceKey)) if ((this.#covers(Infinity, Infinity).get(source) ?? null) !== (covers.get(source) ?? null)) this.add({ at, kind: "covered", source, budget: covers.get(source) ?? null, isWhole, change });
  }
  forget(change: string): void {
    this.#events = this.#events.filter((event) => event.kind !== "covered" || event.change !== change);
    this.#budgets = this.#budgets.filter((one) => one.change !== change);
    this.#known.clear();
  }

  /** What covers each source by the first `known` events, and by those of the week that hold for all of it. */
  #covers(known: number, end: Seconds): Map<string, string | null> {
    const covers = new Map<string, string | null>();
    this.#events.forEach((event, index) => event.kind === "covered" && event.at < end && (event.isWhole || index < known) && covers.set(event.source, event.budget));
    return covers;
  }
  #coverOf(thread: string, known: number, covers: ReadonlyMap<string, string | null>, typeOf: (thread: string) => string | null): string | null {
    const parent = parentOf(thread);
    const inherited = parent === null ? null : this.#coverOf(parent, known, covers, typeOf);
    if (inherited !== null) return inherited;
    const type = typeOf(thread);
    const ofType = type === null ? null : (covers.get(sourceKey({ kind: "work-type", "work-type": type })) ?? null);
    if (ofType !== null) return ofType;
    let project = THREADS.find(({ id }) => id === thread)?.project as string | undefined;
    this.#events.forEach((event, index) => { if (event.kind === "project" && event.thread === thread && index < known) project = event.project; });
    return (project === undefined ? null : covers.get(sourceKey({ kind: "project", workspace: "box", project }))) ?? covers.get(sourceKey(SOURCES[0]!)) ?? null;
  }
  #lastSaid(thread: string, part: string, known: number): string | null {
    let said: string | null = null;
    this.#events.forEach((event, index) => { if (event.kind === "said" && event.thread === thread && event.part === part && index < known) said = event.value; });
    const parent = parentOf(thread);
    return said ?? (parent === null ? null : this.#lastSaid(parent, part, known));
  }
  #saidOf(thread: string, part: string, known: number, there: number): string | null {
    const first = this.#events.findIndex((event) => event.kind === "said" && event.thread === thread && event.part === part && event.value !== null);
    const isOwn = first !== -1 && first < known;
    let said = isOwn ? this.#events.filter((event, index) => index < known && event.kind === "said" && event.thread === thread && event.part === part).map((event) => (event as { value: string | null }).value).at(-1)! : null;
    if (first >= known && first < there && this.#isFirst(thread, part, first)) said = (this.#events[first] as { value: string | null }).value;
    const parent = parentOf(thread);
    return said ?? (parent === null ? null : this.#saidOf(parent, part, known, there));
  }
  /** The first label counts for what was before it when the thread was for nothing at any time until then. */
  #isFirst(thread: string, part: string, first: number): boolean {
    const wasFor = (then: number): string | null => this.#lastSaid(thread, part, then) ?? (part === "owner" ? this.#coverOf(thread, then, this.#coversThen(then), (of) => this.#lastSaid(of, "type", then)) : null);
    return this.#known.getOrInsertComputed(`first ${thread} ${part}`, () => String(Array.from({ length: first + 1 }, (_, then) => wasFor(then)).every((was) => was === null))) === "true";
  }
  /** Whether a thread that a change covers, or one that started it, was labelled or moved after the change. */
  isTouchedSince(change: string): boolean {
    const since = this.#events.findIndex((event) => event.kind === "covered" && event.change === change);
    const sources = this.#events.flatMap((event) => (event.kind === "covered" && event.change === change ? [event.source] : []));
    return since !== -1 && THREADS.some(({ id }) => {
      const [line, places] = [[id, parentOf(id)], new Set<string>([sourceKey(SOURCES[0]!)])];
      for (const { id: of, project } of THREADS) if (line.includes(of)) places.add(sourceKey({ kind: "project", workspace: "box", project }));
      for (const event of this.#events) if (event.kind === "project" && line.includes(event.thread)) places.add(sourceKey({ kind: "project", workspace: "box", project: event.project }));
      for (const event of this.#events) if (event.kind === "said" && event.part === "type" && event.value !== null && line.includes(event.thread)) places.add(sourceKey({ kind: "work-type", "work-type": event.value }));
      return sources.some((source) => places.has(source)) && this.#events.some((event, index) => index > since && event.kind !== "covered" && line.includes(event.thread));
    });
  }
  #coversThen(known: number): Map<string, string | null> {
    return new Map(this.#events.slice(0, known).flatMap((event) => (event.kind === "covered" ? [[event.source, event.budget] as const] : [])));
  }

  /** Gives what a worker was for in an interval of a week. `end` is when that was over, or `null`. */
  of(worker: string, part: "owner" | "type", end: Seconds | null): (interval: Seconds) => string | null {
    const until = end ?? Infinity;
    /** How many of the events there were when the week ended. */
    const there = this.#events.filter(({ at }) => at < until).length;
    const move = this.#events.findLastIndex((event) => event.kind === "moved" && event.thread === worker && event.at < until);
    const starts = this.#events.map(({ at }) => intervalOf(at));
    return (interval) => {
      const known = Math.max(Math.min(starts.findLastIndex((start) => start <= interval) + 1, there), move);
      return this.#known.getOrInsertComputed(`${worker} ${part} ${end} ${known}`, () => this.#saidOf(worker, part, known, there) ?? (part === "owner" ? this.#coverOf(worker, known, this.#covers(known, until), (of) => this.#saidOf(of, "type", known, there)) : null));
    };
  }
}

// In both of these every kind of change and both of the rarer refusals happen.
const ASKED = process.env["SEEDS"]?.split(",").map(Number);
for (const [seed, isFinishing] of ASKED?.map((seed) => [seed, seed % 2 === 0] as const) ?? ([[73, false], [85, false], [70, true]] as const)) {
  test(`whatever people change in random weeks, the budgets add up to the provider's figure and each has what was for it${isFinishing ? ", also when epics end" : ""} ${seed}`, async () => {
    let state = seed * 7919;
    const random: Random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
    let now = MONDAY + 3 * HOUR;
    const store = new Store(null);
    const { budgets, labels, pools, standings, changes } = wired(store, asXolotl(weeks(random), () => now), () => now);
    store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    store.saveThreads(THREADS.map((thread) => ({ ...thread, workspace: "box", title: thread.id, group: null, latestRun: "run", latestRunAt: now })));
    for (const { id } of THREADS) store.saveSessions("box", id, "run", [id], now);
    labels.follow();
    // Broam 0.1 had a limit for each type of work.
    setOldLimit(store, now, "building", 30);
    setOldLimit(store, now, "review", 10, poolId(LIMITS[1]));

    const count = new Count();
    const there: There = { pools: new Map(LIMITS.map((limit) => [poolId(limit), limit.window])), sources: new Set(PLACES.map(sourceKey)) };
    const undoable: { readonly id: string; readonly at: Seconds; readonly finish?: { readonly revises: boolean } }[] = [];
    const saved: { readonly id: string; readonly action: string; readonly revision: number; readonly answer: unknown }[] = [];
    let expectedRevision = store.divisionRevision();
    let raws: ReturnType<typeof measured> = [];
    /** Why an undo has to be refused, by the test's own count, or `null` when only something newer or its shares can stand in its way. */
    const refusalOf = ({ id, at, finish }: (typeof undoable)[number]): string | null => {
      if (finish !== undefined) return null;
      if (at < now - 10 * MINUTE) return "The ten minutes in which this can be put back are over.";
      const ends = raws.flatMap(({ ended, state }) => [...ended.map(({ period }) => period.end!), ...(state.present === null ? [] : [state.present.resetsAt])]);
      if (ends.some((end) => at < end && end <= now)) return "A week in which this was changed is over.";
      return count.isTouchedSince(id) ? "A thread that this covers was labelled or moved since." : null;
    };
    const happened = new Map<string, number>();
    /** Places or types of work, and now and then a mixture, which is refused. */
    const someCovers = (): readonly Source[] => {
      const which = random();
      return (which < 0.1 ? SOURCES : which < 0.5 ? KINDS : PLACES).filter(() => random() < 0.4);
    };

    let revState = seed * 104729;
    const revRandom: Random = () => (revState = (revState * 48271) % 2147483647) / 2147483647;

    const changeOne = (step: number): void => {
      const before = budgets.now();
      const id = `change-${step}`;
      const has = [...before.division.budgets.keys()];
      const kind = oneOf(["share", "share", "add", "add", "edit", "remove", "label", "label", "move", "project", "undo", "undo", "end a limit", ...(isFinishing ? ["finish", "finish", "undo"] : [])]);
      const make = (action: string, changed: () => Budgeting): void => {
        const usedRevision = expectedRevision;
        const answer = changes.make(id, action, PERSON, () => ({ settings: budgets.settingsFor(changed()), setsLimit: action !== "budget.edit" }), usedRevision);
        expectedRevision += 1;
        saved.push({ id, action, revision: usedRevision, answer });
        count.cover(now, budgets.now().covers, id, action !== "budget.remove");
        undoable.push({ id, at: now });
      };
      // Exercise stale-revision refusal and repeated-ID-with-old-revision alongside the random week without perturbing the main PRNG stream.
      if (expectedRevision > 0 && revRandom() < 0.15) {
        const staleRevision = Math.floor(revRandom() * expectedRevision);
        assert.throws(
          () => changes.make(`stale-${step}`, "shares.save", PERSON, () => ({ settings: budgets.settingsFor(withShares(before, [{ target: { kind: "reserve" }, pool: null, share: 10 }], there)), setsLimit: true }), staleRevision),
          (error: unknown) => error instanceof Refused && error.refusal.code === "division-changed",
        );
        assert.equal(store.divisionRevision(), expectedRevision, "stale save must not raise revision");
        assert.deepEqual(budgets.now(), before, "stale save must change nothing");
        happened.set("stale", (happened.get("stale") ?? 0) + 1);
      }
      const olderSaved = saved.filter(({ revision }) => revision < expectedRevision);
      if (olderSaved.length > 0 && revRandom() < 0.15) {
        const older = olderSaved[Math.floor(revRandom() * olderSaved.length)]!;
        const repeated = changes.make(older.id, older.action, PERSON, () => assert.fail("known change-id must not run work again"), older.revision);
        assert.deepEqual(repeated, older.answer);
        assert.equal(store.divisionRevision(), expectedRevision, "repeated press must not raise revision");
        happened.set("repeat", (happened.get("repeat") ?? 0) + 1);
      }
      try {
        if (kind === "share") {
          const target: Target = random() < 0.2 ? { kind: "reserve" } : { kind: "budget", budget: oneOf([...has, "shop"]) };
          const pool = random() < 0.4 ? oneOf([...there.pools.keys()]) : null;
          const { least, most } = shareOf(before.division, target, pool) === null ? { least: 0, most: 100 } : boundsOf(before.division, target, pool);
          make("shares.save", () => withShares(before, [{ target, pool, share: pool !== null && random() < 0.3 ? null : least + random() * (most - least) }], there));
        } else if (kind === "add") {
          const owner = oneOf(OWNERS);
          const { least, most } = boundsOf(before.division, { kind: "budget", budget: owner }, null);
          make("budget.add", () => withNewBudget(before, { name: owner, owner, product: null, share: least + random() * 0.6 * (most - least), covers: someCovers() }, there));
          count.budget(owner, null, id);
        } else if (kind === "edit") make("budget.edit", () => withEditedBudget(before, oneOf([...has, "none"]), `Name ${step}`, someCovers(), there));
        else if (kind === "remove" && random() < 0.4) {
          const gone = oneOf([...has, "none"]);
          make("budget.remove", () => withoutOne(before, gone, now));
          if (!before.division.budgets.has(gone.split("/")[0]!) || !gone.includes("/")) count.budget(gone, now, id);
        } else if (kind === "end a limit") {
          const type = oneOf(TYPES);
          make("limit.end", () => withoutLimit(before, type));
          assert.equal(budgets.now().division.caps.has(type), false);
        }
        else if (kind === "finish") {
          const epic = oneOf(OWNERS.filter((owner) => owner.includes("/")));
          if (before.division.finished.has(epic)) return;
          const revises = before.division.budgets.has(epic);
          changes.make(id, "epic.finish", null, () => {
            store.addFinish({ change: id, epic, name: epic, returned: null, report: null });
            return { settings: budgets.settingsFor(withFinished(before, epic, now)), revises, undoUntil: now + 14 * DAY };
          });
          if (revises) expectedRevision += 1;
          if (revises && !before.division.budgets.has(epic.split("/")[0]!)) count.budget(epic, now, id);
          undoable.push({ id, at: now, finish: { revises } });
        } else if (kind === "undo" && undoable.length > 0) {
          // Mostly one that can still be undone.
          if (undoable.at(-1)!.at < now - 10 * MINUTE && random() < 0.8) return;
          const [undone] = undoable.splice(random() < 0.7 ? -1 : -2, 1) as [(typeof undoable)[number]];
          const why = refusalOf(undone);
          try {
            changes.undo(id, undone.id, PERSON);
          } catch (error) {
            const { message } = error as Error;
            const others = [undone.finish === undefined ? "Something newer changed the same." : "This epic was opened again since.", "It does not fit any more. Something newer took what it would need."];
            const isBoth = why === null && /^\w+ cannot have its old limit beside the budget .+, which covers it\. Undo the newer change first\.$/u.test(message);
            if (isBoth) happened.set("a limit that cannot come back beside a budget", 1);
            assert.ok(error instanceof Refused && (why === null ? others.includes(message) || isBoth : message === why), `${message}, and not ${why}`);
            assert.equal(store.divisionRevision(), expectedRevision, "refused undo must not raise revision");
            happened.set(message, (happened.get(message) ?? 0) + 1);
            throw error;
          }
          assert.equal(why, null, "it had to be refused");
          if (undone.finish?.revises !== false) expectedRevision += 1;
          if (undone.finish !== undefined) happened.set("put back", (happened.get("put back") ?? 0) + 1);
          count.forget(undone.id);
        } else if (kind === "project") {
          const [thread, project] = [oneOf(THREADS), oneOf(["shop", "docs"])];
          store.saveThreads([{ ...thread, project, workspace: "box", title: thread.id, group: null, latestRun: "run", latestRunAt: now }]);
          labels.follow();
          count.place(now, thread.id, project);
        } else if (kind === "label" || kind === "move") {
          const { id: thread } = oneOf(THREADS);
          const said = random() < 0.5 ? ({ part: "owner", value: random() < 0.2 ? null : oneOf([...OWNERS, UNASSIGNED]) } as const) : ({ part: "type", value: oneOf(TYPES) } as const);
          if (kind === "label" || random() < 0.5) {
            labels.say("box", thread, said.part === "owner" ? { owner: said.value } : { "work-type": said.value }, PERSON);
            count.add({ at: now, kind: "said", thread, ...said });
          }
          if (kind === "move") {
            labels.movePeriod("box", thread, PERSON);
            count.add({ at: now, kind: "moved", thread });
          }
        } else return;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        for (const what of ["refused", error.refusal.code]) happened.set(what, (happened.get(what) ?? 0) + 1);
        return;
      }
      happened.set(kind, (happened.get(kind) ?? 0) + 1);
    };

    /** What each budget or work type should have of a pool's charges, by the test's own count. */
    const expected = (charges: readonly Charge[], part: "owner" | "type", end: Seconds | null = null, isSettling = end === null): Map<string, number> => {
      const has = budgets.now();
      const sums = new Map<string, number>();
      const at = new Map(SESSIONS.map((session) => [session, [count.of(session, "owner", end), count.of(session, "type", end)] as const]));
      for (const { session, interval, percent } of charges) {
        const [owner, type] = at.get(session!)!.map((of) => of(interval)) as [string | null, string | null];
        // Once it is settled, a week has only the owner and the type of each charge, so it is read by those alone.
        const who = part === "type" ? (type ?? "none") : count.budgetOf(has, owner, type, isSettling ? interval : undefined);
        sums.set(who, (sums.get(who) ?? 0) + percent);
      }
      return sums;
    };
    /** Each finished week as each view first showed it. */
    const reported = new Map<string, string>();
    /** Each view of a finished week adds up to what the provider said, and nothing that happens later changes it. */
    const checkReports = (what: string): void => {
      for (const pool of standings.now.measured.pools) for (const by of ["budgets", "work-types", "people"] as const) {
        const { pools: [view] } = report({ now, caller: "", xolotlSilentSince: null, pools: [pool], corrections: [], store }, by, undefined);
        for (const week of view!.weeks) {
          const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
          assert.equal(tenths([...week.rows.filter(({ product }) => product === null).map((row) => row.used), week.elsewhere ?? 0, week["before-measuring"]]), tenths([week.used]), what);
          if (by === "budgets") {
            const outer = week.rows.filter(({ product }) => product === null);
            assert.equal(tenths([...outer.map((row) => row.share!), week.reserve!.share]), 1000, what);
            assert.ok(tenths(outer.map((row) => row.lent!)) <= tenths(outer.map((row) => row.borrowed!)) + outer.length, what);
            for (const row of outer) assert.ok(row.expired! <= row.share! && row.extra! <= row.used, what);
          }
          const key = `${pool.id} ${by} ${week["ended-at"]}`;
          assert.equal(reported.getOrInsertComputed(key, () => JSON.stringify(week)), JSON.stringify(week), what);
        }
      }
    };
    /** What was written down of each budget as its week was settled is what it had then. A budget that went in that week left its charges where its share went. */
    const settled = new Set<string>();
    const checkSettled = (raws: readonly ReturnType<typeof measure>[] | null): void => {
      for (const [index, limit] of LIMITS.entries()) for (const period of store.periodsOf(limit)) {
        const key = `${poolId(limit)} ${period.end}`;
        if (settled.has(key)) continue;
        settled.add(key);
        if (raws === null) continue;
        const own = expected(raws[index]!.ended.find((one) => one.period.end === period.end)!.period.charges, "owner", period.end, true);
        for (const { budget, used: sum } of store.stoodIn({ ...limit, end: period.end! })) {
          close(sum, own.get(budget) ?? 0, 0.0001);
          if (sum > 0 && KINDS.some((kind) => budgets.now().covers.get(sourceKey(kind)) === budget)) happened.set("a finished week has a budget for a type", 1);
        }
        happened.set("a week was compared", 1);
      }
    };
    /** Every interval by itself, from the whole record: what Broam keeps adds them up. */
    const measured = (): ReturnType<typeof measure>[] => {
      const usage = store.usageOf(LIMITS[0], 0);
      return LIMITS.map((limit) => measure(limit, LIMITS, [], { beginning: null, learned: null, readings: store.readingsOf(limit), usage, through: store.state("intervals-to")! }, now));
    };
    const check = (raws: readonly ReturnType<typeof measure>[], what: string): void => {
      standings.refresh();
      const { division, covers } = budgets.now();
      assert.ok(isSound({ division, covers }), what);
      assert.equal(store.divisionRevision(), expectedRevision, what);
      checkReports(what);
      const view = divisionView({ now, corrections: [], standing: standings.now, covers, revision: store.divisionRevision() });
      assert.equal(view.revision, expectedRevision, what);
      for (const [index, limit] of LIMITS.entries()) {
        const id = poolId(limit);
        const { used: percent, slices, types } = standings.now.pools.get(id)!;
        const { present, notDivided } = standings.now.measured.pools.find((pool) => pool.id === id)!.state!;
        for (const budget of slices.keys()) assert.ok(Date.parse(gateOf(standings.now, budget, id).reopens?.at ?? "2100-01-01") / 1000 > now, "no gate reopens in the past");
        const raw = raws[index]!;
        if (present !== null) {
          close([...slices.values()].reduce((sum, slice) => sum + slice.used, 0) + present.before + (present.outside ?? 0) + notDivided, percent!, 0.0001);
          const own = expected(raw.state.present!.charges, "owner");
          for (const [budget, slice] of slices) close(slice.used, own.get(budget) ?? 0, 0.0001);
          for (const [type, budget] of division.types) {
            if ((own.get(budget) ?? 0) > 0) happened.set("a type was paid for", 1);
            assert.equal(division.caps.has(type), false, "a type with a budget has no limit");
          }
          const byType = expected(raw.state.present!.charges, "type");
          for (const [type, { used: sum }] of types) close(sum, byType.get(type) ?? 0, 0.0001);
        }
        // What the page shows adds up as it is shown, and so do the shares.
        const shown = view.pools[index]!;
        const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
        assert.equal(tenths([...view.budgets.map((budget) => budget.pools[index]!.own.used), shown.outside ?? 0, shown["before-measuring"], shown["not-divided"]]), tenths([shown.used ?? 0]), what);
        assert.equal(tenths([...view.budgets.map((budget) => budget.pools[index]!.own.share), view.reserve.pools[index]!.share]), 1000, what);
        assert.equal(tenths([...view.budgets.map((budget) => budget["share-beside-epics"]), view.reserve.share]), 1000, what);

        // A settled period stays as it was, whatever each part of it was for.
        for (const period of store.periodsOf(limit)) {
          const { charges } = raw.ended.find((one) => one.period.end === period.end)!.period;
          const kept = new Map<string, number>();
          for (const charge of period.charges) {
            const budget = budgetFor(division, charge);
            kept.set(budget, (kept.get(budget) ?? 0) + charge.percent);
          }
          const own = expected(charges, "owner", period.end);
          assert.deepEqual([...kept.keys()].sort(), [...own.keys()].sort(), what);
          for (const [budget, sum] of kept) close(sum, own.get(budget)!, 0.0001);
        }
      }
    };

    for (let step = 0; now < END - DAY; step++) {
      const last = now;
      now += Math.floor(2 * HOUR + random() * 8 * HOUR);
      // Some changes are made in the minutes around a reset.
      const reset = Math.min(...raws.flatMap(({ state }) => (state.present === null || state.present.resetsAt < now - 10 * HOUR ? [] : [state.present.resetsAt])));
      const isNear = reset < now + 6 * HOUR && random() < 0.8;
      if (isNear) now = Math.max(reset - Math.floor(random() * 5 * MINUTE), last);
      await pools.read();
      pools.pass();
      raws = measured();
      checkSettled(raws);
      check(raws, `after a pass, step ${step}`);
      for (let one = 0; one < (isNear ? 20 : 5); one++) {
        const before = pools.latest;
        changeOne(step * 100 + one);
        // An undo looks at the pools again, and a week can have ended since the pass.
        if (pools.latest !== before) raws = measured();
        // What an undo settled went by what was so before it.
        checkSettled(null);
        check(raws, `after a change, step ${step}`);
        now += Math.floor(random() * MINUTE);
      }
    }
    if (count.hasStayed) happened.set("a charge stayed with its share", 1);
    for (const kind of ["share", "add", "edit", "remove", "label", "move", "project", "undo", "stale", "repeat", "end a limit", "cannot-cover", "a type was paid for", "a week was compared", "A week in which this was changed is over.", "A thread that this covers was labelled or moved since.", ...(isFinishing ? ["a charge stayed with its share", "finish", "put back", "This epic was opened again since."] : ["a finished week has a budget for a type"])]) assert.ok(happened.has(kind), `${kind} never happened`);
    assert.ok(LIMITS.every((limit) => store.periodsOf(limit).length > 0), "a week was settled");
    assert.ok([...reported.values()].some((week) => JSON.stringify(JSON.parse(week).rows).includes('"borrowed":') && JSON.parse(week).rows.some((row: { readonly lent: number | null }) => (row.lent ?? 0) > 0)), "something was lent in a finished week");
  });
}
