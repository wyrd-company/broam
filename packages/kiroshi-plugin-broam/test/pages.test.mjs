import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { createBackendCallOperation } from "./fixtures.mjs";
import { formatClockTime, formatShortTime } from "../src/frontend/format.mjs";
import { SPEC_API } from "./openapi.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
const example = (name) => structuredClone(SPEC_API.components.schemas[name].examples[0]);
const checkout = "storefront/checkout-epic";

async function mount(t, { path = "budgets", count = 0, respond = () => null, width = 1280 } = {}) {
  const { default: plugin } = await import("../src/frontend.mjs?" + encodeURIComponent(t.name));
  const win = new Window({ width, height: 900 });
  const controller = new AbortController();
  t.after(() => { controller.abort(); win.close(); });
  const element = win.document.createElement("div");
  win.document.body.append(element);
  const calls = [];
  const locations = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload });
    const given = await respond(action, payload);
    if (given) return given;
    const result = example({ budgets: "BudgetsPage", budget: "OpenBudget", choices: "Choices", notifications: "NotificationList", environments: "EnvironmentsPage", report: "Report" }[action]);
    if (action === "notifications") {
      result.notifications = result.notifications.slice(0, count);
      result.more = count - result.notifications.length;
    }
    return { result: { result } };
  });
  const host = { callOperation, getSettings: () => ({}), navigate: (...args) => locations.push(args) };
  const view = plugin.contributions.find((item) => item.point === "sidebar-page").mount({
    element, scope: { location: { path, search: {} } }, signal: controller.signal, host,
  });
  await tick();
  const root = element.shadowRoot;
  const find = (key) => root.querySelector(`[data-focus="${key}"]`);
  return { root, calls, locations, view, find, win };
}

test("the sidebar takes the count including more, and explicit addresses and Back win", async (t) => {
  const { locations, calls, root, view, find } = await mount(t, { path: "", count: 9 });
  assert.deepEqual(locations, [[{ path: "notifications", search: {} }, { replace: true }]]);
  assert.equal(root.querySelector("[aria-current=page]").textContent, "Notifications9");
  assert.equal(calls.some((c) => c.action === "budgets"), false);
  find("tab-environments").click();
  await tick();
  assert.ok(root.querySelector("#environments"));
  assert.equal(locations.at(-1)[0].path, "environments");
  view.update({ location: { path: "budgets", search: { open: "claude" } } });
  await tick();
  assert.equal(find("provider-open-claude").ariaExpanded ?? find("provider-open-claude").getAttribute("aria-expanded"), "true");
  assert.equal(root.querySelectorAll(".b-pool").length, 2);
  assert.equal(locations.length, 2, "a host update adds no history entry");
  find("tab-reporting").click();
  await tick();
  assert.deepEqual(calls.at(-1), { action: "report", payload: { by: "people" } });
  assert.ok(root.querySelector(".b-small"));
});

test("only an open row reads the held threads and extra usage, all parts or a retry", async (t) => {
  let fail = true;
  const { root, calls, find } = await mount(t, { path: "", respond(action, payload) {
    if (action !== "budget") return;
    const row = example("OpenBudget");
    if (!payload.after) {
      row.next = "next part";
      row["extra-usage"] = [];
    } else {
      if (fail) return { error: { code: "backend_failed", message: "Second part failed" } };
      row.covers = [];
      row["held-threads"] = [];
    }
    return { result: { result: row } };
  } });
  assert.deepEqual(calls.map(({ action }) => action), ["notifications", "budgets"]);
  assert.match(root.textContent, /1 held/u);
  assert.doesNotMatch(root.textContent, /Held threads|Extra usage/u);
  find("twist-" + checkout).click();
  await tick();
  assert.match(root.textContent, /Second part failed/u);
  assert.doesNotMatch(root.textContent, /Held threads|Extra usage/u);
  fail = false;
  find("retry-row:" + checkout).click();
  await tick();
  assert.deepEqual(calls.at(-1).payload, { budget: checkout, after: "next part" });
  assert.match(root.textContent, /Held threads.*Extra usage/u);
  assert.equal(root.querySelectorAll(".b-line-btn").length, 1);
  find("twist-" + checkout).click();
  assert.doesNotMatch(root.textContent, /Held threads|Extra usage/u);
});

for (const state of ["expected", "due", "unknown", "missed"]) {
  test("the provider shows the plan and the week's own reset when the entry is " + state, async (t) => {
    const page = example("BudgetsPage");
    const pool = page.division.pools[0];
    const entry = pool["expected-reset"];
    const live = state === "expected" || state === "due";
    entry.state = state;
    if (state !== "expected") page.at = new Date(Date.parse(entry.at) + (state === "due" ? 1 : 3) * 3600000).toISOString();
    if (!live) pool["plan-until"] = pool["resets-at"];
    const { root, find } = await mount(t, { respond(action) {
      if (action === "budgets") return { result: { result: page } };
    } });
    const lane = root.querySelector(".b-lane");
    assert.equal(!!lane.querySelector(".b-expected"), live);
    find("provider-open-claude").click();
    const notice = lane.querySelector(".b-expected");
    assert.equal(notice.classList.contains("b-warning"), state === "missed");
    assert.ok(lane.textContent.includes("Resets " + formatShortTime(pool["resets-at"])));
    const tip = lane.querySelector(".b-tip").textContent;
    assert.ok(tip.includes("Even pace " + pool["even-pace"] + "%"));
    assert.ok(tip.includes("Forecast " + pool.forecast + "%"));
    const row = root.querySelector(".b-reading .b-end");
    if (live) {
      assert.match(notice.textContent, /^Reset expected /u);
      assert.ok(notice.textContent.endsWith(formatClockTime(pool["plan-until"])));
      assert.ok(tip.includes(notice.textContent));
      assert.doesNotMatch(tip, /Resets in/u);
      assert.match(row.textContent, /by expected reset/u);
    } else {
      assert.equal(notice.textContent, state === "missed" ? "Expected reset did not come" : "Expected reset not confirmed");
      assert.match(tip, /Resets in/u);
      assert.match(row.textContent, /by reset/u);
    }
  });
}

function checkBar(root, fable) {
  const blocks = [...root.querySelectorAll(".d-lanes")].filter((el) => el.childElementCount);
  assert.ok(blocks.length > 1);
  for (const block of blocks) {
    assert.equal(block.childElementCount, fable ? 2 : 1);
    assert.equal(!!block.querySelector('.d-lane[title*="Fable"]'), fable);
  }
}

test("Fable appears across the ordinary week's bar only while Claude's column is open", async (t) => {
  const { root, find } = await mount(t);
  checkBar(root, false);
  find("provider-open-claude").click();
  checkBar(root, true);
  find("provider-open-claude").click();
  checkBar(root, false);
  find("pool-tab-claude/7d").click();
  checkBar(root, false);
});

test("one budget running out on Fable first adds its line to every block", async (t) => {
  const page = example("BudgetsPage");
  page.division.budgets[1].pools[1].own["runs-out-at"] = "2027-03-08T10:00:00Z";
  const { root, find } = await mount(t, { width: 390, respond(action) {
    if (action === "budgets") return { result: { result: page } };
  } });
  checkBar(root, true);
  find("pool-tab-claude/7d").click();
  checkBar(root, true);
});

test("choosing Claude also shows Fable when the provider reaches that limit first", async (t) => {
  const page = example("BudgetsPage");
  page.division.pools[1]["reaches-reserve-at"] = "2027-03-08T10:00:00Z";
  const { root, find } = await mount(t, { respond(action) {
    if (action === "budgets") return { result: { result: page } };
  } });
  checkBar(root, false);
  find("pool-tab-claude/7d").click();
  checkBar(root, true);
});

test("one provider share previews and saves every pool, including the inner one", async (t) => {
  const page = example("BudgetsPage");
  const { find, root, calls, win } = await mount(t, { respond(action, payload) {
    if (action === "budgets") return { result: { result: page } };
    if (action === "shares.preview") {
      const effect = example("Effect");
      effect.division = structuredClone(page.division);
      effect.changes = payload.changes.map((change) => ({ ...change, from: 40, to: change.share, left: null }));
      for (const change of effect.changes) delete change.share;
      for (const pool of effect.division.budgets[1].pools) Object.assign(pool, { share: 42, differs: true });
      return { result: { result: effect } };
    }
    if (action === "shares.save") return { result: { result: { "undo-until": null, division: page.division } } };
  } });
  find("pool-tab-claude/7d").click();
  const key = "bar-share-budget:" + checkout;
  find(key).click();
  const field = find(key + "-input");
  field.value = "42";
  field.dispatchEvent(new win.Event("input", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const preview = calls.find(({ action }) => action === "shares.preview");
  assert.deepEqual(preview.payload.changes, ["claude/7d", "claude/7d-fable"].map((pool) => ({ pool, target: { kind: "budget", budget: checkout }, share: 42 })));
  assert.match(root.querySelector('[id="row-' + checkout + '"]').textContent, /of 42%/u);
  root.querySelector("[data-action=save-shares]").click();
  await tick();
  assert.deepEqual(calls.find(({ action }) => action === "shares.save").payload.changes, preview.payload.changes);
});

for (const scope of ["provider", "budget"]) {
  test("a share set only on the inner pool can be restored for the " + scope, async (t) => {
    const page = example("BudgetsPage");
    Object.assign(page.division.budgets[1].pools[1], { share: 43, differs: true });
    const { find, root, calls } = await mount(t, { respond(action) {
      if (action === "budgets") return { result: { result: page } };
      if (action === "shares.preview") return { result: { result: example("Effect") } };
    } });
    find("pool-tab-claude/7d").click();
    if (scope === "budget") find("bar-share-budget:" + checkout).click();
    const label = scope === "budget" ? "Same as everywhere" : "Same shares as every provider";
    const reset = [...root.querySelectorAll("button")].find((b) => b.textContent.startsWith(label));
    reset.click();
    await tick();
    const preview = calls.find(({ action }) => action === "shares.preview");
    assert.deepEqual(preview.payload.changes, ["claude/7d", "claude/7d-fable"].map((pool) => ({ pool, target: { kind: "budget", budget: checkout }, share: null })));
  });
}

test("a service from before the four pages tells the person what to update", async (t) => {
  const { root, calls } = await mount(t, { path: "", respond() {
    return { result: { refused: { code: "invalid-call", message: "No such action" } } };
  } });
  assert.deepEqual(calls.map((call) => call.action), ["notifications", "budgets"]);
  assert.match(root.textContent, /Update the Broam service/u);
});
