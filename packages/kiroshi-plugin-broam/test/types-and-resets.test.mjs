// The forms on Budgets for types of work, for a reset that a person expects, and for separate shares of one provider's allowances.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";

import { formForLimit } from "../src/frontend/old-limit.mjs";
import { createBackendCallOperation, makeOverview, WS_BUILD } from "./fixtures.mjs";
import { pageFixture } from "./page-fixture.mjs";

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const [CLAUDE, FABLE, CODEX, GEMINI, OTHER] = ["claude/7d", "claude/7d-fable", "codex/7d", "antigravity/gemini-weekly", "antigravity/3p-weekly"];

/** The fixture's week with Fable's limit and Antigravity's second allowance beside the others. */
function makeWeek(overrides) {
  const data = makeOverview(overrides);
  const { division } = data;
  const add = (from, pool) => {
    division.pools.splice(division.pools.findIndex(({ id }) => id === from) + 1, 0, { ...structuredClone(division.pools.find(({ id }) => id === from)), ...pool });
    for (const one of [...division.budgets, division.reserve]) one.pools.splice(one.pools.findIndex((on) => on.pool === from) + 1, 0, { ...structuredClone(one.pools.find((on) => on.pool === from)), pool: pool.id });
  };
  add(CLAUDE, { id: FABLE, name: "Claude Fable", window: "7d-fable", inside: { pool: CLAUDE, part: 50 } });
  add(GEMINI, { id: OTHER, name: "Claude and GPT models", "full-name": "Antigravity's Claude and GPT models", window: "3p-weekly" });
  return data;
}

async function mount(t, data, { preview = null, lastWeek = [] } = {}) {
  const { default: plugin } = await import("../src/frontend.mjs?" + encodeURIComponent(t.name));
  const win = new Window({ width: 1280, height: 900 });
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    win.close();
  });
  const element = win.document.createElement("div");
  win.document.body.append(element);
  const calls = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload: structuredClone(payload) });
    if (action.endsWith(".preview")) {
      const { division } = pageFixture(data, "budgets");
      const { refused, ...given } = preview?.(payload) ?? {};
      if (refused) return { result: { refused } };
      const effect = { division, budget: null, changes: [], notes: [], opens: [], closes: [], covers: [], offers: [], "ends-limits": [], ...given };
      return { result: { result: effect } };
    }
    if (["budgets", "budget", "choices", "notifications"].includes(action)) {
      const result = pageFixture(data, action, payload);
      if (action === "choices") for (const type of result["work-types"]) if (type["work-type"] === "dependency-updates") type["last-week"] = lastWeek;
      return { result: { result } };
    }
    return { result: { result: { "undo-until": null, ...(action === "budget.add" ? { budget: "new" } : {}) } } };
  });
  plugin.contributions.find((item) => item.point === "sidebar-page").mount({
    element, scope: { location: { path: "budgets", search: {} } }, signal: controller.signal, host: { callOperation, getSettings: () => ({}), navigate() {} },
  });
  await tick();
  const root = element.shadowRoot;
  const find = (key) => root.querySelector(`[data-focus="${key}"]`);
  const button = (text) => [...root.querySelectorAll("button")].find((one) => one.textContent.trim() === text);
  const press = async (text) => {
    button(text).click();
    await tick();
  };
  const fill = async (el, value, kind = "input") => {
    el.value = value;
    el.dispatchEvent(new win.Event(kind, { bubbles: true }));
    await tick(200);
  };
  const sent = (action) => calls.filter((call) => call.action === action).map(({ payload: { "change-id": _, revision: __, ...rest } }) => rest);
  return { root, find, button, press, fill, sent, win };
}

test("a new budget covers types of work or places, never both, and is called by what it covers", async (t) => {
  const { root, find, press, fill, sent, button } = await mount(t, makeWeek(), { lastWeek: [{ pool: CLAUDE, used: 5.6 }, { pool: CODEX, used: 10 }] });
  await press("Add budget");
  assert.deepEqual([...root.querySelectorAll("form .f-head [aria-pressed]")].map((one) => [one.textContent, one.getAttribute("aria-pressed")]), [["Projects and epics", "true"], ["Type of work", "false"]]);
  find(`add-cov-chk-pr:${WS_BUILD}/project-deps`).click();
  await press("Type of work");
  assert.equal(root.querySelector(`[data-focus^="add-cov-chk-pr:"]`), null);
  assert.equal(find("af-in"), null, "a budget for types of work is a part of nothing");
  find("add-cov-chk-wt:dependency-updates").click();
  await tick();
  assert.equal(find("af-name").placeholder, "Dependency updates");
  assert.deepEqual([...root.querySelectorAll(".f-seen dl > div")].map((row) => row.textContent), ["Claude5.6%", "Codex10%", "Gemini models0%", "Claude and GPT models0%"], "no line for what is a part of Claude's week");
  await press("Never borrows");
  await fill(find("af-share"), "10");
  await press("Add budget");
  assert.deepEqual(sent("budget.add"), [{ budget: { name: "Dependency updates", product: null, share: 10, covers: [{ kind: "work-type", "work-type": "dependency-updates" }], "never-borrows": true } }]);

  // What was chosen of the other kind is there again.
  await press("Add budget");
  find(`add-cov-chk-pr:${WS_BUILD}/project-deps`).click();
  await press("Type of work");
  await press("Projects and epics");
  assert.equal(find(`add-cov-chk-pr:${WS_BUILD}/project-deps`).checked, true);
  assert.ok(button("Add budget"));
});

test("an epic without a budget can be ticked, and is then what the budget is for", async (t) => {
  const planned = [{ owner: "storefront/gift-cards", name: "Gift cards", estimate: null }];
  const { find, press, sent } = await mount(t, makeWeek({ planned }));
  await press("Add budget");
  find("add-cov-chk-ep:storefront/gift-cards").click();
  await tick(60);
  assert.equal(find("af-in"), null);
  await press("Add budget");
  assert.deepEqual(sent("budget.add"), [{ budget: { name: "Gift cards", product: null, owner: "storefront/gift-cards", share: 5, covers: [] } }]);
});

test("the form of a budget sets its share and switches with the rest, and sends only what was changed", async (t) => {
  const { root, find, press, fill, sent } = await mount(t, makeWeek());
  find("twist-billing").click();
  await tick();
  await press("Edit budget");
  assert.equal(root.querySelector("form.b-place").getAttribute("aria-label"), "Edit Billing");
  await fill(find("ef-share-billing-slider"), "12");
  assert.equal(find("ef-share-billing").value, "12");
  root.querySelector("form.b-place [role=switch][aria-checked=false]").click();
  await tick();
  await press("Save");
  const [{ covers, ...rest }] = sent("budget.edit");
  assert.ok(covers.length > 0);
  assert.deepEqual(rest, { budget: "billing", name: "Billing", share: 12, "never-borrows": true });
});

test("the open row has both switches, also for Unassigned", async (t) => {
  const { root, find, sent } = await mount(t, makeWeek());
  find("twist-unassigned").click();
  await tick();
  const switches = [...root.querySelectorAll(".b-detail [role=switch]")];
  assert.deepEqual(switches.map((one) => one.textContent), ["Lends unused share", "Never borrows"]);
  switches[1].click();
  await tick();
  assert.deepEqual(sent("lending.save"), [{ budget: "unassigned", "never-borrows": true }]);
});

test("the form for an old limit begins with its shares, lowered to what is free", () => {
  const division = (free, only = {}) => ({
    pools: [CLAUDE, CODEX, GEMINI].map((id) => ({ id, name: id })),
    budgets: [{ id: "unassigned", share: free, pools: [CLAUDE, CODEX, GEMINI].map((pool) => ({ pool, share: only[pool] ?? free })) }],
  });
  const of = (share, exceptions, there) => {
    const form = formForLimit({ "work-type": "dependency-updates", name: "Dependency updates", share, exceptions: Object.entries(exceptions).map(([pool, one]) => ({ pool, share: one })) }, there);
    assert.deepEqual([form.name, form.neverBorrows, form.covers], ["Dependency updates", true, [{ kind: "work-type", "work-type": "dependency-updates" }]]);
    return [form.shareText, Object.fromEntries(form.exceptions.map(({ pool, share: one }) => [pool, one])), form.lowered.map(({ pool, share: one, was }) => `${pool ?? "all"} ${one} was ${was}`)];
  };
  assert.deepEqual(of(10, {}, division(25)), ["10", {}, []], "ours");
  assert.deepEqual(of(3, { [CODEX]: 5 }, division(25, { [CODEX]: 4 })), ["3", { [CODEX]: 4 }, [`${CODEX} 4 was 5`]]);
  assert.deepEqual(of(10, {}, division(25, { [CODEX]: 4 })), ["10", {}, [`${CODEX} 4 was 10`]], "the general share comes to what is left there");
  assert.deepEqual(of(10, {}, division(6)), ["6", {}, ["all 6 was 10"]]);
  assert.deepEqual(of(10, {}, division(6, { [GEMINI]: 12 })), ["6", { [GEMINI]: 10 }, ["all 6 was 10"]]);
  assert.deepEqual(of(null, { [CODEX]: 20 }, division(25)), ["20", {}, []], "on some providers alone, the largest is the general one");
  assert.deepEqual(of(null, { [CODEX]: 20, [CLAUDE]: 5 }, division(25)), ["20", { [CLAUDE]: 5 }, []]);
  assert.deepEqual(of(0, {}, division(25)), ["0", {}, []]);
});

test("a person enters, changes, moves and removes an expected reset, and hears why a time cannot be", async (t) => {
  const data = makeWeek();
  const pool = (id) => data.division.pools.find((one) => one.id === id);
  const { root, find, button, press, fill, sent } = await mount(t, data);
  find("provider-open-codex").click();
  await press("Expect a reset");
  assert.equal(find("reset-target-codex"), null, "Codex has one limit");
  for (const [time, error] of [["soon", /^A time, such as 18:00$/u], ["0:00", /^Later than today /u]]) {
    await fill(find("reset-time-codex"), time);
    await press("Save");
    assert.match(root.querySelector(".x-form [role=alert]").textContent, error);
  }
  const last = find("reset-day-codex").options.length - 1;
  await fill(find("reset-day-codex"), find("reset-day-codex").options[last].value, "change");
  await fill(find("reset-time-codex"), "23:59");
  await press("Save");
  assert.match(root.querySelector(".x-form [role=alert]").textContent, /^Before .*, when the week resets$/u);
  assert.deepEqual(sent("reset.expect"), []);
  await fill(find("reset-day-codex"), find("reset-day-codex").options[1].value, "change");
  await fill(find("reset-time-codex"), "0100");
  await press("Save");
  const [{ resets: [{ pool: id, at }] }] = sent("reset.expect");
  const when = new Date(at);
  assert.deepEqual([id, when.getHours(), when.getMinutes(), when > new Date(data.at), when < new Date(pool(CODEX)["resets-at"])], [CODEX, 1, 0, true, true]);

  // Claude's whole week has one, and then Fable offers none of its own.
  const entry = { at: "2027-03-07T07:00:00Z", state: "missed", pool: CLAUDE, by: "Ana Lee" };
  Object.assign(pool(CLAUDE), { "expected-reset": entry });
  Object.assign(pool(FABLE), { "expected-reset": entry });
  await press("Undo").catch(() => {});
  root.ownerDocument.dispatchEvent(new (root.ownerDocument.defaultView.Event)("visibilitychange"));
  await tick(60);
  find("provider-open-claude").click();
  await tick();
  const claude = root.querySelectorAll(".b-pool")[0];
  assert.equal(claude.textContent.includes("Expect a reset"), false);
  assert.equal(claude.querySelectorAll(".b-expected").length, 1, "one line for the one entry");
  await press("Expected reset did not come");
  assert.equal(find("reset-time-claude").value, "");
  assert.deepEqual([...find("reset-target-claude").options].map((one) => one.textContent), ["The whole week", "Fable"]);
  await press("Remove");
  assert.deepEqual(sent("reset.expect").at(-1), { resets: [{ pool: CLAUDE, at: null }] });
  assert.ok(button("Add promotion"));
});

test("one entry can be for both allowances of Antigravity", async (t) => {
  const { find, press, fill, sent } = await mount(t, makeWeek());
  find("provider-open-antigravity").click();
  await press("Expect a reset");
  assert.deepEqual([...find("reset-target-antigravity").options].map((one) => one.textContent), ["Gemini models", "Claude and GPT models", "Both"]);
  await fill(find("reset-target-antigravity"), "all", "change");
  await fill(find("reset-day-antigravity"), find("reset-day-antigravity").options[1].value, "change");
  await fill(find("reset-time-antigravity"), "1");
  await press("Save");
  assert.deepEqual(sent("reset.expect")[0].resets.map(({ pool }) => pool), [GEMINI, OTHER]);
});

test("each of Antigravity's allowances can have another share, and nothing shows while they are the same", async (t) => {
  const data = makeWeek();
  const { root, find, button, press, fill, sent } = await mount(t, data, { preview: ({ changes }) => ({ changes: changes.map(({ target, pool, share }) => ({ target, pool, from: 20, to: share ?? 20, left: { budget: { id: "unassigned", name: "Unassigned" }, share: 10 } })) }) });
  const open = async (id) => {
    find("provider-open-" + id).click();
    await tick();
  };
  await open("claude");
  assert.equal(button("Separate shares"), undefined, "Fable is a part of Claude's week");
  await open("antigravity");
  assert.equal(root.querySelector('[data-focus^="split-line-"]'), null);
  await press("Separate shares");
  await fill(find("split-target-antigravity"), "budget:billing", "change");
  const now = Number(find("split-" + GEMINI).value);
  await fill(find("split-" + GEMINI), String(now + 5));
  await press("Save");
  assert.deepEqual(sent("shares.save"), [{ changes: [{ target: { kind: "budget", budget: "billing" }, pool: GEMINI, share: now + 5 }] }]);

  const on = data.division.budgets.find(({ id }) => id === "billing").pools.find(({ pool }) => pool === GEMINI);
  Object.assign(on, { share: now + 5, differs: true });
  root.ownerDocument.dispatchEvent(new (root.ownerDocument.defaultView.Event)("visibilitychange"));
  await tick(60);
  const line = find("split-line-antigravity-budget:billing");
  assert.equal(line.textContent, `Billing: ${now + 5}% of Gemini models, ${now}% of Claude and GPT models`);
  line.click();
  await tick();
  await press("Same shares as every provider");
  await tick(200);
  await press("Save");
  assert.deepEqual(sent("shares.save").at(-1), { changes: [GEMINI, OTHER].map((pool) => ({ target: { kind: "budget", budget: "billing" }, pool, share: null })) });
});

/** Gives a budget another share of Antigravity's second allowance, as Broam then says it. */
function separate(data, id, second) {
  const budget = data.division.budgets.find((one) => one.id === id);
  const on = budget.pools.find(({ pool }) => pool === OTHER);
  Object.assign(on, { share: second, differs: true });
  on.own.share = second - (budget.share - budget["share-beside-epics"]);
  return budget.pools.find(({ pool }) => pool === GEMINI).share;
}

test("with Antigravity chosen, an edge moves only between budgets with one share, and a block with two says both and leads to them", async (t) => {
  const data = makeWeek();
  const tops = data.division.budgets.filter(({ id, product }) => !product && id !== "unassigned").map(({ id }) => id);
  assert.deepEqual(tops, ["storefront", "billing"]);
  const first = separate(data, "billing", 3);
  const { root, find, press, sent } = await mount(t, data);
  const edges = () => [...root.querySelectorAll("[role=slider]")].map((edge) => [edge.dataset.focus.replace(/^edge-(?:budget:)?/u, ""), edge.disabled]);
  const all = [["storefront/checkout-epic", false], ["storefront", false], ["billing", false], ["reserve", false]];
  assert.deepEqual(edges(), all, "the common share is one for every provider");
  find("pool-tab-" + GEMINI).click();
  await tick();
  assert.deepEqual(edges(), [["storefront/checkout-epic", false], ["storefront", true], ["reserve", false]], "the edge before the two shares rests, and they have none");
  for (const edge of root.querySelectorAll("[role=slider]")) {
    const [min, now, max] = ["min", "now", "max"].map((name) => Number(edge.getAttribute("aria-value" + name)));
    assert.ok(min <= now && now <= max, `${edge.dataset.focus}: ${min} ${now} ${max}`);
  }
  for (const key of ["ArrowRight", "ArrowLeft", "End"]) find("edge-budget:storefront").dispatchEvent(new (root.ownerDocument.defaultView.KeyboardEvent)("keydown", { key, bubbles: true }));
  find("edge-budget:storefront").dispatchEvent(new (root.ownerDocument.defaultView.MouseEvent)("pointerdown", { bubbles: true, button: 0 }));
  await tick(200);
  assert.deepEqual(sent("shares.preview"), []);

  assert.equal(find("bar-share-budget:billing"), null);
  const both = find("bar-separate-budget:billing");
  assert.equal(both.textContent, `${first}% / 3%`);
  assert.equal(both.getAttribute("aria-label"), `Billing’s shares: ${first}% of Antigravity's Gemini models and 3% of Antigravity's Claude and GPT models. Change`);
  both.click();
  await tick();
  assert.equal(find("split-target-antigravity").value, "budget:billing");
  assert.deepEqual([find("split-" + GEMINI).value, find("split-" + OTHER).value], [String(first), "3"]);
  assert.equal(find("provider-open-antigravity").getAttribute("aria-expanded"), "true");

  // With the same share again nothing of it is left.
  separate(data, "billing", first);
  await press("Cancel");
  root.ownerDocument.dispatchEvent(new (root.ownerDocument.defaultView.Event)("visibilitychange"));
  await tick(60);
  assert.deepEqual(edges(), all);
  assert.equal(root.querySelector('[data-focus^="bar-separate-"]'), null);
});

test("the largest share that fits keeps the provider that is chosen, also when its second allowance has less left", async (t) => {
  const data = makeWeek();
  const target = { kind: "budget", budget: "billing" };
  const preview = ({ changes }) => {
    const over = changes.find(({ pool, share }) => pool === OTHER && share > 22);
    if (over) return { refused: { code: "share-too-large", message: "At most 22%", limit: { target, pool: OTHER, share: 22 } } };
    return { changes: changes.map(({ pool, share }) => ({ target, pool, from: 15, to: share, left: null })) };
  };
  const { root, find, press, fill, sent } = await mount(t, data, { preview });
  find("pool-tab-" + GEMINI).click();
  await tick();
  find("bar-share-budget:billing").click();
  await tick();
  await fill(find("bar-share-budget:billing-input"), "40");
  await press("Use 22%");
  assert.equal(find("pool-tab-" + GEMINI).getAttribute("aria-pressed"), "true");
  assert.ok(root.querySelector(".d-one"), "the bar stays with the one provider");
  await press("Save");
  assert.deepEqual(sent("shares.save"), [{ changes: [GEMINI, OTHER].map((pool) => ({ target, pool, share: 22 })) }]);
});

test("a name that another budget has is said at the name, and a covered type still says where it is", async (t) => {
  const data = makeWeek();
  data["work-types"].find((type) => type["work-type"] === "dependency-updates")["covered-by"] = "billing";
  const message = "There is a budget Dependency updates already.";
  const { root, find, press } = await mount(t, data, { preview: ({ budget }) => (budget.name === "Dependency updates" ? { refused: { code: "budget-exists", message } } : {}) });
  await press("Add budget");
  await press("Type of work");
  find("add-cov-chk-wt:dependency-updates").click();
  await tick(60);
  assert.equal(find("af-name").getAttribute("aria-invalid"), "true");
  assert.equal(find("af-name").parentElement.querySelector("[role=alert]").textContent, message);
  assert.equal(find("af-share").hasAttribute("aria-invalid"), false);
  assert.doesNotMatch(root.querySelector("#af-says").textContent, /already/u);
  assert.match(find("add-cov-chk-wt:dependency-updates").closest("li").textContent, /In Billing$/u);
});
