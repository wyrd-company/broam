import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { Budgeting } from "../../tests/budgeting.ts";
import { assertFitsSchema } from "../../tests/definition.ts";
import { close } from "../../tests/running.ts";
import { MONDAY } from "../../tests/told.ts";
import { attribute, followPlaces, label } from "../labels/declaring.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Seconds } from "../pools/types.ts";
import { WorkTypeEdit } from "../work-types/work-types.ts";
import { Reporting, weekOf, type Capacities } from "./reporting.ts";

/** MONDAY is at 09:00. */
const FIRST = MONDAY - 9 * HOUR;
const NONE: Capacities = { capacity: () => 1000, lent: () => new Map() };
const report = (all: Budgeting, from: Seconds, to: Seconds, capacities = NONE) => {
  const made = new Reporting(all.store, capacities).report({ from, to, now: all.now });
  assertFitsSchema("Report", { ...made, next: null });
  return made;
};
type Made = ReturnType<typeof report>;
const named = (uses: Made["ongoing"]): Record<string, readonly unknown[]> => Object.fromEntries(uses.map((one) => [one.budget.name, [one["avg-share"], one["used-usd"], one["lent-usd"], one["borrowed-usd"], one["expired-usd"], one["override-usd"]]]));
const snapshots = (all: Budgeting): Record<string, unknown>[] => all.sql("SELECT week_start, name, round(share, 3) AS share, capacity_usd AS capacity, round(used_usd, 3) AS used, round(lent_usd, 3) AS lent, round(borrowed_usd, 3) AS borrowed, round(expired_usd, 3) AS expired, round(override_usd, 3) AS override, frozen FROM weekly_snapshot ORDER BY week_start, name");

test("a week is from Monday 00:00 UTC to the next", () => {
  assert.deepEqual([weekOf(FIRST), weekOf(FIRST + WEEK - 1), weekOf(FIRST - 1)], [FIRST, FIRST, FIRST - WEEK]);
  assert.equal(new Date(weekOf(0) * 1000).toISOString(), "1969-12-29T00:00:00.000Z");
});

suite("the report", () => {
  /** Two budgets, of which one has a thread in the repository `example/docs`, and a thread without a budget. */
  const story = () => {
    const all = new Budgeting();
    new WorkTypeEdit(all.store.books, MONDAY).upsert({ name: "updates" });
    const [docs, checkout] = [all.ongoing("Docs", 20, { threadGroup: "d" }), all.epic("Checkout", 30, { threadGroup: "c", estimateUsd: 1000, tasksTotal: 4 })];
    all.thread("docs", { group: "d", project: "docs" });
    all.thread("epic", { group: "c" });
    all.thread("loose");
    label(all.store, { workspace: "box", thread: "loose" }, { workType: "updates" }, { workspace: "box" }, MONDAY);
    followPlaces(all.store, [{ workspace: "box", id: "docs", name: "Docs", remote: "git@github.com:example/docs.git" }], MONDAY);
    return { all, docs, checkout };
  };

  test("what is left of a share is what neither the budget nor anybody else used, and what is beyond it is borrowed", () => {
    const { all, docs } = story();
    all.use(MONDAY, { docs: 50, epic: 350, loose: 10 });
    all.now = MONDAY + 2 * WEEK;
    const lent = new Map([[docs, 40]]);
    const { weeks, ongoing } = report(all, FIRST, FIRST + WEEK, { capacity: () => 1000, lent: () => lent });
    // They were made at 09:00 on that Monday and had no share before. The first that is known of Unassigned holds for all time before it.
    const part = 1 - 9 / 168;
    const [own, epic, rest] = [20 * part, 30 * part, 40];
    assert.equal(weeks.length, 1);
    assert.deepEqual([weeks[0]!["week-start"], weeks[0]!.frozen, weeks[0]!["capacity-usd"]], ["2027-03-01", false, 1000]);
    assert.deepEqual(weeks[0]!.budgets.map(({ budget }) => budget.name), ["Docs", "Checkout", "Unassigned"]);
    const figures = named(weeks[0]!.budgets) as Record<string, number[]>;
    const near = (actual: readonly number[], expected: readonly number[]): void => actual.forEach((one, index) => close(one, expected[index]!, 0.051));
    near(figures["Docs"]!, [own, 50, 40, 0, own * 10 - 90, 0]);
    near(figures["Checkout"]!, [epic, 350, 0, 350 - epic * 10, 0, 0]);
    near(figures["Unassigned"]!, [rest, 10, 0, 0, rest * 10 - 10, 0]);
    assert.deepEqual(ongoing.map(({ budget }) => budget.name), ["Docs", "Unassigned"]);
  });

  test("what overrides paid stands apart, and nothing that an allowance paid is borrowed", () => {
    const { all } = story();
    all.use(MONDAY + DAY, { epic: 500, loose: 20 });
    const paid = (session: string, kind: string, usd: number | null, window = "7d"): void => void all.run("INSERT INTO paid VALUES ('claude', 'claude-1', ?, ?, 'agents/box', ?, 'claude-opus-5-6', 'old', ?, 'a', 1, NULL, ?)", window, MONDAY + DAY, session, kind, usd);
    paid("epic", "override", 120);
    paid("epic", "windfall", 60);
    paid("epic", "override", null, "7d-fable");
    paid("loose", "override", 20.5);
    all.now = MONDAY + 2 * WEEK;
    const { weeks, leakage } = report(all, FIRST + DAY, FIRST + 2 * DAY);
    const figures = named(weeks[0]!.budgets);
    // One day of a week has a seventh of its capacity.
    assert.deepEqual(figures["Checkout"], [30, 500, 0, 277.14, 0, 120]);
    assert.deepEqual(figures["Unassigned"], [40, 20, 0, 0, 37.14, 20]);
    assert.deepEqual(leakage.repos, [{ key: null, name: "No repository", "unassigned-usd": 20, "override-usd": 140 }]);
    assert.deepEqual(leakage.providers, [{ key: "claude", name: "Claude", "unassigned-usd": 20, "override-usd": 140 }]);
    assert.deepEqual(leakage["work-types"], [{ key: null, name: "No work type", "unassigned-usd": 0, "override-usd": 120 }, { key: "updates", name: "Updates", "unassigned-usd": 20, "override-usd": 20 }]);
  });

  test("while nobody knows the capacity, nothing is said to be borrowed or to have expired", () => {
    const { all } = story();
    all.use(MONDAY, { epic: 500 });
    all.now = MONDAY + WEEK;
    const { weeks, epics } = report(all, FIRST, FIRST + WEEK, { ...NONE, capacity: () => null });
    for (const one of weeks[0]!.budgets) assert.deepEqual([one["allowance-usd"], one["expired-usd"], one["borrowed-usd"]], [null, null, 0]);
    assert.equal(epics[0]!["eta-days"], null);
  });

  test("a share counts for as long as it was had, and over several weeks by their length", () => {
    const { all, docs } = story();
    all.use(MONDAY, { docs: 1 });
    all.now = FIRST + WEEK + 3.5 * DAY;
    all.change((edit) => edit.update(docs, { share: 40 }));
    all.now = FIRST + 2 * WEEK;
    all.change((edit) => edit.close(docs));
    all.use(FIRST + 2 * WEEK, { loose: 1 });
    all.now = FIRST + 3 * WEEK;
    const { weeks, ongoing } = report(all, FIRST + WEEK, FIRST + 3 * WEEK);
    assert.deepEqual(weeks.map((week) => [week["week-start"], named(week.budgets)["Docs"]?.[0]]), [["2027-03-15", undefined], ["2027-03-08", 30]]);
    assert.equal(named(ongoing)["Docs"]![0], 15);
    assert.equal(ongoing[0]!["allowance-usd"], 300);
  });

  test("an epic stands against its bet over all of its weeks, with what it used in intervals that are gone", () => {
    const { all, checkout } = story();
    for (const day of [0, 1, 1, 100]) all.use(MONDAY + day * DAY + (day === 1 ? INTERVAL * all.sql("SELECT 1 FROM interval").length : 0), { epic: 100 });
    all.change((edit) => edit.update(checkout, { tasksDone: 1 }));
    all.now = MONDAY + 101 * DAY;
    const before = new Reporting(all.store, NONE);
    assert.equal(before.epics(all.now).get(checkout)!.spent, 400);
    all.store.deleteBefore(MONDAY + 50 * DAY, before.pruning(all.now));
    const made = report(all, FIRST + 98 * DAY, FIRST + 105 * DAY);
    const [epic] = made.epics;
    assert.deepEqual([epic!["spent-usd"], epic!["variance-usd"], epic!["bet-status"], epic!["tasks-done"], epic!["duration-days"], epic!["active-days"]], [400, -600, "over", 1, 101, 1]);
    assert.equal(epic!["eta-days"], Math.ceil((1200 / 100) * 7));
    all.change((edit) => edit.close(checkout));
    const [closed] = report(all, FIRST + 98 * DAY, FIRST + 105 * DAY).epics;
    assert.deepEqual([closed!["closed-at"], closed!["eta-days"], closed!["spent-usd"]], ["2027-06-10T09:00:00Z", null, 400]);
    assert.deepEqual(report(all, FIRST + 77 * DAY, FIRST + 84 * DAY).epics, [], "it neither used anything in these days nor ended in them");
  });

  test("what a thread counts for now holds for every week that is not frozen", () => {
    const { all, docs } = story();
    all.use(MONDAY, { loose: 30 });
    all.use(MONDAY + WEEK, { loose: 50 });
    all.now = MONDAY + 2 * WEEK;
    const refresh = (): void => new Reporting(all.store, NONE).refresh(all.now);
    const usedBy = (name: string): unknown[] => snapshots(all).filter((row) => row["name"] === name).map(({ used }) => used);
    refresh();
    assert.deepEqual([usedBy("Unassigned"), usedBy("Docs")], [[30, 50, 0], [0, 0, 0]]);
    all.run("UPDATE weekly_snapshot SET frozen = 1 WHERE week_start = ?", FIRST);
    all.run("UPDATE weekly_breakdown SET frozen = 1 WHERE week_start = ?", FIRST);
    attribute(all.store, [{ workspace: "box", thread: "loose" }], docs, "cs_1", all.now);
    refresh();
    assert.deepEqual([usedBy("Unassigned"), usedBy("Docs")], [[30, 0, 0], [0, 50, 0]]);
    assert.deepEqual(all.sql(`SELECT week_start, unassigned_usd FROM weekly_breakdown WHERE dimension = 'provider' ORDER BY 1`), [{ week_start: FIRST, unassigned_usd: 30 }, { week_start: FIRST + WEEK, unassigned_usd: 0 }]);
    assert.deepEqual(report(all, FIRST, FIRST + 2 * WEEK).weeks.map(({ frozen }) => frozen), [false, true]);
  });

  test("a budget that became a part of another was that one's from the beginning", () => {
    const { all, docs } = story();
    const more = all.ongoing("More", 10, { threadGroup: "m" });
    all.thread("more", { group: "m" });
    all.use(MONDAY + DAY, { docs: 10, more: 10 });
    all.now = MONDAY + WEEK;
    all.change((edit) => edit.merge(more, docs));
    const figures = named(report(all, FIRST + DAY, FIRST + 2 * DAY).weeks[0]!.budgets);
    assert.deepEqual([figures["Docs"], figures["More"]], [[30, 20, 0, 0, 22.86, 0], undefined]);
  });

  test("a closed epic keeps what it used on its last day, and nothing of what came after", () => {
    const { all, checkout } = story();
    all.use(MONDAY, { epic: 1 });
    all.use(MONDAY + HOUR, { epic: 2 });
    all.now = MONDAY + HOUR;
    all.change((edit) => edit.close(checkout));
    all.now = MONDAY + DAY;
    const figures = named(report(all, FIRST, FIRST + WEEK).weeks[0]!.budgets);
    assert.deepEqual([figures["Checkout"]![1], figures["Unassigned"]![1]], [1, 2]);
  });
});

suite("what is deleted", () => {
  test("its weeks are written down for the last time first, and nothing of it changes later", () => {
    const all = new Budgeting();
    const docs = all.ongoing("Docs", 20, { threadGroup: "d" });
    all.thread("docs", { group: "d" });
    all.thread("loose");
    for (let week = 0; week < 4; week++) all.use(MONDAY + week * WEEK, { docs: 10 * (week + 1), loose: 1 });
    all.now = MONDAY + 4 * WEEK;
    const until = MONDAY + WEEK + DAY;
    all.store.deleteBefore(until, new Reporting(all.store, NONE).pruning(all.now));
    const frozen = snapshots(all);
    assert.deepEqual(frozen.map(({ week_start: week, name, used, frozen: is }) => [(Number(week) - FIRST) / WEEK, name, used, is]), [[0, "Docs", 10, 1], [0, "Unassigned", 1, 1], [1, "Docs", 20, 1], [1, "Unassigned", 1, 1]]);
    assert.deepEqual([...all.store.lifetimeSpend()], [[docs, 30], ["bdg_unassigned", 2]], "every step of the order says whose it was, also a thread group");
    all.change((edit) => edit.update(docs, { name: "Documents" }));
    attribute(all.store, [{ workspace: "box", thread: "docs" }], "bdg_unassigned", "cs_1", all.now);
    new Reporting(all.store, NONE).refresh(all.now);
    const after = snapshots(all);
    assert.deepEqual(after.slice(0, 4), frozen);
    assert.deepEqual(after.slice(4).map(({ week_start: week, name, used }) => [(Number(week) - FIRST) / WEEK, name, used]), [[2, "Documents", 0], [2, "Unassigned", 31], [3, "Documents", 0], [3, "Unassigned", 41], [4, "Documents", 0], [4, "Unassigned", 0]]);
    assert.deepEqual(
      all.sql("SELECT (week_start - ?) / ? AS w, dimension, key, round(used_usd, 3) AS used, round(unassigned_usd, 3) AS unassigned, frozen FROM weekly_breakdown WHERE dimension = 'provider' ORDER BY 1", FIRST, WEEK),
      [
        { w: 0, dimension: "provider", key: "claude", used: 11, unassigned: 1, frozen: 1 },
        { w: 1, dimension: "provider", key: "claude", used: 21, unassigned: 1, frozen: 1 },
        { w: 2, dimension: "provider", key: "claude", used: 31, unassigned: 31, frozen: 0 },
        { w: 3, dimension: "provider", key: "claude", used: 41, unassigned: 41, frozen: 0 },
      ],
    );
    const { weeks } = report(all, FIRST, FIRST + 5 * WEEK);
    assert.deepEqual(weeks.map(({ frozen: is, budgets }) => [is, budgets[0]!.budget.name]), [[false, "Documents"], [false, "Documents"], [false, "Documents"], [true, "Docs"], [true, "Docs"]]);
  });

  test("when it fails, neither the weeks nor the intervals are touched", () => {
    const all = new Budgeting();
    all.use(MONDAY, { loose: 1 });
    all.now = MONDAY + 2 * WEEK;
    const { snapshot } = new Reporting(all.store, NONE).pruning(all.now);
    assert.throws(() => all.store.deleteBefore(MONDAY + WEEK, { snapshot, budgetOf: () => { throw new Error("No."); } }), /No\./u);
    assert.deepEqual([snapshots(all), all.store.oldestInterval()], [[], MONDAY]);
  });
});

suite("the weeks of single pools from before 0.3", () => {
  test("they stay as they were settled, and a week that was settled since is none of them", () => {
    const all = new Budgeting();
    const period = (window: string, end: Seconds, used: number, length = WEEK): void => void all.run("INSERT INTO period VALUES ('claude', 'c', ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, 10, 5)", window, end - length, end, end, end - length, end, used);
    const [older, old] = [MONDAY - WEEK - DAY, MONDAY - DAY];
    period("7d", older, 30);
    period("7d", old, 77.5);
    period("5h", old, 50, 5 * HOUR);
    period("7d", MONDAY + 6 * DAY, 10);
    const charge = (owner: string | null, percent: number): void => void all.run("INSERT INTO period_charge VALUES ('claude', 'c', '7d', ?, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, 1, ?, 0, NULL, NULL)", older, older - INTERVAL, owner, percent);
    charge("storefront/checkout", 20);
    charge("storefront", 5);
    charge(null, 5);
    const stood = (budget: string, name: string, product: string | null, share: number, used: number): void => void all.run("INSERT INTO period_budget VALUES ('claude', 'c', '7d', ?, ?, ?, ?, ?, ?, 0, 0, 0, 0)", old, budget, name, product, share, used);
    stood("storefront", "Storefront", null, 15, 9);
    stood("storefront/checkout", "Checkout", "storefront", 40, 44);
    stood("unassigned", "Unassigned", null, 35, 24.5);
    all.now = MONDAY + WEEK;
    const weeks = report(all, FIRST - 3 * WEEK, FIRST + 2 * WEEK)["old-weeks"];
    assert.deepEqual(weeks.map((week) => [week["ended-at"], week["used-pct"]]), [["2027-02-28T09:00:00Z", 77.5], ["2027-02-21T09:00:00Z", 30]]);
    assert.deepEqual(weeks[0]!.rows, [
      { name: "Storefront", product: null, "used-pct": 53, share: 55 },
      { name: "Checkout", product: "Storefront", "used-pct": 44, share: 40 },
      { name: "Unassigned", product: null, "used-pct": 24.5, share: 35 },
    ]);
    assert.deepEqual(weeks[1]!.rows, [
      { name: "storefront", product: null, "used-pct": 25, share: null },
      { name: "checkout", product: "storefront", "used-pct": 20, share: null },
      { name: "Unassigned", product: null, "used-pct": 5, share: null },
    ]);
  });
});
