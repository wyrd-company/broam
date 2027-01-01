// Reporting: finished weeks by budget, type of work and person, and what it says of weeks that it does not know.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";

import { barParts, reportRows, weekDates } from "../src/frontend/reporting.mjs";
import { createBackendCallOperation } from "./fixtures.mjs";
import { SPEC_API } from "./openapi.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
const DAY = 86_400_000;
const END = Date.parse("2027-03-10T12:00:00Z");
const at = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const NONE = { share: null, borrowed: null, lent: null, expired: null };
const budget = (id, used, share, rest = {}) => ({ kind: "budget", id, name: id[0].toUpperCase() + id.slice(1), product: null, used, extra: 0, share, borrowed: 0, lent: 0, expired: share - used, ...rest });
const person = (id, used, rest = {}) => ({ kind: "operator", id, name: id, product: null, used, extra: 0, ...NONE, ...rest });
const week = (back, rows, rest = {}) => ({ "began-at": at(END - (back + 1) * 7 * DAY), "ended-at": at(END - back * 7 * DAY), used: 60, expired: 40, elsewhere: 0, "before-measuring": 0, reserve: { share: 10, left: 10 }, rows, ...rest });
/** A week that was settled before 0.2.0. */
const old = (back, rows, rest = {}) => week(back, rows.map((row) => ({ ...row, extra: null, ...NONE })), { reserve: null, ...rest });
const pool = (id, weeks, rest = {}) => ({ pool: { id: `${id}/7d`, provider: id, name: id[0].toUpperCase() + id.slice(1), "full-name": id[0].toUpperCase() + id.slice(1) }, "resets-at": at(END + 7 * DAY), weeks, ...rest });
const report = (...pools) => ({ at: at(END + DAY), caller: SPEC_API.components.schemas.Report.examples[0].caller, "xolotl-silent-since": null, pools, next: null });

async function mount(t, respond) {
  const { default: plugin } = await import("../src/frontend.mjs?" + encodeURIComponent(t.name));
  const win = new Window({ width: 1280, height: 900 });
  const controller = new AbortController();
  t.after(() => { controller.abort(); win.close(); });
  const element = win.document.createElement("div");
  win.document.body.append(element);
  const asked = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    if (action !== "report") return { result: { result: { ...structuredClone(SPEC_API.components.schemas.NotificationList.examples[0]), notifications: [], more: 0 } } };
    asked.push(payload.by);
    const result = await respond(payload.by);
    if (result instanceof Error) throw result;
    return { result: { result } };
  });
  plugin.contributions.find((item) => item.point === "sidebar-page").mount({
    element, scope: { location: { path: "reporting", search: {} } }, signal: controller.signal, host: { callOperation, getSettings: () => ({}), navigate() {} },
  });
  await tick();
  const root = element.shadowRoot;
  const row = (key) => root.querySelector(`[data-row="${key}"]`);
  return {
    root, asked, row,
    press: async (key) => { root.querySelector(`[data-focus="report-${key}"]`).click(); await tick(); },
    text: (key, column = 0) => [...row(key).querySelectorAll("[role=cell]")][column].querySelector(".h-text")?.textContent ?? "",
    head: (column = 0) => root.querySelectorAll(".h-heads .h-cell")[column],
  };
}

test("without a finished week the page says when the first one ends, and nothing else", async (t) => {
  const { root } = await mount(t, () => report(pool("claude", []), pool("codex", [], { "resets-at": null })));
  assert.equal(root.querySelector(".h-table, .h-head, [role=img]"), null);
  assert.equal(root.querySelector(".h-first h2").textContent, "No finished week");
  const [claude, codex] = [...root.querySelectorAll(".h-first li")].map((li) => li.textContent);
  assert.match(claude, /^ClaudeFirst week ends Wednesday( 17 March)? \d\d:\d\d$/u);
  assert.equal(codex, "CodexWeek not begun");
  assert.doesNotMatch(root.querySelector(".h-first").textContent, /\b0%/u);
});

test("with one finished week there is no other to go to, and a provider without one says when it ends", async (t) => {
  const { root, text, head, press } = await mount(t, () => report(pool("claude", [week(0, [budget("shop", 20, 30)])]), pool("codex", [])));
  assert.equal(text("budget:shop"), "20% of 30%10% expired");
  assert.equal(text("budget:shop", 1), "", "nothing is drawn for a week that is not there");
  assert.match(head(1).textContent, /First week ends/u);
  assert.equal(root.querySelectorAll("[data-row='budget:shop'] .h-press").length, 1);
  for (const key of ["before", "after"]) {
    assert.equal(root.querySelector(`[data-focus=report-${key}]`).getAttribute("aria-disabled"), "true");
    await press(key);
    assert.equal(root.querySelector(".h-step [role=status]").textContent, "Last week");
  }
});

test("a week from before the update says what it does not know, and the steps go between it and the next", async (t) => {
  const { root, text, head, press } = await mount(t, (by) => {
    if (by === "people") return report(pool("claude", [week(0, [person("ana", 30, { extra: 4 }), { ...person("x", 12), kind: "scheduled", id: null, name: "Scheduled" }]), old(1, [person("ana", 25), { ...person("x", 9), kind: "nobody", id: null, name: "Nobody registered" }])]));
    return report(pool("claude", [week(0, [budget("shop", 33, 30, { borrowed: 3, expired: 0 }), budget("docs", 0, 10)]), old(1, [budget("shop", 20, 0)], { elsewhere: null })]));
  });
  assert.equal(text("budget:shop"), "33% of 30%3% borrowed");
  assert.equal(text("budget:docs"), "0% of 10%10% expired");
  assert.equal(text("reserve"), "0% of 10%10% expired");
  await press("before");
  assert.equal(root.querySelector(".h-step [role=status]").textContent, "The week before");
  assert.equal(text("budget:shop"), "20%");
  assert.equal(text("budget:docs"), "–Nothing used");
  assert.equal(text("reserve"), "Not known");
  assert.equal(text("elsewhere"), "Not known");
  assert.match(head().textContent, /40% expiredShares, loans and extra usage not known$/u);
  const bars = [...root.querySelectorAll("[data-row='budget:shop'] .h-press")];
  assert.deepEqual(bars.map((bar) => Boolean(bar.querySelector("b"))), [false, true], "a share line only where the share is known");

  await press("people");
  assert.equal(text("scheduled:"), "Not known");
  assert.equal(text("nobody:"), "9%scheduled work included");
  assert.match(head().textContent, /Extra usage and scheduled work not known$/u);
  await press("after");
  assert.equal(text("operator:ana"), "30%4% extra usage");
  assert.ok(root.querySelector(".h-key .h-extra"));
});

test("each chart has all its weeks as text, and a press on a column chooses its week everywhere", async (t) => {
  const { root, row, text } = await mount(t, () => report(pool("claude", [week(0, [budget("shop", 20, 30, { lent: 2, expired: 8 })]), week(1, [budget("shop", 36, 30, { borrowed: 1, extra: 5, expired: 0 })])])));
  const label = row("budget:shop").querySelector("[role=img]").getAttribute("aria-label");
  assert.equal(label, "3 to 10 March: 20% used of 30%, 2% lent, 8% expired. 24 February to 3 March: 36% used of 30%, 1% borrowed, 5% extra usage.");
  row("budget:shop").querySelector("[data-back='1']").click();
  assert.equal(text("budget:shop"), "36% of 30%1% borrowed5% extra usage");
  assert.match(root.querySelector(".h-heads .h-dates").textContent, /^24 February to 3 March$/u);
  const table = root.querySelector("[role=table]");
  assert.deepEqual([...table.children].map((one) => one.getAttribute("role")), Array(table.children.length).fill("row"));
});

test("another view is read when it is chosen, keeps the focus, and shows an earlier answer while Broam cannot be reached", async (t) => {
  let isOff = false;
  const { root, asked, press, text } = await mount(t, (by) => isOff ? Object.assign(new Error("offline"), { code: "unreachable" }) : report(pool("claude", [week(0, by === "budgets" ? [budget("shop", 20, 30)] : [person("ana", 30)])])));
  root.querySelector("[data-focus=report-people]").focus();
  await press("people");
  assert.deepEqual(asked, ["budgets", "people"]);
  assert.equal(root.activeElement.dataset.focus, "report-people");
  assert.equal(root.querySelector("[data-focus=report-people]").getAttribute("aria-pressed"), "true");
  assert.equal(text("operator:ana"), "30%");
  isOff = true;
  await press("budgets");
  assert.equal(text("budget:shop"), "20% of 30%10% expired");
  assert.ok(root.querySelector(".b-alert"));
  await press("work-types");
  assert.equal(root.querySelector(".h-table"), null, "nothing of another view stands under this one");
  assert.ok(root.querySelector("[data-focus=report-budgets]"), "and there is a way back");
});

test("a bar fills its share up to the line, whatever stands above it", () => {
  const sizes = (row) => Object.fromEntries(barParts(row).map(([kind, size]) => [kind, Math.round(size * 10) / 10]));
  // A product whose epic borrowed while the product itself left something.
  assert.deepEqual(sizes({ used: 53, share: 55, borrowed: 4, lent: 1.3, expired: 4.7, extra: 0 }), { used: 49, lent: 1.3, gone: 4.7, over: 4 });
  // An override paid, so the share was never used up.
  assert.deepEqual(barParts({ used: 13, share: 10, borrowed: 0, lent: 0, expired: 2, extra: 5 }), [["used", 8], ["gone", 2], ["extra", 5]]);
  // Something else than a loan or an override paid, such as what the week would have left over.
  assert.deepEqual(barParts({ used: 14, share: 10, borrowed: 0, lent: 0, expired: 0, extra: 0 }), [["used", 10], ["used", 4]]);
  assert.deepEqual(barParts({ used: 9, extra: 2, ...NONE }), [["used", 7], ["extra", 2]]);
  assert.deepEqual(barParts({ used: 9, extra: null, ...NONE }), [["used", 9]]);
});

test("rows are the same in every week: epics below their product, Unassigned last, and the others by their last use", () => {
  const epic = budget("shop/one", 5, 5, { product: "shop" });
  const pools = [pool("claude", [week(0, [budget("docs", 1, 5), budget("unassigned", 1, 5)]), week(1, [budget("gone", 1, 5), budget("shop", 5, 10), epic, budget("unassigned", 1, 5)])]), pool("codex", [week(0, [budget("shop", 5, 10), epic, budget("unassigned", 1, 5)])])];
  assert.deepEqual(reportRows(pools, "budgets").map(({ id }) => id), ["docs", "shop", "shop/one", "gone", "unassigned"]);
  const people = [pool("claude", [week(0, [person("ana", 5), { ...person("s", 20), kind: "scheduled", id: null }, { ...person("n", 30), kind: "nobody", id: null }]), week(1, [person("cai", 40)])]), pool("codex", [week(0, [person("ben", 9)])])];
  assert.deepEqual(reportRows(people, "people").map(({ kind, id }) => id ?? kind), ["ben", "ana", "cai", "scheduled", "nobody"]);
});

test("a week names its own dates, also when a reset made it shorter", () => {
  const dates = (from, to) => weekDates({ "began-at": from, "ended-at": to }, { timeZone: "UTC" });
  assert.equal(dates("2027-03-03T09:00:00Z", "2027-03-10T09:00:00Z"), "3 to 10 March");
  assert.equal(dates("2027-02-28T09:00:00Z", "2027-03-02T09:00:00Z"), "28 February to 2 March");
  assert.equal(dates("2027-03-02T09:00:00Z", "2027-03-02T19:00:00Z"), "2 March");
});
