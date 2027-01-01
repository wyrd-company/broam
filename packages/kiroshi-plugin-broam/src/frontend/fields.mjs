// Thread list fields: Budget (display, group, filter) and Type of work (group, filter), and the entry in a thread's
// menu that sets its budget. A thread without a budget has no value, so nothing stands on its row.
// Shares one Broam `threads` fetcher across both observers, chunks requests by count and bytes,
// and only calls `sink.setChoices` with the complete list after all chunks return.
import { broamStore, callBroam, fetchThreads } from "./api.mjs";
import { BUDGET_FIELD_ICON, FALLBACK_WORK_TYPE_CHOICES, MAX_FIELD_CHOICES, WORK_TYPE_FIELD_ICON } from "./constants.mjs";
import { workTypeLabel } from "./format.mjs";

const threadRefKey = (ref) => `${ref.environmentId}\0${ref.threadId}`;
const broamRefKey = (ref) => `${ref.workspace}\0${ref.thread}`;
/** Kiroshi takes no empty list. No thread has this value. */
const DEFAULT_BUDGET_CHOICES = Object.freeze([{ value: "unassigned", label: "None" }]);
const DEFAULT_WORK_TYPE_CHOICES = Object.freeze([...FALLBACK_WORK_TYPE_CHOICES]);
const defaultChoicesFor = (fieldId) => (fieldId === "thread-budget" ? DEFAULT_BUDGET_CHOICES : DEFAULT_WORK_TYPE_CHOICES);

const ASK_AGAIN_MS = 15_000;

/** Builds a valid Kiroshi choice list for Budget (1..50 items). Kiroshi adds None for the threads without one. */
export function buildBudgetChoices(budgets) {
  const seen = new Set();
  const choices = [];
  for (const item of budgets ?? []) {
    if (!item?.id || item.id === "unassigned" || seen.has(item.id)) continue;
    seen.add(item.id);
    choices.push({ value: item.id, label: (item.name || item.id).slice(0, 60) });
    if (choices.length >= MAX_FIELD_CHOICES) break;
  }
  return choices.length > 0 ? choices : [...DEFAULT_BUDGET_CHOICES];
}

/** Builds a valid Kiroshi choice list for Type of work (1..50 items, falls back if empty). */
export function buildWorkTypeChoices(workTypes) {
  const seen = new Set();
  const choices = [];
  for (const slug of workTypes ?? []) {
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    choices.push({ value: slug, label: workTypeLabel(slug).slice(0, 60) });
    if (choices.length >= MAX_FIELD_CHOICES) break;
  }
  return choices.length > 0 ? choices : [...FALLBACK_WORK_TYPE_CHOICES];
}

function choicesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].value !== b[i].value || a[i].label !== b[i].label) return false;
  }
  return true;
}

/** Shared coordinator so both thread fields share one Broam `threads` round-trip. */
const fieldCoordinator = {
  observers: new Map(), // id -> { sink, threads, callOperation, getSettings, signal, lastChoices }
  requestSeq: 0,
  controller: null,
  timer: null,
  retryTimer: null,
  known: null, // { budgets, byThread } of the last answer, for a thread's menu, which cannot wait for one

  scheduleRefresh() {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, 0);
  },

  /** Nothing of this session, no read under way and none to come. */
  reset() {
    this.controller?.abort();
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    this.controller = this.timer = this.retryTimer = this.known = null;
    this.requestSeq += 1;
  },

  async refresh() {
    if (this.observers.size === 0) return;
    const active = [...this.observers.values()].filter((obs) => !obs.signal.aborted && typeof obs.callOperation === "function");
    if (active.length === 0) return;

    clearTimeout(this.retryTimer);
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const seq = ++this.requestSeq;

    // Union of listed threads across both fields (usually identical).
    const byKey = new Map();
    for (const obs of active) {
      for (const ref of obs.threads) byKey.set(threadRefKey(ref), ref);
    }
    const owner = active[0];
    const host = { callOperation: owner.callOperation, getSettings: owner.getSettings };
    broamStore.syncSession(host, owner.signal);

    const combined = AbortSignal.any([owner.signal, controller.signal]);
    const answer = await fetchThreads(host, [...byKey.values()], { signal: combined, viewSignal: owner.signal });
    if (seq !== this.requestSeq || controller.signal.aborted || owner.signal.aborted) return;

    if (!answer.ok) {
      if (answer.kind === "session_changed") {
        this.scheduleRefresh();
        return;
      }
      // Broam can be away for a moment, as when it starts again, and Kiroshi stops a field that says it failed until
      // the person starts it again. So the list keeps what it shows meanwhile.
      if (answer.kind === "unreachable") {
        this.retryTimer = setTimeout(() => void this.refresh(), ASK_AGAIN_MS);
        this.retryTimer?.unref?.();
        return;
      }
      if (answer.kind !== "cancelled") {
        const message =
          answer.kind === "denied"
            ? answer.message || "Broam is not connected."
            : answer.kind === "refused"
              ? answer.refused?.message || "Broam refused to list thread budgets."
              : answer.message || "Could not read thread budgets from Broam.";
        for (const obs of [...this.observers.values()]) {
          if (!obs.signal.aborted) obs.sink.fail(message);
        }
      }
      return;
    }

    if (answer.result.caller) {
      const callerSync = broamStore.syncCaller(answer.result.caller, answer.sessionId);
      if (callerSync.changed || callerSync.sessionId !== broamStore.sessionId) return;
    }

    const { threads: entries, budgets, "work-types": workTypes } = answer.result;
    const byThread = new Map(entries.map((entry) => [broamRefKey(entry.thread), entry]));
    this.known = { budgets, byThread };
    const budgetChoices = buildBudgetChoices(budgets);
    const budgetValid = new Set(budgetChoices.map((c) => c.value));
    const workTypeChoices = buildWorkTypeChoices(workTypes);
    const workTypeValid = new Set(workTypeChoices.map((c) => c.value));

    const budgetObs = this.observers.get("thread-budget");
    if (budgetObs && !budgetObs.signal.aborted) {
      if (!choicesEqual(budgetObs.lastChoices, budgetChoices)) {
        budgetObs.sink.setChoices?.(budgetChoices);
        budgetObs.lastChoices = budgetChoices;
      }
      budgetObs.sink.set(
        budgetObs.threads.map((thread) => {
          const entry = byThread.get(threadRefKey(thread));
          const value = entry && budgetValid.has(entry.budget) ? entry.budget : null;
          return { thread, value };
        }),
      );
    }

    const workObs = this.observers.get("work-type");
    if (workObs && !workObs.signal.aborted) {
      if (!choicesEqual(workObs.lastChoices, workTypeChoices)) {
        workObs.sink.setChoices?.(workTypeChoices);
        workObs.lastChoices = workTypeChoices;
      }
      workObs.sink.set(
        workObs.threads.map((thread) => {
          const entry = byThread.get(threadRefKey(thread));
          const value = entry?.["work-type"] && workTypeValid.has(entry["work-type"]) ? entry["work-type"] : null;
          return { thread, value };
        }),
      );
    }
  },

  register(fieldId, context) {
    const obs = {
      sink: context.sink,
      threads: context.threads,
      callOperation: context.callOperation,
      getSettings: context.getSettings,
      onSettingsChange: context.onSettingsChange,
      signal: context.signal,
      lastChoices: null,
    };
    this.observers.set(fieldId, obs);
    const unsubSettings = broamStore.subscribeHost(obs, context.signal);
    const unsubStore = broamStore.subscribe(context.signal, (reason, detail) => {
      if (reason === "session") {
        this.reset();
        const defaults = defaultChoicesFor(fieldId);
        if (!obs.signal.aborted) {
          obs.sink.setChoices?.(defaults);
          obs.sink.set(obs.threads.map((thread) => ({ thread, value: null })));
        }
        obs.lastChoices = defaults;
        if (detail?.callerChanged) this.scheduleRefresh();
      } else if (reason === "change") {
        this.scheduleRefresh();
      } else if (reason === "thread-read") {
        // The open thread is read every few seconds, so its row in the list need not be older.
        // A thread that has just begun is listed before Broam knows it.
        const key = broamRefKey(detail.thread);
        if (!this.known || !obs.threads.some((ref) => threadRefKey(ref) === key)) return;
        const entry = this.known.byThread.get(key);
        if (entry?.budget !== detail.budget.id || entry["work-type"] !== detail.label["work-type"].value) this.scheduleRefresh();
      }
    });
    const cleanup = () => {
      unsubSettings();
      unsubStore();
      if (this.observers.get(fieldId) === obs) this.observers.delete(fieldId);
      if (this.observers.size === 0) this.reset();
    };
    context.signal.addEventListener("abort", cleanup, { once: true });
    this.scheduleRefresh();
    return {
      update: (nextThreads) => {
        obs.threads = nextThreads;
        this.scheduleRefresh();
      },
      dispose: cleanup,
    };
  },
};

/** Sets the budget of a thread from its menu, in which nothing else says how that went. */
async function setBudget({ thread, host, signal }, shown, budget) {
  const ref = { workspace: thread.environmentId, thread: thread.threadId };
  const say = (description) => host.notify({ type: "error", title: "Budget not changed", description });
  const isOver = ({ kind }) => kind === "cancelled" || kind === "session_changed";
  const read = await callBroam(host, "thread", { thread: ref }, { signal });
  if (isOver(read)) return;
  if (!read.ok) return say(read.refused?.message ?? read.message);
  if (read.result.budget.id !== shown) {
    fieldCoordinator.scheduleRefresh();
    return say("The thread's budget changed since you saw it.");
  }
  const scopeKey = `thread:menu:${threadRefKey(thread)}`;
  const answer = await broamStore.startPress({
    host,
    scopeKey,
    action: "thread.label",
    payload: { thread: ref, saw: read.result.label, "whole-period": true, owner: budget.id },
    label: "Change budget and move this week’s use",
    signal,
  });
  // No card shows this press, so it must not wait for one. A press that is still under way stays.
  broamStore.dismissPress(scopeKey, host);
  if (answer.ok || isOver(answer)) return;
  if (answer.kind === "blocked") say("The change before this one is still under way.");
  else if (answer.kind !== "unreachable") say(answer.refused?.message ?? answer.message);
  else host.notify({ type: "warning", title: "Broam didn’t answer", description: "The thread’s budget may have changed. Look at it before you set it again." });
}

/** Kiroshi asks for the entries without time to look, so a thread that Broam has not told of has none. */
export function budgetMenuItems({ scope: { thread }, host, signal }) {
  const { known } = fieldCoordinator;
  const entry = known?.byThread.get(threadRefKey(thread));
  if (!entry) return [];
  const budgets = [...known.budgets.filter(({ id }) => id !== "unassigned"), { id: "unassigned", name: "None" }];
  if (budgets.length === 1) return [];
  return [
    {
      title: "Set budget",
      icon: BUDGET_FIELD_ICON,
      items: budgets.map((budget) => {
        const checked = budget.id === entry.budget;
        return { title: budget.name, checked, run: () => (checked ? undefined : setBudget({ thread, host, signal }, entry.budget, budget)) };
      }),
    },
  ];
}

export function createThreadFieldContributions() {
  return [
    {
      point: "thread-field",
      id: "thread-budget",
      title: "Budget",
      order: 0,
      icon: BUDGET_FIELD_ICON,
      singular: "budget",
      plural: "budgets",
      valueType: "choice",
      choices: [...DEFAULT_BUDGET_CHOICES],
      capabilities: ["display", "group", "filter"],
      observe(context) {
        return fieldCoordinator.register("thread-budget", context);
      },
    },
    {
      point: "thread-field",
      id: "work-type",
      title: "Type of work",
      order: 1,
      icon: WORK_TYPE_FIELD_ICON,
      singular: "type of work",
      plural: "types of work",
      valueType: "choice",
      choices: [...DEFAULT_WORK_TYPE_CHOICES],
      capabilities: ["group", "filter"],
      observe(context) {
        return fieldCoordinator.register("work-type", context);
      },
    },
  ];
}
