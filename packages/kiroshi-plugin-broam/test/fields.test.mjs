import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildSource } from "../scripts/build.mjs";
import definition, { buildBudgetChoices, buildWorkTypeChoices, chunkThreads } from "../src/frontend.mjs";
import { createBackendCallOperation, makeThreadView, WS_BUILD } from "./fixtures.mjs";
import { frontendExtensions } from "./kiroshi-contracts.mjs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).kiroshi;

const settle = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
};

test("frontend bundle is self-contained, up to date, and conforms to Kiroshi contract 1.4", () => {
  const source = readFileSync(new URL("../src/frontend.mjs", import.meta.url), "utf8");
  assert.equal(source, buildSource(), "src/frontend.mjs must match build.mjs output");
  assert.doesNotMatch(source, /^\s*import\b|\bimport\s*\(|\brequire\(/mu);
  assert.doesNotMatch(source, /(?:window|document)\.addEventListener/u);

  assert.equal(definition.pluginId, manifest.pluginId);
  assert.equal(definition.contractVersion, "1.4");
  const { diagnostics } = frontendExtensions.createRegistry([{ source: "test", definition, granted: manifest.uses }]);
  assert.deepEqual(diagnostics, []);
  assert.equal(definition.contributions.length, 6);
  assert.equal(new Set(definition.contributions.map((c) => c.id)).size, definition.contributions.length, "contribution ids must be unique across the plugin");

  const page = definition.contributions.find((c) => c.point === "sidebar-page");
  assert.equal(page.id, "budget");
  assert.equal(page.title, "Budget");
  assert.match(page.icon, /http:\/\/www\.w3\.org\/2000\/svg/u);
  assert.ok(new TextEncoder().encode(page.icon).length <= 8192);
  assert.equal(page.icon.match(/A10 10/gu).length, 7, "Broam's own icon has a segment for each day");
  assert.equal(definition.contributions.find((c) => c.id === "thread-budget").icon, page.icon, "Broam has one icon");

  const details = definition.contributions.find((c) => c.point === "thread-details-widget");
  assert.equal(details.id, "thread-details");
  assert.equal(details.title, "Thread details", "Kiroshi names the switch of this place with it");
  assert.equal(typeof details.mount, "function");

  const check = definition.contributions.find((c) => c.point === "message-check");
  assert.equal(check.title, "Budget");
  assert.equal(check.progress, "Checking the budget");

  const fields = definition.contributions.filter((c) => c.point === "thread-field");
  assert.deepEqual(
    fields.map(({ id, title, singular, plural, valueType, capabilities }) => ({ id, title, singular, plural, valueType, capabilities })),
    [
      { id: "thread-budget", title: "Budget", singular: "budget", plural: "budgets", valueType: "choice", capabilities: ["display", "group", "filter"] },
      { id: "work-type", title: "Type of work", singular: "type of work", plural: "types of work", valueType: "choice", capabilities: ["group", "filter"] },
    ],
  );
  for (const field of fields) {
    assert.match(field.icon, /http:\/\/www\.w3\.org\/2000\/svg/u);
    assert.ok(field.choices.length >= 1 && field.choices.length <= 50);
  }
});

test("chunkThreads splits by 100-thread cap and 60,000-byte UTF-8 payload cap", () => {
  assert.deepEqual(chunkThreads([]), [[]]);

  const many = Array.from({ length: 205 }, (_, i) => ({ environmentId: WS_BUILD, threadId: `t-${i}` }));
  const byCount = chunkThreads(many);
  assert.deepEqual(byCount.map((c) => c.length), [100, 100, 5]);
  for (const chunk of byCount) {
    assert.ok(new TextEncoder().encode(JSON.stringify({ threads: chunk })).length <= 60_000);
  }

  // Multi-byte UTF-8 thread IDs (~4,000 bytes each -> must split well before 100 threads).
  const wideId = "é".repeat(2000);
  const heavy = Array.from({ length: 20 }, (_, i) => ({ environmentId: WS_BUILD, threadId: `${wideId}-${i}` }));
  const byBytes = chunkThreads(heavy);
  assert.ok(byBytes.length >= 2);
  for (const chunk of byBytes) {
    assert.ok(chunk.length <= 100);
    assert.ok(new TextEncoder().encode(JSON.stringify({ threads: chunk })).length <= 60_000);
  }
  assert.equal(byBytes.flat().length, 20);
});

test("choice builders leave Unassigned out, cap at 50, and never emit empty choices", () => {
  const budgets = Array.from({ length: 60 }, (_, i) => ({ id: `b-${i}`, name: `Budget ${i}` }));
  const unassigned = { id: "unassigned", name: "Unassigned" };
  const built = buildBudgetChoices([unassigned, ...budgets]);
  assert.equal(built.length, 50);
  assert.equal(built.at(-1).value, "b-49");
  assert.equal(buildBudgetChoices([unassigned]).length, 1);
  assert.doesNotMatch(JSON.stringify([built, buildBudgetChoices([unassigned])]), /Unassigned/u);

  assert.ok(buildWorkTypeChoices([]).length >= 1);
  assert.deepEqual(buildWorkTypeChoices(["dependency-updates", "review"]), [
    { value: "dependency-updates", label: "Dependency updates" },
    { value: "review", label: "Review" },
  ]);
});

test("budget and work-type fields share one chunked fetch and call setChoices once with whole list from last chunk", async () => {
  const calls = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload });
    assert.equal(action, "threads");
    const isLast = calls.length === 2;
    return {
      result: {
        result: {
          caller: "caller-ana-opaque-key-0001",
          threads: payload.threads.slice(0, 1).map((t) => ({
            thread: t,
            budget: "storefront",
            "work-type": "review",
            held: false,
          })),
          budgets: isLast
            ? [
                { id: "storefront", name: "Storefront" },
                { id: "billing", name: "Billing" },
                { id: "unassigned", name: "Unassigned" },
              ]
            : [{ id: "storefront", name: "Storefront" }],
          "work-types": isLast ? ["building", "review"] : ["building"],
        },
      },
    };
  });

  const threads = Array.from({ length: 105 }, (_, i) => ({ environmentId: WS_BUILD, threadId: `thread-${i}` }));
  const budgetChoicesCalls = [];
  const budgetValues = [];
  const workChoicesCalls = [];
  const workValues = [];
  const ac = new AbortController();

  const budgetField = definition.contributions.find((c) => c.id === "thread-budget" && c.point === "thread-field");
  const workField = definition.contributions.find((c) => c.id === "work-type" && c.point === "thread-field");
  const settings = Object.freeze({});

  const obs1 = budgetField.observe({
    threads,
    signal: ac.signal,
    callOperation,
    getSettings: () => settings,
    sink: {
      setChoices: (c) => budgetChoicesCalls.push(c),
      set: (entries) => budgetValues.push(entries),
      fail: (msg) => assert.fail(`unexpected fail: ${msg}`),
    },
  });
  const obs2 = workField.observe({
    threads,
    signal: ac.signal,
    callOperation,
    getSettings: () => settings,
    sink: {
      setChoices: (c) => workChoicesCalls.push(c),
      set: (entries) => workValues.push(entries),
      fail: (msg) => assert.fail(`unexpected fail: ${msg}`),
    },
  });

  await settle();
  ac.abort();
  obs1?.dispose?.();
  obs2?.dispose?.();

  // Two chunks for 105 threads, shared by both fields (not 4 calls!).
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.threads.length, 100);
  assert.equal(calls[1].payload.threads.length, 5);

  // setChoices called ONCE per field with the whole list from the LAST chunk.
  assert.equal(budgetChoicesCalls.length, 1);
  assert.deepEqual(
    budgetChoicesCalls[0].map((c) => c.value),
    ["storefront", "billing"],
  );
  assert.equal(workChoicesCalls.length, 1);
  assert.deepEqual(
    workChoicesCalls[0].map((c) => c.value),
    ["building", "review"],
  );

  assert.equal(budgetValues.at(-1).length, 105);
  assert.equal(budgetValues.at(-1)[0].value, "storefront");
  assert.equal(budgetValues.at(-1)[1].value, null);
  assert.equal(budgetValues.at(-1)[100].value, "storefront");
  assert.equal(workValues.at(-1)[0].value, "review");
  assert.equal(workValues.at(-1)[1].value, null);
});

test("fields fail cleanly when connection is denied (no address configured)", async () => {
  const failures = [];
  const callOperation = createBackendCallOperation(async () => ({
    error: { code: "denied", message: "No address is configured for wyrd.broam.service." },
  }));
  const ac = new AbortController();
  const budgetField = definition.contributions.find((c) => c.id === "thread-budget" && c.point === "thread-field");
  budgetField.observe({
    threads: [],
    signal: ac.signal,
    callOperation,
    getSettings: () => Object.freeze({}),
    sink: {
      setChoices: () => {},
      set: () => {},
      fail: (msg) => failures.push(msg),
    },
  });
  await settle();
  ac.abort();
  assert.equal(failures.length, 1);
  assert.match(failures[0], /No address is configured/u);
});

test("thread-field observer subscribes to onSettingsChange and clears session state on null settings", async () => {
  const { broamStore } = await import("../src/frontend/api.mjs");
  const { createThreadFieldContributions } = await import("../src/frontend/fields.mjs");
  const listeners = new Set();
  const snap = Object.freeze({ effective: {}, revisions: { baseRevision: 1, personalRevision: 1 } });
  const ac = new AbortController();
  const budgetField = createThreadFieldContributions().find((c) => c.id === "thread-budget");
  const callOperation = createBackendCallOperation(async () => ({
    result: { result: { caller: "caller-ana-opaque-key-0001", threads: [], budgets: [{ id: "unassigned", name: "Unassigned" }], "work-types": [] } },
  }));

  budgetField.observe({
    threads: [],
    signal: ac.signal,
    callOperation,
    getSettings: () => snap,
    onSettingsChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    sink: { setChoices: () => {}, set: () => {}, fail: () => {} },
  });
  await settle();
  assert.equal(listeners.size, 1, "thread-field observer must subscribe to onSettingsChange");

  // Non-null refresh keeps session alive; null clears it cleanly.
  const idBefore = broamStore.sessionId;
  for (const fn of [...listeners]) fn(Object.freeze({ effective: {}, revisions: { baseRevision: 2, personalRevision: 1 } }));
  assert.equal(broamStore.sessionId, idBefore);
  for (const fn of [...listeners]) fn(null);
  assert.notEqual(broamStore.sessionId, idBefore);
  ac.abort();
});

test("an overview that was asked for before an answer was taken over is not shown when its division or its ready work is older than that", async () => {
  const { broamStore } = await import("../src/frontend/api.mjs");
  const { makeOverview } = await import("./fixtures.mjs");
  const shown = makeOverview();
  const asked = broamStore.answerGeneration;
  const older = { ...shown, "ready-revision": shown["ready-revision"] - 1 };
  try {
    broamStore.setOverview(shown);
    assert.equal(broamStore.setOverview(older, undefined, { answerGeneration: asked - 1 }), false);
    assert.equal(broamStore.setOverview({ ...shown, division: { ...shown.division, revision: shown.division.revision - 1 } }, undefined, { answerGeneration: asked - 1 }), false);
    assert.equal(broamStore.overview, shown);
    assert.equal(broamStore.setOverview({ ...shown }, undefined, { answerGeneration: asked - 1 }), true);
    assert.equal(broamStore.setOverview(older), true, "a Broam that began anew counts from the start");
  } finally {
    broamStore.overview = null;
  }
});

/** Both fields in one window, with a Broam that knows `budgets` of the threads. */
function openList(t, { budgets, onAction = () => null }) {
  const calls = [];
  const values = [];
  const notes = [];
  const stop = new AbortController();
  t.after(() => stop.abort());
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload });
    const answer = onAction(action, payload);
    if (answer) return answer;
    if (action === "thread") return { result: { result: viewOf(payload.thread.thread) } };
    if (action === "thread.label") {
      budgets[payload.thread.thread] = payload.owner;
      return { result: { result: { "undo-until": null } } };
    }
    return {
      result: {
        result: {
          caller: "caller-ana-opaque-key-0001",
          threads: Object.entries(budgets).map(([thread, budget]) => ({ thread: { workspace: WS_BUILD, thread }, budget, "work-type": "review", held: false })),
          budgets: [{ id: "storefront", name: "Storefront" }, { id: "billing", name: "Billing" }, { id: "unassigned", name: "Unassigned" }],
          "work-types": ["review"],
        },
      },
    };
  });
  const viewOf = (thread) => makeThreadView({ thread: { workspace: WS_BUILD, thread }, state: "free", "held-run": null, blocked: null, budget: { id: budgets[thread], name: budgets[thread] } });
  const threads = Object.keys(budgets).map((threadId) => ({ environmentId: WS_BUILD, threadId }));
  const host = { callOperation, getSettings: () => Object.freeze({}), notify: (note) => notes.push(note) };
  const observer = definition.contributions.find(({ id }) => id === "thread-budget").observe({ ...host, threads, signal: stop.signal, sink: { setChoices: () => {}, set: (entries) => values.push(...entries), fail: assert.fail } });
  const menu = definition.contributions.find(({ point }) => point === "thread-menu");
  return {
    calls,
    notes,
    observer,
    viewOf,
    of: (action) => calls.filter((call) => call.action === action).map(({ payload }) => payload),
    shown: (threadId) => values.findLast(({ thread }) => thread.threadId === threadId)?.value,
    entries: (threadId, signal = new AbortController().signal) => menu.items({ scope: { thread: { environmentId: WS_BUILD, threadId } }, host, signal }),
  };
}

test("a thread without a budget has nothing on its row in the list, and gets one from its menu", async (t) => {
  const list = openList(t, { budgets: { "thread-a": "storefront", "thread-b": "unassigned" } });
  assert.deepEqual(list.entries("thread-a"), [], "before Broam has answered there is nothing to choose from");
  await settle();
  assert.equal(list.shown("thread-a"), "storefront");
  assert.equal(list.shown("thread-b"), null);
  assert.deepEqual(list.entries("thread-unknown"), []);

  const [entry] = list.entries("thread-b");
  assert.equal(entry.title, "Set budget");
  assert.deepEqual(entry.items.map(({ title, checked }) => [title, checked]), [["Storefront", false], ["Billing", false], ["None", true]]);
  await entry.items[2].run();
  assert.equal(list.of("thread.label").length, 0, "the choice it has already changes nothing");

  await entry.items[1].run();
  await settle();
  const [sent] = list.of("thread.label");
  assert.equal(sent.owner, "billing");
  assert.deepEqual(sent.saw, list.viewOf("thread-b").label);
  assert.equal(list.shown("thread-b"), "billing");
  assert.deepEqual(list.notes, []);
});

test("setting a budget from the menu writes nothing over what somebody else changed, and says when it failed", async (t) => {
  const budgets = { "thread-a": "storefront" };
  let refusal = null;
  const list = openList(t, { budgets, onAction: (action) => (action === "thread.label" ? refusal : null) });
  await settle();
  const [entry] = list.entries("thread-a");
  budgets["thread-a"] = "billing";
  await entry.items[2].run();
  assert.equal(list.of("thread.label").length, 0);
  assert.match(list.notes[0].description, /changed since you saw it/u);
  await settle();
  assert.equal(list.shown("thread-a"), "billing");

  refusal = { result: { refused: { code: "label-changed", message: "The thread's budget changed since you saw it." } } };
  await list.entries("thread-a")[0].items[0].run();
  assert.equal(list.notes[1].description, "The thread's budget changed since you saw it.");

  refusal = { error: { code: "timeout", message: "Timed out." } };
  await list.entries("thread-a")[0].items[0].run();
  const [, first, second] = list.of("thread.label");
  assert.equal(first["change-id"], second["change-id"]);
  assert.match(list.notes[2].description, /may have changed/u);
});

test("setting a budget from the menu tells each way of not ending from a Broam that did not answer", async (t) => {
  let answer = null;
  const list = openList(t, { budgets: { "thread-a": "storefront" }, onAction: (action) => (action === "thread.label" ? answer : null) });
  await settle();
  const set = (signal) => list.entries("thread-a", signal)[0].items[1].run();

  let respond;
  answer = new Promise((resolve) => (respond = resolve));
  const first = set();
  await settle();
  await set();
  assert.deepEqual(list.notes.map(({ description }) => description), ["The change before this one is still under way."]);
  respond({ result: { result: { "undo-until": null } } });
  await first;
  assert.equal(list.notes.length, 1, "the change that was under way ends as if nobody had pressed again");
  assert.equal(list.of("thread.label").length, 1);

  const stop = new AbortController();
  // As Kiroshi ends a call that is taken back.
  answer = new Promise((resolve) => stop.signal.addEventListener("abort", () => resolve({ error: { code: "cancelled", message: "Cancelled." } })));
  const ended = set(stop.signal);
  await settle();
  stop.abort();
  await ended;
  assert.equal(list.notes.length, 1, "nothing is said of a change that the person's own sign-out ended");

  answer = { error: { code: "denied", message: "Broam is not connected." } };
  await set();
  assert.deepEqual(list.notes.at(-1), { type: "error", title: "Budget not changed", description: "Broam is not connected." });
});

/** A list of its own, made of the sources, with a clock that the test turns. */
async function openClockedList(t, { threads, answer }) {
  const { broamStore } = await import("../src/frontend/api.mjs");
  const { budgetMenuItems, createThreadFieldContributions } = await import("../src/frontend/fields.mjs");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const values = [];
  const stop = new AbortController();
  t.after(() => stop.abort());
  const window = { asked: 0, settings: null };
  const host = { callOperation: createBackendCallOperation(async () => (window.asked += 1, answer())), getSettings: () => Object.freeze({}) };
  createThreadFieldContributions()[0].observe({
    ...host,
    threads: threads.map((threadId) => ({ environmentId: WS_BUILD, threadId })),
    signal: stop.signal,
    onSettingsChange: (listener) => ((window.settings = listener), () => {}),
    sink: { setChoices: () => {}, set: (entries) => values.push(...entries.map(({ value }) => value)), fail: assert.fail },
  });
  const pass = async (ms) => {
    t.mock.timers.tick(ms);
    for (let turn = 0; turn < 80; turn += 1) await Promise.resolve();
  };
  await pass(1);
  return Object.assign(window, {
    values,
    pass,
    read: (threadId, budget) => broamStore.notify("thread-read", { thread: { workspace: WS_BUILD, thread: threadId }, budget: { id: budget }, label: { "work-type": { value: null } } }),
    entries: (threadId) => budgetMenuItems({ scope: { thread: { environmentId: WS_BUILD, threadId } }, host, signal: stop.signal }),
  });
}

const listAnswer = (budgets) => ({ result: { result: { caller: "caller-ana-opaque-key-0001", threads: Object.entries(budgets).map(([thread, budget]) => ({ thread: { workspace: WS_BUILD, thread }, budget, "work-type": null, held: false })), budgets: [{ id: "storefront", name: "Storefront" }], "work-types": [] } } });

test("a thread that has just begun gets its budget in the list and its menu as soon as Broam knows it", async (t) => {
  const budgets = {};
  const list = await openClockedList(t, { threads: ["thread-new"], answer: () => listAnswer(budgets) });
  assert.deepEqual(list.values, [null]);
  assert.deepEqual(list.entries("thread-new"), []);

  budgets["thread-new"] = "unassigned";
  list.read("thread-new", "unassigned");
  await list.pass(1);
  assert.equal(list.asked, 2);
  assert.equal(list.entries("thread-new")[0]?.title, "Set budget", "also without a budget, because only the menu gives it one");

  budgets["thread-new"] = "storefront";
  list.read("thread-new", "storefront");
  await list.pass(1);
  assert.equal(list.values.at(-1), "storefront");
  list.read("thread-elsewhere", "storefront");
  await list.pass(1);
  assert.equal(list.asked, 3, "a thread that is not listed changes nothing");
});

test("nothing is asked for a list after its session has ended", async (t) => {
  let isAway = true;
  const list = await openClockedList(t, { threads: ["thread-a"], answer: () => (isAway ? { error: { code: "backend_failed", message: "External connection failed to answer." } } : listAnswer({})) });
  assert.equal(list.asked, 1);
  list.settings(null);
  isAway = false;
  await list.pass(60_000);
  assert.equal(list.asked, 1);
});

test("the list follows the thread that is open, and asks a Broam that was away again by itself", async (t) => {
  const { broamStore } = await import("../src/frontend/api.mjs");
  const { createThreadFieldContributions } = await import("../src/frontend/fields.mjs");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pass = async (ms) => {
    t.mock.timers.tick(ms);
    for (let turn = 0; turn < 80; turn += 1) await Promise.resolve();
  };
  const budgets = { "thread-a": "storefront" };
  let isAway = true;
  let asked = 0;
  const values = [];
  const stop = new AbortController();
  t.after(() => stop.abort());
  createThreadFieldContributions()[0].observe({
    threads: [{ environmentId: WS_BUILD, threadId: "thread-a" }],
    signal: stop.signal,
    getSettings: () => Object.freeze({}),
    callOperation: createBackendCallOperation(async () => {
      asked += 1;
      if (isAway) return { error: { code: "backend_failed", message: "External connection failed to answer." } };
      return { result: { result: { caller: "caller-ana-opaque-key-0001", threads: [{ thread: { workspace: WS_BUILD, thread: "thread-a" }, budget: budgets["thread-a"], "work-type": null, held: false }], budgets: [{ id: "storefront", name: "Storefront" }, { id: "billing", name: "Billing" }], "work-types": [] } } };
    }),
    sink: { setChoices: () => {}, set: ([entry]) => values.push(entry.value), fail: assert.fail },
  });
  await pass(1);
  assert.equal(asked, 1);
  isAway = false;
  await pass(15_000);
  assert.deepEqual(values, ["storefront"]);
  await pass(60_000);
  assert.equal(asked, 2, "no timer while Broam answers");

  const view = (budget) => ({ thread: { workspace: WS_BUILD, thread: "thread-a" }, budget: { id: budget }, label: { "work-type": { value: null } } });
  broamStore.notify("thread-read", view("storefront"));
  await pass(1);
  assert.equal(asked, 2);
  budgets["thread-a"] = "billing";
  broamStore.notify("thread-read", view("billing"));
  await pass(1);
  assert.deepEqual(values, ["storefront", "billing"]);
});
