// What needs a person: the dot on the icon, the Notifications page and the Environments page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { createBackendCallOperation } from "./fixtures.mjs";
import { SPEC_API } from "./openapi.mjs";

process.env.TZ = "UTC"; // What is today depends on where the person is.

const settle = async () => {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};
const example = (name) => structuredClone(SPEC_API.components.schemas[name].examples[0]);
const EXAMPLES = { budgets: "BudgetsPage", budget: "OpenBudget", choices: "Choices", notifications: "NotificationList", environments: "EnvironmentsPage", report: "Report" };
const MINUTE = 60_000;
let loads = 0;

/** The plugin in a window of its own, with a Broam that answers from the definition's examples unless `answer` says otherwise. */
async function start(t, { answer = () => null, settings = {} } = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.parse("2027-03-07T10:00:00Z") });
  const win = new Window({ width: 1280, height: 900 });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.document = doc;
  const { default: plugin } = await import(`../src/frontend.mjs?notices-${(loads += 1)}`);
  const point = plugin.contributions.find((one) => one.point === "sidebar-page");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    win.close();
    delete globalThis.document;
  });
  const calls = [];
  const dots = [];
  const locations = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload });
    return (await answer(action, payload)) ?? { result: { result: example(EXAMPLES[action]) } };
  });
  const host = { callOperation, getSettings: () => settings, navigate: ({ path, search }, options) => locations.push([path, search, options.replace]) };
  const reads = () => calls.filter(({ action }) => action === "notifications").length;
  return {
    calls, dots, locations, controller, win, reads,
    observe: async (signal = controller.signal) => {
      point.observeDot({ ...host, signal, setDot: (...all) => dots.push(all) });
      await settle();
    },
    mount: async (path, search = {}) => {
      const element = win.document.createElement("div");
      win.document.body.append(element);
      const view = point.mount({ element, host, signal: controller.signal, scope: { location: { path, search } } });
      await settle();
      const root = element.shadowRoot;
      return { view, root, press: async (selector) => { root.querySelector(selector).click(); await settle(); } };
    },
    // In steps, so that an answer comes before the next look at the clock, as it does in a window.
    passes: async (ms) => { for (let left = ms; left > 0; left -= 5_000) { t.mock.timers.tick(5_000); await settle(); } },
    sees: async (visibilityState) => { doc.visibilityState = visibilityState; doc.dispatchEvent(new Event("visibilitychange")); await settle(); },
  };
}
const answering = (notifications, more = 0) => ({ result: { result: { ...example("NotificationList"), notifications, more } } });
const entries = () => example("NotificationList").notifications;
const unreachable = { error: { code: "wyrd.broam/backend_failed", message: "Broam did not answer." } };

test("the dot is on while there is an entry and says what it is, and goes with the last one", async (t) => {
  let list = entries();
  const plugin = await start(t, { answer: (action) => (action === "notifications" ? answering(list, list.length === 6 ? 2 : 0) : null) });
  await plugin.observe();
  assert.deepEqual(plugin.dots, [[true, "8 things need you"]]);
  for (const [next, said] of [[list.slice(0, 2), [true, "2 things need you"]], [list.slice(1, 2), [true, "Codex on build-box isn’t held to budgets"]], [[], [false]]]) {
    list = next;
    await plugin.passes(MINUTE);
    assert.deepEqual(plugin.dots.at(-1), said);
  }
  assert.equal(plugin.reads(), 4, "one question a minute");
});

test("while Broam is away the dot stays as it was, a window still asks once a minute, and the dot is right with the next answer", async (t) => {
  let list = entries();
  let gone = false;
  const plugin = await start(t, { answer: () => (gone ? unreachable : answering(list)) });
  await plugin.observe();
  gone = true;
  for (let minute = 0; minute < 5; minute += 1) await plugin.passes(MINUTE);
  assert.deepEqual(plugin.dots, [[true, "6 things need you"]], "no change, so no blink");
  assert.equal(plugin.reads(), 6, "a question that fails counts as asked");
  gone = false;
  list = [];
  await plugin.passes(MINUTE);
  assert.deepEqual(plugin.dots.at(-1), [false]);
});

test("a refusal that passes, such as one after a start of Broam, leaves the dot, and a connection that somebody took away does not", async (t) => {
  let next = answering(entries());
  const plugin = await start(t, { answer: () => next });
  await plugin.observe();
  next = { result: { refused: { code: "cannot-check", message: "Broam cannot read the key yet." } } };
  await plugin.passes(3 * MINUTE);
  assert.deepEqual([plugin.dots.length, plugin.reads()], [1, 4]);
  next = { error: { code: "denied", message: "Broam is not connected." } };
  await plugin.passes(MINUTE);
  assert.deepEqual(plugin.dots.at(-1), [false]);
});

test("a window that nobody sees asks nothing, and asks when it is seen again", async (t) => {
  const plugin = await start(t);
  await plugin.observe();
  await plugin.sees("hidden");
  await plugin.passes(30 * MINUTE);
  assert.equal(plugin.reads(), 1);
  await plugin.sees("visible");
  assert.equal(plugin.reads(), 2);
  await plugin.sees("hidden");
  await plugin.sees("visible");
  assert.equal(plugin.reads(), 2, "what was just read is still right");
  plugin.controller.abort();
  await plugin.passes(30 * MINUTE);
  assert.equal(plugin.reads(), 2, "a dot that ended asks no more");
});

test("a change asks at once, and the answer to an earlier question counts for nothing then", async (t) => {
  const waiting = [];
  const plugin = await start(t, { answer(action) {
    if (action === "notifications") return waiting.length ? new Promise((resolve) => waiting.push(resolve)) : (waiting.push(null), answering(entries()));
    return action === "reset.expect" ? { result: { result: { "undo-until": "2027-03-07T10:10:00Z" } } } : null;
  } });
  await plugin.observe();
  const { root, press } = await plugin.mount("notifications");
  await plugin.passes(MINUTE);
  await press('[data-action="reset.expect"]');
  assert.equal(waiting.length, 3, "the change is asked about once, and not by the page and the dot each");
  waiting[2](answering([]));
  await settle();
  waiting[1](answering(entries()));
  await settle();
  assert.deepEqual([plugin.dots.at(-1), root.querySelectorAll(".n-list > li").length], [[false], 0]);
});

test("the open page and the dot show one answer, whoever it is for, and nothing that is over", async (t) => {
  let list = entries();
  let gone = false;
  const plugin = await start(t, { answer: (action) => (gone ? unreachable : action === "notifications" ? answering(list) : null) });
  await plugin.observe();
  const { root, press } = await plugin.mount("notifications");
  const shown = () => [plugin.dots.at(-1)[0], Number(root.querySelector(".b-badge")?.textContent ?? 0), root.querySelectorAll(".n-list > li").length];
  assert.deepEqual([shown(), plugin.reads()], [[true, 6, 6], 1], "the page that opens takes what is known");
  await plugin.passes(10 * MINUTE);
  assert.equal(plugin.reads(), 11);
  list = [];
  await plugin.passes(MINUTE);
  assert.deepEqual(shown(), [false, 0, 0]);
  gone = true;
  await plugin.passes(MINUTE);
  assert.match(root.textContent, /Broam can’t be reached\./u, "a question that failed is told to the page too");
  await plugin.passes(3 * MINUTE);
  await plugin.sees("visible");
  assert.equal(plugin.reads(), 16);
  gone = false;
  list = entries();
  await press('[data-focus="retry-overview-btn"]');
  assert.deepEqual([shown(), plugin.reads()], [[true, 6, 6], 17], "a person who presses Retry does not wait");
  assert.doesNotMatch(root.textContent, /can’t be reached\./u);
});

test("opening Notifications or coming back to it asks nothing within the minute, also while Broam is away", async (t) => {
  const plugin = await start(t, { answer: (action) => (action === "notifications" ? unreachable : null) });
  await plugin.observe();
  const { root, press } = await plugin.mount("notifications");
  await press('[data-focus="tab-environments"]');
  await press('[data-focus="tab-notifications"]');
  await plugin.mount("");
  assert.equal(plugin.reads(), 1);
  assert.match(root.textContent, /Broam can’t be reached\./u);
  assert.deepEqual(plugin.locations.at(-1), ["budgets", {}, true]);
});

test("another person who signs in gets a dot of their own, and a sign-out leaves none", async (t) => {
  let caller = "the-first-person-that-signed-in";
  const plugin = await start(t, { answer: () => ({ result: { result: { ...example("NotificationList"), caller } } }) });
  await plugin.observe();
  caller = "the-second-person-that-signed-in";
  await plugin.passes(MINUTE);
  assert.deepEqual(plugin.dots.map(([on]) => on), [true, false, true]);
});

test("the open page and the dot ask once for both, and the icon opens Notifications while the dot is on", async (t) => {
  let list = entries();
  const plugin = await start(t, { answer: (action) => (action === "notifications" ? answering(list) : null) });
  await plugin.observe();
  const budgets = await plugin.mount("budgets");
  assert.equal(budgets.root.querySelector(".b-badge").textContent, "6");
  await plugin.passes(MINUTE);
  assert.equal(plugin.reads(), 2);
  await plugin.mount("");
  assert.deepEqual(plugin.locations, [["notifications", {}, true]]);
  list = [];
  await plugin.passes(MINUTE);
  assert.deepEqual([plugin.dots.at(-1), budgets.root.querySelector(".b-badge")], [[false], null]);
  await plugin.mount("");
  assert.deepEqual(plugin.locations.at(-1), ["budgets", {}, true]);
});

test("each entry says what it is about and leads to where it is dealt with", async (t) => {
  const plugin = await start(t);
  const { root } = await plugin.mount("notifications");
  const rows = [...root.querySelectorAll(".n-list > li")].map((row) => [row.querySelector("b").textContent, row.querySelector(".n-facts").textContent.replaceAll(/\d\d:\d\d/gu, "00:00"), [...row.querySelectorAll("button")].map((button) => button.textContent)]);
  assert.deepEqual(rows, [
    ["Claim a Fable reset", "The reset expires Mon 00:00.", ["Open Claude"]],
    ["Codex on build-box isn’t held to budgets", "3 turns since 00:00 started without asking.", ["Copy repair command"]],
    ["old-studio can’t be reached", "No answer since 26 February.", ["Open environment"]],
    ["The Codex reset did not come", "Expected 00:00. The week resets Mon 00:00.", ["Set a new time", "Remove"]],
    ["Dependency updates is still limited to 3%", "Set before the update. 5% on Codex.", ["Add budget", "Drop the limit"]],
    ["Invoices is planned and has no budget", "Estimate 12% of Claude.", ["Add budget", "Finish epic"]],
  ]);
  const led = [];
  for (const [index] of rows.entries()) {
    const button = root.querySelectorAll(".n-list > li")[index]?.querySelector('[data-action="go"]');
    if (!button) continue;
    button.click();
    led.push(plugin.locations.at(-1).slice(0, 2));
    await settle();
    root.querySelector('[data-focus="tab-notifications"]').click();
    await settle();
  }
  assert.deepEqual(led, [
    ["budgets", { open: "claude" }],
    ["environments", { environment: "2f9d1c52-0b1f-4a37-9f1d-8b7a6c5d4e3f" }],
    ["budgets", { open: "codex", from: "reset-missed:codex/7d" }],
    ["budgets", { from: "old-limit:dependency-updates" }],
    ["budgets", { from: "epic-planned:billing/invoices-epic" }],
  ]);
});

test("no two buttons of the page have one name", async (t) => {
  const epic = entries()[5];
  const plugin = await start(t, { answer: (action) => (action === "notifications" ? answering([...entries(), { ...epic, id: "epic-planned:billing/refunds-epic", text: "Refunds is planned and has no budget", epic: { ...epic.epic, owner: "billing/refunds-epic", name: "Refunds" } }]) : null) });
  const { root } = await plugin.mount("notifications");
  const names = [...root.querySelectorAll(".n-list button")].map((button) => button.getAttribute("aria-label") ?? button.textContent);
  assert.equal(new Set(names).size, names.length, names.join(" | "));
  for (const button of root.querySelectorAll(".n-list button")) assert.ok(button.getAttribute("aria-label").startsWith(button.textContent), "the name begins with what can be read on it");
});

test("an entry goes when it was dealt with, and the dot with the last one", async (t) => {
  let list = entries().slice(3);
  const changed = [];
  const plugin = await start(t, { answer(action, payload) {
    if (action === "notifications") return answering(list);
    if (!["reset.expect", "limit.end", "epic.finish"].includes(action)) return null;
    const { "change-id": _, ...rest } = payload;
    changed.push([action, rest]);
    list = list.slice(1);
    return { result: { result: { "undo-until": "2027-03-07T10:10:00Z", ...(action === "reset.expect" ? {} : { division: example("BudgetsPage").division }), ...(action === "epic.finish" ? { "counts-in": { id: "unassigned", name: "Unassigned" } } : {}) } } };
  } });
  await plugin.observe();
  const { root, press } = await plugin.mount("notifications");
  await press('[data-action="reset.expect"]');
  assert.match(root.textContent, /Expected Codex reset removed.*Undo/u);
  await press('[data-action="limit.end"]');
  await press('[data-action="finish-epic"]');
  assert.deepEqual(changed, [
    ["reset.expect", { resets: [{ pool: "codex/7d", at: null }] }],
    ["limit.end", { revision: 4, "work-type": "dependency-updates" }],
    ["epic.finish", { revision: 4, epic: "billing/invoices-epic" }],
  ]);
  assert.match(root.textContent, /Nothing needs you\./u);
  assert.deepEqual(plugin.dots.at(-1), [false], "at once, and not after a minute");
});

test("the repair command is copied and then the entry waits for the agent, and without a clipboard it shows", async (t) => {
  const plugin = await start(t);
  const copied = [];
  let works = true;
  Object.defineProperty(plugin.win.navigator, "clipboard", { configurable: true, value: { writeText: (text) => (works ? (copied.push(text), Promise.resolve()) : Promise.reject(new Error("not allowed"))) } });
  const { root, press } = await plugin.mount("notifications");
  const command = "npx @wyrd-company/broam-hook setup https://broam.example.com";
  await press('[data-action="copy-repair"]');
  assert.deepEqual(copied, [command]);
  assert.match(root.querySelector(".n-note").textContent, /^Run it on build-box\. Waiting for the next turn of Codex\./u);
  works = false;
  await press('[data-action="copy-repair"]');
  assert.equal(root.querySelector(".n-note code").textContent, command);
});

test("the address of a planned epic opens its form once, filled in, and one of an entry that is gone opens Budgets", async (t) => {
  let list = entries();
  const plugin = await start(t, { answer: (action) => (action === "notifications" ? answering(list) : action === "budget.preview" ? unreachable : null) });
  const { root, press } = await plugin.mount("budgets", { from: "epic-planned:billing/invoices-epic" });
  assert.deepEqual([root.querySelector('[data-focus="af-name"]').value, root.querySelector('[data-focus="af-share"]').value], ["Invoices", "12"]);
  await press('[data-focus="add-budget-cancel"], form .b-ghost');
  await plugin.passes(MINUTE);
  assert.equal(root.querySelector('[data-focus="af-name"]'), null, "reading the page again does not open it again");
  list = [];
  const other = await plugin.mount("budgets", { from: "epic-planned:billing/gone-epic" });
  assert.equal(other.root.querySelector('[data-focus="af-name"]'), null);
  assert.ok(other.root.querySelector(".b-table"));
});

test("an environment has one line with its problem, and a single turn without asking is none", async (t) => {
  const page = example("EnvironmentsPage");
  const [silent, asks] = [page.environments[0]["coding-agents"][1], page.environments[0]["coding-agents"][0]];
  page["unread-providers"] = [];
  page.environments.push({ ...page.environments[0], id: "b", name: "calm", "coding-agents": [asks, { ...silent, "turns-without-asking": 1 }] });
  page.environments.push({ ...page.environments[0], id: "c", name: "measured", held: false });
  page.environments.push({ ...page.environments[0], id: "d", name: "gone", "unreachable-since": "2027-02-26T11:00:00Z" });
  page.environments.push({ ...page.environments[0], id: "e", name: "restarting", "unreachable-since": "2027-03-07T09:50:00Z" });
  const plugin = await start(t, { answer: (action) => (action === "environments" ? { result: { result: page } } : null) });
  const { root, press } = await plugin.mount("environments");
  const said = [...root.querySelectorAll(".e-item")].map((row) => [row.querySelector(".e-name").textContent, row.querySelector(".e-problem").textContent.replace(/\d\d:\d\d/u, "00:00"), Boolean(row.querySelector(".b-warning")), row.querySelector("[role=switch]").getAttribute("aria-checked")]);
  assert.deepEqual(said, [["build-box", "Codex isn’t held", true, "true"], ["calm", "", false, "true"], ["measured", "", false, "false"], ["gone", "Not reached since 26 February", true, "true"], ["restarting", "Not reached since 00:00", false, "true"]]);
  await press('[data-action="ws-open"][data-workspace-id="b"]');
  const more = root.querySelector("#env-more-b");
  assert.match(more.textContent, /Claude CodeLast asked \d\d:\d\dCodex1 turn since .* started without askingT3 Codehttp:\/\/build-box:3773Xolotl keyagents\/build-boxUsed outside threadsClaude 0\.8%Disconnect$/u);
  assert.equal(more.querySelector('[data-action="copy-repair"]'), null);
  assert.match(root.textContent, /agents\/old-laptopClaude 1\.2%Join an environmentnpx @wyrd-company\/broam-hook setup/u);
});

test("disconnecting is asked for in place with Keep at hand, and the address of an environment opens its line once", async (t) => {
  const id = example("EnvironmentsPage").environments[0].id;
  const plugin = await start(t, { answer: (action) => (action === "workspace.remove" ? { result: { result: { "undo-until": "2027-03-07T10:10:00Z", division: example("BudgetsPage").division } } } : null) });
  const { root, press } = await plugin.mount("environments", { environment: id });
  const focus = () => root.activeElement?.dataset.action;
  assert.equal(focus(), "ws-open");
  await press('[data-action="ws-open"]');
  await plugin.passes(MINUTE);
  assert.equal(root.querySelector(".e-more"), null, "what a person closed stays closed");
  await press('[data-action="ws-open"]');
  await press('[data-action="ws-leave"]');
  assert.equal(focus(), "ws-keep");
  assert.equal(plugin.calls.some(({ action }) => action === "workspace.remove"), false);
  root.activeElement.dispatchEvent(new plugin.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(focus(), "ws-leave");
  await press('[data-action="ws-leave"]');
  await press('[data-action="ws-rm"]');
  assert.deepEqual(plugin.calls.find(({ action }) => action === "workspace.remove").payload.workspace, id);
  assert.match(root.textContent, /build-box disconnected.*Undo/u);
});

test("before anything has joined, Environments has the command alone", async (t) => {
  const page = { ...example("EnvironmentsPage"), environments: [], unjoined: [] };
  const plugin = await start(t, { answer: (action) => (action === "environments" ? { result: { result: page } } : null) });
  const { root } = await plugin.mount("environments");
  assert.match(root.textContent, /Join an environmentnpx @wyrd-company\/broam-hook setup https:\/\/broam\.example\.com$/u);
  assert.equal(root.querySelector(".e-list"), null);
});
