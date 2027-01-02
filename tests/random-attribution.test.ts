import assert from "node:assert/strict";
import { test } from "node:test";

import { CannotApply, reserveOf } from "../src/budgets/catalog.ts";
import { Reporting, weekOf } from "../src/budgets/reporting.ts";
import { attributions } from "../src/labels/attribution.ts";
import { attribute, declareOwner, followPlaces } from "../src/labels/declaring.ts";
import { DAY, INTERVAL, WEEK, type Seconds } from "../src/pools/types.ts";
import { NO_RULES, type StoredBudget } from "../src/store/books.ts";
import { WorkTypeEdit } from "../src/work-types/work-types.ts";
import { Budgeting } from "./budgeting.ts";
import { close } from "./running.ts";
import { MONDAY, used } from "./told.ts";

type Random = () => number;
/** Mulberry32, so that a seed always gives the same story. */
function seeded(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a thread has, as the story set it, apart from the store. */
interface Said {
  workspace: string;
  id: string;
  parent: string | null;
  group: string | null;
  project: string;
  pin: string | null;
  declared: string | null;
  type: string | null;
  operator: string | null;
  isScheduled: boolean;
}
const TYPES = ["updates", "triage", "access"];
const GROUPS = ["g1", "g2", "g3", "g4"];
const PROJECTS = ["shop", "docs", "tools"];
/** Two projects are of one repository. */
const REPOS: Readonly<Record<string, string>> = { shop: "example/shop", docs: "example/docs", tools: "example/docs" };
const PEOPLE = ["ana", "ben"];

/** The order of the design, each step written out as it stands there and asked anew each time. */
function expected(budgets: readonly StoredBudget[], threads: readonly Said[], thread: Said, at: Seconds): { readonly id: string; readonly slice: string | null; readonly step: number } {
  const resolved = (id: string | null): StoredBudget | undefined => {
    const one = budgets.find((budget) => budget.id === id);
    return one?.mergedInto == null ? one : resolved(one.mergedInto);
  };
  const isLive = (one: StoredBudget): boolean => one.parent === null && (one.status === "active" || (one.status === "closed" && at < one.closedAt!));
  const live = (id: string | null): StoredBudget | undefined => [resolved(id)].find((one) => one !== undefined && isLive(one));
  // Whoever was closed first had it before the others did.
  const covering = (is: (one: StoredBudget) => boolean): StoredBudget | undefined => budgets.filter((one) => isLive(one) && one.kind !== "system" && is(one)).sort((one, other) => (one.closedAt ?? 1e12) - (other.closedAt ?? 1e12))[0];
  const inGroup = (kind: string, { group }: Said) => group === null ? undefined : covering((one) => one.kind === kind && (one.threadGroup === group || one.rules["thread-groups"].includes(group)));
  const above: Said[] = [];
  for (let next = thread.parent; next !== null; next = above.at(-1)!.parent) above.push(threads.find((one) => one.id === next && one.workspace === thread.workspace)!);
  const repo = REPOS[thread.project]!;
  const isHere = ({ workspace, project }: { readonly workspace: string; readonly project: string }): boolean => workspace === thread.workspace && project === thread.project;
  const sliceOf = (budget: StoredBudget): string | null => {
    const own = budgets.filter((one) => one.parent === budget.id).map((one) => ({ one, rank: one.rules.repos.includes(repo) ? 0 : one.rules.projects.some(isHere) ? 1 : one.rules.workspaces.includes(thread.workspace) ? 2 : 3 })).filter(({ rank }) => rank < 3);
    return own.sort((first, second) => first.rank - second.rank || first.one.priority - second.one.priority || first.one.createdAt - second.one.createdAt)[0]?.one.id ?? null;
  };
  const found = (one: StoredBudget, step: number, slice: string | null = null) => ({ id: one.id, slice, step });

  const pin = live(thread.pin);
  if (pin !== undefined) return found(pin, 1);
  const epic = inGroup("epic", thread);
  if (epic !== undefined) return found(epic, 2);
  for (const one of above) {
    const counts = expected(budgets, threads, one, at);
    if (counts.step === 1 || counts.step === 3 || live(counts.id)!.kind === "epic") return { id: counts.id, slice: null, step: 3 };
  }
  const declared = thread.declared !== null ? live(thread.declared) : above.map((one) => live(one.declared)).find((one) => one !== undefined && one.kind !== "epic");
  if (declared !== undefined) return found(declared, 4);
  const group = inGroup("ongoing", thread);
  if (group !== undefined) return found(group, 5);
  const type = [thread, ...above].map((one) => one.type).find((one) => one !== null && TYPES.includes(one));
  const typed = type == null ? undefined : covering((one) => one.kind === "ongoing" && one.rules["work-types"].includes(type));
  if (typed !== undefined) return found(typed, 6, sliceOf(typed));
  const place = covering((one) => one.rules.repos.includes(repo)) ?? covering((one) => one.rules.projects.some(isHere)) ?? covering((one) => one.rules.workspaces.includes(thread.workspace));
  if (place !== undefined) return found(place, 7, sliceOf(place));
  const operator = [thread, ...above].some((one) => one.isScheduled) ? null : ([thread, ...above].find((one) => one.operator !== null)?.operator ?? null);
  const person = operator === null ? undefined : covering((one) => one.kind === "ongoing" && one.rules.operator === operator);
  return person !== undefined ? found(person, 8) : { id: "bdg_unassigned", slice: null, step: 9 };
}
const STEP = { operator: 1, "epic-thread-group": 2, ancestor: 3, declared: 4, "thread-group": 5, "work-type": 6, place: 7, person: 8, unassigned: 9 } as const;

function story(seed: number, steps: Set<number>): void {
  const random = seeded(seed);
  const pick = <One>(all: readonly One[]): One => all[Math.floor(random() * all.length)]!;
  const some = <One>(all: readonly One[], chance: number): One[] => all.filter(() => random() < chance);
  const all = new Budgeting();
  const { store } = all;
  const get = (text: string, ...values: (number | string)[]): Record<string, unknown> | undefined => all.sql(text, ...values)[0];
  for (const name of TYPES) new WorkTypeEdit(store.books, MONDAY).upsert({ name });
  const places = (chance: number) => ({ repos: some(["example/shop", "example/docs"], chance), projects: some(["box", "lab"].flatMap((workspace) => PROJECTS.map((project) => ({ workspace, project }))), chance), workspaces: some(["box", "lab"], chance) });

  const threads: Said[] = [];
  for (let index = 0; index < 14; index++) {
    const workspace = pick(["box", "lab"]);
    const before = threads.filter((one) => one.workspace === workspace);
    const one: Said = { workspace, id: `t${index}`, parent: before.length > 0 && random() < 0.6 ? pick(before).id : null, group: random() < 0.3 ? pick(GROUPS) : null, project: pick(PROJECTS), pin: null, declared: null, type: random() < 0.4 ? pick([...TYPES, "review", "typo"]) : null, operator: random() < 0.3 ? pick(PEOPLE) : null, isScheduled: random() < 0.15 };
    threads.push(one);
    all.thread(one.id, one);
    if (one.type !== null) all.say(one.id, "work-type", one.type, workspace);
    if (one.operator !== null) all.say(one.id, "operator", one.operator, workspace);
    if (one.isScheduled) store.saveScheduled(workspace, one.id, true);
  }
  followPlaces(store, ["box", "lab"].flatMap((workspace) => PROJECTS.map((id) => ({ workspace, id, name: id, remote: `git@github.com:${REPOS[id]}.git` }))), MONDAY);

  const total = new Map<Seconds, number>();
  const check = (): void => {
    const budgets = store.books.budgets();
    const shared = budgets.filter(({ status, parent }) => status === "active" && parent === null);
    close(shared.reduce((sum, { share }) => sum + share, reserveOf(budgets)), 100);
    const counts = attributions(store);
    for (const thread of threads) {
      for (const at of [all.now, MONDAY + random() * (all.now - MONDAY), ...counts.cuts.slice(-2).flatMap((cut) => [cut - 1, cut])]) {
        const found = counts.of(thread.workspace, thread.id, at);
        const want = expected(budgets, threads, thread, at);
        assert.deepEqual({ id: found.budget.id, slice: found.slice?.id ?? null, step: STEP[found.by] }, want, `seed ${seed}, ${thread.id} at ${at - MONDAY}`);
        steps.add(want.step);
      }
    }
    // Every dollar counts once, in exactly one budget.
    const reporting = new Reporting(store, { capacity: () => 1000, lent: () => new Map() });
    reporting.refresh(all.now);
    for (const [week, usd] of total) {
      close(get("SELECT sum(used_usd) AS usd FROM weekly_snapshot WHERE week_start = ?", week)!["usd"] as number, usd, 1e-6);
      for (const dimension of ["repo", "provider", "work_type"]) close(get("SELECT sum(used_usd) AS usd FROM weekly_breakdown WHERE week_start = ? AND dimension = ?", week, dimension)!["usd"] as number, usd, 1e-6);
      close(get("SELECT coalesce(sum(unassigned_usd), 0) AS usd FROM weekly_breakdown WHERE week_start = ? AND dimension = 'repo'", week)!["usd"] as number, get("SELECT used_usd AS usd FROM weekly_snapshot WHERE week_start = ? AND budget_id = 'bdg_unassigned'", week)!["usd"] as number, 1e-6);
    }
  };

  for (let step = 0; step < 24; step++) {
    all.now += Math.floor(random() * 3 * DAY) + 1;
    const at = Math.floor(all.now / INTERVAL) * INTERVAL - INTERVAL;
    const usage = some(threads, 0.5).map((one) => used(one.id, Math.round(random() * 1000) / 100, { client: `agents/${one.workspace}` }));
    if (store.recordInterval({ start: at, usage })) total.set(weekOf(at), (total.get(weekOf(at)) ?? 0) + usage.reduce((sum, { price }) => sum + price, 0));
    const budgets = store.books.budgets().filter(({ kind, parent }) => kind !== "system" && parent === null);
    const [active, closed] = [budgets.filter(({ status }) => status === "active"), budgets.filter(({ status }) => status === "closed")];
    const thread = pick(threads);
    try {
      const what = random();
      if (what < 0.4) {
        const isEpic = random() < 0.4;
        all.change((edit) => {
          const id = edit.create({ kind: isEpic ? "epic" : "ongoing", name: `b${step}`, share: Math.floor(random() * 15), threadGroup: random() < 0.5 ? pick(GROUPS) : null, rules: { ...NO_RULES, ...places(random() < 0.3 ? 0.3 : 0), ...(isEpic ? {} : { "work-types": some(TYPES, 0.3), operator: random() < 0.2 ? pick(PEOPLE) : null }) } });
          if (!isEpic && random() < 0.6) for (let count = 0; count < 3; count++) edit.upsertSubSlice({ parent: id, name: `s${count}`, share: 30, priority: pick([0, 0, 1]), rules: { ...places(0.5), workspaces: ["box"] } });
        });
      } else if (what < 0.5 && active.length > 0) all.change((edit) => edit.close(pick(active).id));
      else if (what < 0.57 && closed.length > 0) all.change((edit) => edit.reopen(pick(closed).id, Math.floor(random() * 10)));
      else if (what < 0.65 && active.length > 1) all.change((edit) => edit.merge(pick(active).id, pick(active).id));
      else if (what < 0.7 && active.length > 0) all.change((edit) => edit.convert(pick(active).id, pick(["ongoing", "epic"])));
      else if (what < 0.8) {
        const budget = pick([null, "bdg_unassigned", ...active.map(({ id }) => id)]);
        attribute(store, [{ workspace: thread.workspace, thread: thread.id }], budget, "cs_1", all.now);
        thread.pin = budget;
      } else if (budgets.length > 0) {
        const { id } = pick(budgets);
        declareOwner(store, { workspace: thread.workspace, thread: thread.id }, id, all.now);
        thread.declared = id;
      }
    } catch (error) {
      // What does not fit together is refused as a whole, so the story goes on as if nobody had asked.
      if (!(error instanceof CannotApply)) throw error;
    }
    check();
  }

  // What is deleted changes neither what an epic used in all nor any week, and every dollar stays.
  const usedIn = (): ReadonlyMap<string, number> => new Map([...new Reporting(store, { capacity: () => 1000, lent: () => new Map() }).epics(all.now)].map(([id, { spent }]) => [id, spent]));
  const weeks = (): Record<string, unknown>[] => all.sql("SELECT week_start, budget_id, round(used_usd, 6) AS used, round(share, 6) AS share FROM weekly_snapshot ORDER BY 1, 2");
  const [before, stood] = [usedIn(), weeks()];
  const reporting = new Reporting(store, { capacity: () => 1000, lent: () => new Map() });
  store.deleteBefore(MONDAY + Math.floor(random() * (all.now - MONDAY)), reporting.pruning(all.now));
  const after = usedIn();
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [id, usd] of before) close(after.get(id)!, usd, 1e-6);
  new Reporting(store, { capacity: () => 1000, lent: () => new Map() }).refresh(all.now);
  const last = new Map(weeks().map((row) => [`${row["week_start"]} ${row["budget_id"]}`, row]));
  const oldest = weekOf(store.oldestInterval() ?? all.now);
  // The week in which the deletion ended is frozen as it was, and every other still has all of its intervals.
  for (const row of stood) assert.deepEqual(last.get(`${row["week_start"]} ${row["budget_id"]}`), row, `seed ${seed}, week ${((row["week_start"] as number) - weekOf(MONDAY)) / WEEK}, oldest ${(oldest - weekOf(MONDAY)) / WEEK}`);
  const kept = get("SELECT coalesce(sum(price), 0) AS usd FROM usage")!["usd"] as number;
  close(kept + [...store.lifetimeSpend().values()].reduce((sum, usd) => sum + usd, 0), [...total.values()].reduce((sum, usd) => sum + usd, 0), 1e-6);
  all.remove();
}

test("whatever happens, each thread counts where the order says, every dollar counts once, and nothing that is deleted is lost", () => {
  const steps = new Set<number>();
  const from = Number(process.env["SEED"] ?? 1);
  const count = Number(process.env["STORIES"] ?? 40);
  for (let seed = from; seed < from + count; seed++) story(seed, steps);
  if (count >= 40) assert.deepEqual([...steps].sort(), [1, 2, 3, 4, 5, 6, 7, 8, 9], "every step was reached");
});
