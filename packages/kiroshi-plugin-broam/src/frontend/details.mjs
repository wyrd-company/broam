// Thread details widget (`thread-details-widget` contribution for `wyrd.broam`).
// One row made of Kiroshi's parts: the budget, and what it has used or until when the thread waits. It opens to
// what blocks the thread, what it used, and the ways on: continue with another provider (naming the model),
// ask what it needs, grant or withdraw an override, or change what the thread is for.
import { broamStore, callBroam } from "./api.mjs";
import {
  buildAskPayload,
  buildMovePayload,
  buildOverridePayload,
  createAmountOrder,
  createElapsedTicker,
  isProviderLimitBlocked,
  oldestEstimatedReadAt,
  overrideContextOf,
  renderAnotherForm,
  renderCheckingPress,
  renderOpenPress,
  renderRefusal,
  reserveLeavesText,
  threadKeyOf,
  threadPoolIds,
} from "./choices.mjs";
import { BUDGET_FIELD_ICON, RETRY_ICON } from "./constants.mjs";
import {
  captureFocus,
  controlIdentityKey,
  createElements,
  createIcon,
  createNodeCache,
  createProviderMark,
  createRoot,
  patchChildren,
  restoreFocus,
  reuseButton,
  syncSelectOptions,
} from "./dom.mjs";
import {
  andList,
  formatAge,
  formatClockTime,
  formatElapsedSeconds,
  formatLasts,
  formatOverrideAmount,
  formatReopens,
  formatShortDay,
  formatShortTime,
  fullName,
  isOnlyNarrowed,
  pct,
  rebaseField,
  reconcileChoiceField,
  round1,
  weekOf,
  workTypeLabel,
} from "./format.mjs";
import { STYLES } from "./styles.mjs";

const POLL_IDLE_MS = 4_000;
const POLL_ANSWERING_MS = 2_000;

function buildWithdrawPayload(ov) {
  return { override: ov.id };
}

function buildLabelPayload(drawn, form) {
  if (!drawn || !form) return null;
  const ownerChanged = form.owner !== form.baseOwnerState.value;
  const typeChanged = form.workType !== form.baseTypeState.value;
  if (!ownerChanged && !typeChanged && !form.wholePeriod) return null;
  return {
    thread: drawn.thread,
    saw: structuredClone(form.baseLabel),
    "whole-period": Boolean(form.wholePeriod),
    ...(ownerChanged ? { owner: form.owner === NO_OWN ? null : form.owner } : {}),
    ...(typeChanged ? { "work-type": form.workType || null } : {}),
  };
}

/** In the place of a budget: what a thread has of its own is taken away, so that its type of work or its place says it again. */
const NO_OWN = ":by-itself";

/** What the choice to have no budget of its own is called, by what then says it. Without any, there is nothing to choose. */
const BY_ITSELF = {
  "parent-thread": "As the thread that started it",
  "work-type": "By type of work",
  "thread-group": "By thread group",
  project: "By project",
  workspace: "By environment",
};

const labelSaveFocusKey = (drawn, form) => {
  const payload = buildLabelPayload(drawn, form);
  return controlIdentityKey("details-label-save", payload ?? { noop: true, thread: drawn?.thread ?? null, saw: form?.baseLabel ?? null });
};

function labelConflictMessage({ owner, workType }) {
  if (owner && workType) return "The thread changed since you saw it.";
  if (owner) return "The thread's budget changed since you saw it.";
  if (workType) return "The thread's type of work changed since you saw it.";
  return null;
}

const pressPrefixOf = (ref) => `thread:${threadKeyOf(ref)}:`;

function ownerSelectValue(view) {
  return view?.budget?.id ?? "unassigned";
}

function sameOwnerState(a, b) {
  return a?.value === b?.value && a?.rawValue === b?.rawValue && a?.from === b?.from;
}

function sameWorkTypeState(a, b) {
  return a?.value === b?.value && a?.from === b?.from;
}

function summarizeOpenOverrides(openOverrides) {
  const byPool = new Map();
  for (const ov of openOverrides) {
    for (const p of ov.pools ?? []) {
      const id = p.pool.id;
      let entry = byPool.get(id);
      if (!entry) {
        entry = { pool: p.pool, used: 0, amount: 0, noLimit: false, until: p.until, people: [] };
        byPool.set(id, entry);
      }
      entry.used = round1(entry.used + (p.used ?? 0));
      if (ov.amount === "no-limit") {
        entry.noLimit = true;
      } else {
        entry.amount = round1(entry.amount + ov.amount);
      }
      if (Date.parse(p.until) < Date.parse(entry.until)) entry.until = p.until;
      if (ov.by && !entry.people.includes(ov.by)) entry.people.push(ov.by);
    }
  }
  return [...byPool.values()];
}

const isUnassigned = (view) => view.budget.id === "unassigned";

const fillOf = ({ budget: { used, share } }) => (share > 0 ? used / share : used > 0 ? Infinity : 0);
/** What has the least room, of the weeks that the thread's model draws on. */
const fullestOf = (used) => used.reduce((fullest, one) => (fullest && fillOf(fullest) >= fillOf(one) ? fullest : one), null);

/**
 * What the thread waits for, in the few words that leave room for the budget's name, and in the whole sentence.
 * Within a day the row has the time, then the weekday, and from a week on the date.
 */
function waitOf(view) {
  const { reasons, reopens } = view.blocked;
  const [verb, whole] = view.state === "held" ? ["Held", "Held"] : ["Waits", view.running ? "Next turn waits" : "Next message waits"];
  if (!reopens) return isOnlyNarrowed(reasons) ? { short: `${verb} for another run`, full: `${whole} until that run ends` } : { short: verb, full: `${whole}, no known time` };
  const about = reopens.about ? "about " : "";
  const [weekday, ...date] = formatShortDay(reopens.at).split(" ");
  const isSoon = Date.parse(reopens.at) - Date.now() < 86_400_000;
  const isToday = isSoon && formatShortDay(new Date().toISOString()) === weekday;
  const time = isSoon ? formatClockTime(reopens.at) : date.length > 0 ? date.join(" ") : weekday;
  return { short: `${verb} until ${about}${time}`, full: `${whole} until ${isToday ? `${about}${time}` : formatReopens(reopens)}` };
}

/** The provider's own limit has no override, and no known time when the thread also waits for a run. */
const ownLimitLine = ({ reopens }) => `${reopens ? `Resets ${formatReopens(reopens)}` : "No known time"}. No override.`;

export function mountThreadDetails({ element, scope, host, signal, pollIdleMs = POLL_IDLE_MS, pollAnsweringMs = POLL_ANSWERING_MS }) {
  const doc = element.ownerDocument;
  const win = doc.defaultView;
  // The row is drawn anew whenever it says something else, so what it opens to stands beside it and keeps its state.
  const more = doc.createElement("div");
  const root = createRoot(more, STYLES);
  const h = createElements(doc);
  const shell = h("div", { class: "broam w" });
  root.append(shell);

  const unsubSettings = broamStore.subscribeHost(host, signal);

  const state = {
    scope: scope ?? { thread: null, project: null, isServerThread: false },
    callerVerified: false,
    loading: true,
    threadView: null,
    drawnThread: null,
    fetchedAt: null,
    transport: null, // { kind: "denied"|"unauthenticated"|"refused"|"unreachable", code, message }
    placeError: null, // { place: "override"|"move"|"ask"|"withdraw"|"label"|"top", code, message }
    otherForm: null, // { contextKey: string, text: string, tried: boolean }
    labelForm: null, // { baseLabel, baseOwnerState, baseTypeState, owner, workType, wholePeriod, conflictMessage, refusal, choicesLoading }
    choices: null, // { budgets: BudgetRef[], workTypes: string[] }
    lastWithdrawn: false,
    isOpen: false,
  };

  let row = null; // { element, shown }
  let hadOpenPress = false;
  let threadController = null;
  let choicesController = null;
  let movesController = null;
  let pollTimer = null;
  let pendingFocusKeys = [];
  let pendingAllowFocusEntry = false;
  let pendingSelectInput = false;
  let lastSettledBySelf = null;
  const activePressFocus = new Map();
  const nodeCache = createNodeCache(shell);
  const reuseNode = nodeCache.reuseNode;
  const pruneNodeCache = nodeCache.prune;
  const elapsed = createElapsedTicker(shell, signal);
  const amountOrder = createAmountOrder({ root, nodeCache, groupKey: "w-over", latestAmounts: () => state.threadView?.blocked?.override?.amounts, render: () => render() });

  const isVisible = () => doc.visibilityState !== "hidden";
  const currentRef = () => state.scope?.thread ?? null;
  const currentPrefix = () => pressPrefixOf(currentRef());

  const getThreadPresses = () => {
    if (!state.callerVerified || !currentRef()) return [];
    const prefix = currentPrefix();
    return broamStore.getPresses(host, signal).filter((p) => p.scopeKey.startsWith(prefix));
  };

  const getThreadPress = (suffix) => {
    if (!state.callerVerified || !currentRef()) return null;
    return broamStore.getPress(`${currentPrefix()}${suffix}`, host, signal);
  };

  const anyBusyPress = () => getThreadPresses().some((p) => p.stage === "saving" || p.stage === "checking");
  const anyOpenPress = () => getThreadPresses().some((p) => p.stage === "open");

  /** Single mutation guard for this thread details card. */
  const canSendChange = () =>
    state.callerVerified &&
    !state.loading &&
    Boolean(state.drawnThread) &&
    !state.transport &&
    !anyBusyPress() &&
    !anyOpenPress();

  const clearTimer = (id) => {
    if (id !== null) clearTimeout(id);
    return null;
  };

  const schedulePoll = () => {
    pollTimer = clearTimer(pollTimer);
    if (signal?.aborted || !state.scope?.isServerThread || !currentRef() || !isVisible()) return;
    const delay = state.threadView?.state === "answering" ? pollAnsweringMs : pollIdleMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!signal?.aborted && isVisible()) void loadThread({ silent: true });
    }, delay);
    pollTimer?.unref?.();
  };

  const setPendingFocus = (keys, { allowFocusEntry = true, select = false } = {}) => {
    pendingFocusKeys = Array.isArray(keys) ? keys.filter(Boolean) : keys ? [keys] : [];
    pendingAllowFocusEntry = allowFocusEntry;
    pendingSelectInput = select;
  };

  const isFocusStillAtPress = (scopeKey) => {
    const origin = activePressFocus.get(scopeKey);
    activePressFocus.delete(scopeKey);
    if (!origin) return false;
    const now = captureFocus(root);
    return Boolean(now && now.key === origin.key);
  };

  function clearThread() {
    threadController?.abort();
    choicesController?.abort();
    movesController?.abort();
    pollTimer = clearTimer(pollTimer);
    elapsed.stop();
    activePressFocus.clear();
    nodeCache.clear();
    state.threadView = null;
    state.drawnThread = null;
    state.fetchedAt = null;
    state.transport = null;
    state.placeError = null;
    state.otherForm = null;
    state.labelForm = null;
    state.lastWithdrawn = false;
    state.isOpen = false;
    hadOpenPress = false;
    amountOrder.reset();
  }

  /** Nothing of this session stays. */
  function resetSessionLocalState() {
    clearThread();
    state.callerVerified = false;
    state.choices = null;
  }

  function reconcileLabelForm(nextView) {
    const form = state.labelForm;
    if (!form || !nextView) return;
    const nextOwnerVal = ownerSelectValue(nextView, state.choices?.budgets);
    const nextOwnerState = {
      value: nextOwnerVal,
      rawValue: nextView.label?.owner?.value ?? null,
      from: nextView.label?.owner?.from ?? null,
    };
    const currentOwnerState =
      form.owner === form.baseOwnerState.value
        ? form.baseOwnerState
        : { value: form.owner, rawValue: form.owner, from: "thread" };

    const ownerRebased = rebaseField({
      prevBase: form.baseOwnerState,
      nextBase: nextOwnerState,
      current: currentOwnerState,
      same: sameOwnerState,
    });

    const nextTypeVal = nextView.label?.["work-type"]?.value ?? "";
    const nextTypeState = {
      value: nextTypeVal,
      from: nextView.label?.["work-type"]?.from ?? null,
    };
    const currentTypeState =
      form.workType === form.baseTypeState.value
        ? form.baseTypeState
        : { value: form.workType, from: "thread" };

    const typeRebased = rebaseField({
      prevBase: form.baseTypeState,
      nextBase: nextTypeState,
      current: currentTypeState,
      same: sameWorkTypeState,
    });

    form.owner = ownerRebased.value.value;
    form.workType = typeRebased.value.value;
    form.baseLabel = structuredClone(nextView.label);
    form.baseOwnerState = nextOwnerState;
    form.baseTypeState = nextTypeState;
    if (ownerRebased.conflict) form.conflictOwner = true;
    if (typeRebased.conflict) form.conflictType = true;
    if (ownerRebased.conflict || typeRebased.conflict) {
      form.conflictMessage = labelConflictMessage({ owner: form.conflictOwner, workType: form.conflictType });
    }
  }

  async function loadChoices() {
    if (signal?.aborted) return;
    const reqThreadKey = threadKeyOf(currentRef());
    choicesController?.abort();
    const controller = new AbortController();
    choicesController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const answer = await callBroam(host, "threads", { threads: [] }, { signal: combined, viewSignal: signal });
    if (signal?.aborted || answer.kind === "session_changed" || (controller.signal.aborted && answer.kind !== "unauthenticated")) return;
    if (threadKeyOf(currentRef()) !== reqThreadKey) return;
    if (answer.ok) {
      if (answer.sessionId !== broamStore.sessionId) return;
      const callerSync = broamStore.syncCaller(answer.result.caller, answer.sessionId);
      if (callerSync.changed || callerSync.sessionId !== broamStore.sessionId) return;
      state.choices = {
        budgets: answer.result.budgets ?? [],
        workTypes: answer.result["work-types"] ?? [],
      };
      if (state.labelForm) {
        state.labelForm.choicesLoading = false;
        const form = state.labelForm;
        const ownerRes = reconcileChoiceField({
          current: form.owner,
          saved: form.baseOwnerState.value,
          validValues: [...state.choices.budgets.map((b) => b.id), "unassigned", NO_OWN],
          allowEmpty: false,
          savedAlwaysValid: true,
        });
        if (ownerRes.conflict) {
          form.owner = ownerRes.value;
          form.conflictOwner = true;
        }
        const typeRes = reconcileChoiceField({
          current: form.workType,
          saved: form.baseTypeState.value,
          validValues: state.choices.workTypes,
          allowEmpty: true,
          savedAlwaysValid: true,
        });
        if (typeRes.conflict) {
          form.workType = typeRes.value;
          form.conflictType = true;
        }
        if (form.conflictOwner || form.conflictType) {
          form.conflictMessage = labelConflictMessage({ owner: form.conflictOwner, workType: form.conflictType });
          void loadMoves();
        }
      }
      render();
    } else if (state.labelForm) {
      state.labelForm.choicesLoading = false;
      render();
    }
  }

  /** What the answers of `loadMoves` follow from. */
  const movesKeyOf = (form) => JSON.stringify([form.owner, form.workType, form.baseLabel, state.threadView?.budget.id]);

  /**
   * Asks where the thread would count with the form as it is, and where without a budget of its own. Broam alone knows
   * what covers a type of work, and what comes before that.
   */
  async function loadMoves() {
    const form = state.labelForm;
    const drawn = state.threadView;
    if (!form || !drawn || signal?.aborted) return;
    const reqThreadKey = threadKeyOf(currentRef());
    movesController?.abort();
    const controller = new AbortController();
    movesController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    form.askedFor = movesKeyOf(form);
    const isTypeChanged = form.workType !== form.baseTypeState.value;
    const type = isTypeChanged ? { "work-type": form.workType || null } : {};
    const ask = (owner) => callBroam(host, "label.preview", { thread: drawn.thread, ...owner, ...type }, { signal: combined, viewSignal: signal });
    const needsItself = form.baseOwnerState.from === "thread";
    const needsChosen = isTypeChanged && form.owner === form.baseOwnerState.value;
    form.isAsking = needsChosen || form.owner === NO_OWN;
    if (!needsItself && !needsChosen) return;
    const [chosen, byItself] = await Promise.all([needsChosen ? ask({}) : null, needsItself ? ask({ owner: null }) : null]);
    if (controller.signal.aborted || signal?.aborted || state.labelForm !== form || threadKeyOf(currentRef()) !== reqThreadKey) return;
    form.isAsking = false;
    if (needsItself) form.byItself = byItself.ok ? { from: byItself.result.label.owner.from, budget: byItself.result.budget } : null;
    form.goesTo = form.owner === NO_OWN ? form.byItself?.budget ?? null : chosen?.ok ? chosen.result.budget : null;
    render();
  }

  async function loadThread({ silent = false } = {}) {
    if (signal?.aborted) return;
    const ref = currentRef();
    if (!ref || !state.scope?.isServerThread) {
      state.loading = false;
      render();
      return;
    }
    const reqThreadKey = threadKeyOf(ref);
    broamStore.syncSession(host, signal);
    threadController?.abort();
    const controller = new AbortController();
    threadController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

    if (!silent && !state.threadView) {
      state.loading = true;
      render();
    }

    const answer = await callBroam(
      host,
      "thread",
      { thread: { workspace: ref.environmentId, thread: ref.threadId } },
      { signal: combined, viewSignal: signal },
    );
    if (signal?.aborted || answer.kind === "session_changed" || (controller.signal.aborted && answer.kind !== "unauthenticated")) return;
    if (threadKeyOf(currentRef()) !== reqThreadKey) return;

    state.loading = false;
    if (answer.ok) {
      if (answer.sessionId !== broamStore.sessionId) return;
      const callerSync = broamStore.syncCaller(answer.result.caller, answer.sessionId);
      if (callerSync.changed || callerSync.sessionId !== broamStore.sessionId) return;
      state.callerVerified = true;
      state.threadView = answer.result;
      state.fetchedAt = new Date().toISOString();
      broamStore.notify("thread-read", answer.result);
      state.transport = null;
      if (state.labelForm) {
        reconcileLabelForm(answer.result);
        void loadChoices();
        if (state.labelForm.askedFor !== movesKeyOf(state.labelForm)) void loadMoves();
      }
      if (answer.result.state === "free") {
        state.otherForm = null;
      } else if (state.otherForm && state.otherForm.contextKey !== overrideContextOf("details", answer.result).key) {
        state.otherForm = null;
      }
      if (answer.result.overrides?.some((o) => o.state === "open")) {
        state.lastWithdrawn = false;
      }
    } else if (answer.kind === "refused") {
      if (answer.sessionId !== broamStore.sessionId) return;
      state.transport = { kind: "refused", code: answer.refused.code, message: answer.refused.message };
      if (!state.callerVerified) {
        state.threadView = null;
        state.drawnThread = null;
      }
    } else if (answer.kind === "unauthenticated") {
      state.transport = { kind: "unauthenticated", code: answer.code, message: answer.message };
      state.callerVerified = false;
      state.threadView = null;
      state.drawnThread = null;
    } else if (answer.kind !== "cancelled") {
      if (answer.sessionId !== broamStore.sessionId) return;
      state.transport = { kind: answer.kind, code: answer.code, message: answer.message };
    }
    render();
    schedulePoll();
  }

  function settlePressOutcome(answer, { place, onOk, okFocus, onRefused } = {}) {
    const press = answer?.press;
    const sameThread = Boolean(press && currentPrefix() && press.scopeKey.startsWith(currentPrefix()));
    if (signal?.aborted || answer.kind === "session_changed" || answer.kind === "blocked" || answer.kind === "missing" || !sameThread) {
      if (press?.scopeKey) activePressFocus.delete(press.scopeKey);
      return answer;
    }

    if (answer.kind === "unauthenticated") {
      activePressFocus.delete(press.scopeKey);
      state.transport = { kind: "unauthenticated", code: answer.code, message: answer.message };
      render();
      return answer;
    }

    if (press.sessionId !== broamStore.sessionId) {
      activePressFocus.delete(press.scopeKey);
      return answer;
    }

    if (answer.ok) {
      const focusStillHere = isFocusStillAtPress(press.scopeKey);
      state.placeError = null;
      onOk?.(answer.result, press);
      if (focusStillHere && okFocus) {
        setPendingFocus(okFocus(answer.result, press), { allowFocusEntry: false });
      }
      render();
      void loadThread({ silent: true });
      return answer;
    }

    if (answer.kind === "refused") {
      const focusStillHere = isFocusStillAtPress(press.scopeKey);
      if (onRefused) {
        onRefused(answer.refused, press);
      } else {
        state.placeError = { place: place ?? "top", code: answer.refused.code, message: answer.refused.message };
      }
      if (focusStillHere && place === "label") {
        setPendingFocus(["details-label-budget", state.labelForm ? labelSaveFocusKey(state.drawnThread, state.labelForm) : null], { allowFocusEntry: false });
      }
      render();
      void loadThread({ silent: true });
      return answer;
    }

    if (answer.kind === "payload_too_large") {
      activePressFocus.delete(press.scopeKey);
      state.placeError = { place: place ?? "top", code: answer.code, message: answer.message };
      render();
      return answer;
    }

    activePressFocus.delete(press.scopeKey);
    render();
    return answer;
  }

  async function runTaggedPress({ suffix, place, buttonKey, action, payload, label, onOk, okFocus, onRefused }) {
    if (!canSendChange()) return { ok: false, kind: "blocked" };
    const scopeKey = `${currentPrefix()}${suffix}`;
    if (broamStore.hasOpenPress(scopeKey, host, signal)) return { ok: false, kind: "blocked" };
    state.placeError = null;
    const origin = captureFocus(root);
    activePressFocus.set(scopeKey, origin ? { key: origin.key } : null);
    return broamStore.startPress({
      host,
      scopeKey,
      action,
      payload,
      label,
      summary: label,
      win,
      signal,
      meta: { place, buttonKey },
      onSettled: (settled) => {
        lastSettledBySelf = settled.press;
        settlePressOutcome(settled, { place, onOk, okFocus, onRefused });
      },
    });
  }

  async function retryDetailsPress(press) {
    if (!state.callerVerified || anyBusyPress()) return { ok: false, kind: "blocked" };
    const place = press.meta?.place ?? "top";
    const origin = captureFocus(root);
    activePressFocus.set(press.scopeKey, origin ? { key: origin.key } : null);
    return broamStore.retryPress(press.scopeKey, host, {
      signal,
      onSettled: (settled) => {
        lastSettledBySelf = settled.press;
        settlePressOutcome(settled, {
          place,
          onOk: (result) => {
            if (press.action === "override.grant") {
              state.otherForm = null;
              state.lastWithdrawn = false;
            } else if (press.action === "override.withdraw") {
              state.lastWithdrawn = true;
            } else if (press.action === "thread.label") {
              state.labelForm = null;
            }
            void result;
          },
          onRefused: (refused) => {
            if (press.action === "thread.label" && refused.code === "label-changed" && state.labelForm) {
              state.labelForm.refusal = refused.message;
            } else {
              state.placeError = { place, code: refused.code, message: refused.message };
            }
          },
        });
      },
    });
  }

  function dismissDetailsPress(press) {
    broamStore.dismissPress(press.scopeKey, host, signal);
    state.placeError = null;
    render();
  }

  // ---- Action helpers (always send the exact payload built for the drawn control, never newer state.threadView) ----

  function pressOverride(payload, buttonKey) {
    if (!payload) return;
    const label = payload.amount === "no-limit" ? "No limit override" : `${pct(payload.amount)} override`;
    void runTaggedPress({
      suffix: "override",
      place: "override",
      buttonKey,
      action: "override.grant",
      payload,
      label,
      onOk: () => {
        state.otherForm = null;
        state.lastWithdrawn = false;
      },
      okFocus: () => ["details-active-override-head", "details-head"],
    });
  }

  function pressWithdraw(payload, ovId) {
    if (!payload) return;
    void runTaggedPress({
      suffix: `withdraw:${ovId}`,
      place: "withdraw",
      buttonKey: `withdraw:${ovId}`,
      action: "override.withdraw",
      payload,
      label: "Withdraw override",
      onOk: () => {
        state.lastWithdrawn = true;
      },
      okFocus: () => ["details-active-override-head", "details-head"],
    });
  }

  function pressMove(payload, providerName) {
    if (!payload) return;
    void runTaggedPress({
      suffix: "move",
      place: "move",
      buttonKey: "move",
      action: "thread.move",
      payload,
      label: `Continue with ${providerName}`,
      okFocus: () => ["details-head"],
    });
  }

  function pressAsk(payload) {
    if (!payload) return;
    void runTaggedPress({
      suffix: "ask",
      place: "ask",
      buttonKey: "ask",
      action: "need.ask",
      payload,
      label: "Ask what it needs",
      okFocus: () => ["details-head"],
    });
  }

  function openLabelForm(drawn) {
    if (!drawn || !canSendChange()) return;
    const budgets = state.choices?.budgets ?? null;
    const baseOwnerVal = ownerSelectValue(drawn, budgets);
    const baseTypeVal = drawn.label?.["work-type"]?.value ?? "";
    state.labelForm = {
      baseLabel: structuredClone(drawn.label),
      baseOwnerState: {
        value: baseOwnerVal,
        rawValue: drawn.label?.owner?.value ?? null,
        from: drawn.label?.owner?.from ?? null,
      },
      baseTypeState: {
        value: baseTypeVal,
        from: drawn.label?.["work-type"]?.from ?? null,
      },
      owner: baseOwnerVal,
      workType: baseTypeVal,
      wholePeriod: true,
      conflictOwner: false,
      conflictType: false,
      conflictMessage: null,
      refusal: null,
      choicesLoading: !state.choices,
      byItself: null, // { from, budget }: what the thread is for without a budget of its own
      goesTo: null, // the budget that the form moves it to without naming one
      isAsking: false,
      askedFor: null,
    };
    setPendingFocus("details-label-budget", { allowFocusEntry: true });
    render();
    void loadChoices();
    void loadMoves();
  }

  function submitLabelForm(drawn, payload = buildLabelPayload(drawn, state.labelForm)) {
    const form = state.labelForm;
    if (!form || !drawn || !canSendChange() || !payload) return;
    form.refusal = null;
    form.conflictOwner = false;
    form.conflictType = false;
    form.conflictMessage = null;
    const fieldParts = [
      ...(payload.owner !== undefined ? ["budget"] : []),
      ...(payload["work-type"] !== undefined ? ["type of work"] : []),
    ];
    const pressLabel =
      fieldParts.length === 0
        ? "Move this week’s use"
        : payload["whole-period"]
          ? `Change ${fieldParts.join(", ")}${fieldParts.length > 1 ? "," : ""} and move this week’s use`
          : `Change ${fieldParts.join(" and ")}`;
    void runTaggedPress({
      suffix: "label",
      place: "label",
      buttonKey: "label",
      action: "thread.label",
      payload,
      label: pressLabel,
      onOk: () => {
        state.labelForm = null;
      },
      okFocus: () => ["details-label-btn"],
      onRefused: (refused) => {
        if (refused.code === "label-changed" && state.labelForm) {
          state.labelForm.refusal = refused.message;
        } else if (state.labelForm) {
          state.labelForm.refusal = refused.message;
        } else {
          state.placeError = { place: "label", code: refused.code, message: refused.message };
        }
      },
    });
  }

  // ---- Rendering ----

  const openPressBox = (press) =>
    renderOpenPress({ doc, h, reuseNode, prefix: "details", disabled: anyBusyPress(), onRetry: (p) => void retryDetailsPress(p), onDismiss: dismissDetailsPress }, press);

  function renderPressFeedback(place, presses) {
    const out = [];
    for (const press of presses.filter((p) => (p.meta?.place ?? "top") === place)) {
      if (press.stage === "checking") out.push(renderCheckingPress({ doc, h }));
      else if (press.stage === "open") out.push(openPressBox(press));
    }
    if (state.placeError?.place === place) out.push(renderRefusal({ doc, h }, state.placeError.message));
    return out;
  }

  function renderUsageRows(drawn) {
    const reasons = drawn.blocked?.reasons ?? [];
    const type = workTypeLabel(drawn.label?.["work-type"]?.value);
    const line = (name, value, isOver = false) => h("div", null, h("dt", null, name), h("dd", { class: `w-figure${isOver ? " b-warning" : ""}` }, value));
    const usedOf = ({ used, share }) => `${round1(used)} of ${pct(share)}`;
    const lines = drawn.used.flatMap(({ pool, budget, cap, thread }) => {
      const isOver = (kind) => reasons.some((r) => r.pool === pool.id && r.kind === kind);
      const ofPool = drawn.used.length === 1 ? "" : `, ${pool.name}`;
      return [
        isUnassigned(drawn) ? null : line(pool.name, usedOf(budget), isOver("budget")),
        cap ? line(`${type || "Type of work"} limit${ofPool}`, usedOf(cap), isOver("type-cap")) : null,
        line(`This thread${ofPool}`, pct(thread)),
      ];
    });
    if (type && !drawn.used.some(({ cap }) => cap)) lines.push(h("div", null, h("dt", null, "Type of work"), h("dd", null, type)));
    return lines.length > 0 ? h("dl", { class: "w-uses" }, lines) : null;
  }

  function renderEstimatedLine(drawn) {
    const used = drawn.used ?? [];
    if (!used.some((u) => u.estimated)) return null;
    const oldest = oldestEstimatedReadAt(used);
    return h(
      "p",
      { class: "b-dim b-line" },
      createIcon(doc, "clock"),
      oldest ? `Estimated, last read ${formatClockTime(oldest)}` : "Estimated",
    );
  }

  function renderLabelControl(drawn, presses) {
    const form = state.labelForm;
    const labelPress = presses.find((p) => p.action === "thread.label");
    const labelBusy = labelPress?.stage === "saving" || labelPress?.stage === "checking";

    if (form) {
      const budgetChoices = [...(state.choices?.budgets ?? [])];
      if (!budgetChoices.some((b) => b.id === drawn.budget.id)) {
        budgetChoices.push(drawn.budget);
      }
      if (!budgetChoices.some((b) => b.id === "unassigned")) {
        budgetChoices.push({ id: "unassigned", name: "" });
      }
      const typeSlugs = [...(state.choices?.workTypes ?? [])];
      if (form.workType && !typeSlugs.includes(form.workType)) {
        typeSlugs.unshift(form.workType);
      }
      const moveLabel = "Move this week’s use";
      const formNotice = form.refusal || form.conflictMessage;
      const inputsDisabled = labelBusy || Boolean(state.transport);

      const budgetSel = reuseNode(
        "details-label-budget",
        () => {
          const sel = h("select", { id: "broam-lf-budget", class: "b-input", "data-focus": "details-label-budget" });
          sel.addEventListener("change", (e) => sel._onChange?.(e));
          return sel;
        },
        (sel) => {
          sel.disabled = inputsDisabled;
          syncSelectOptions(
            h,
            sel,
            [
              ...(BY_ITSELF[form.byItself?.from] || form.owner === NO_OWN ? [[NO_OWN, BY_ITSELF[form.byItself?.from] ?? BY_ITSELF["work-type"]]] : []),
              ...budgetChoices.map((b) => [b.id, b.id === "unassigned" ? "None" : b.name]),
            ],
            form.owner,
          );
          sel._onChange = (e) => {
            const f = state.labelForm;
            if (!f) return;
            f.owner = e.currentTarget.value;
            f.goesTo = null;
            f.conflictOwner = false;
            f.conflictType = false;
            f.conflictMessage = null;
            f.refusal = null;
            void loadMoves();
            render();
          };
        },
      );

      const budgetField = reuseNode("w-label-budget-field", () =>
        h("div", { class: "b-f" }, h("label", { for: "broam-lf-budget" }, "Budget"), budgetSel),
      );
      patchChildren(budgetField, [budgetField.firstChild, budgetSel]);

      const typeSel = reuseNode(
        "details-label-type",
        () => {
          const sel = h("select", { id: "broam-lf-type", class: "b-input", "data-focus": "details-label-type" });
          sel.addEventListener("change", (e) => sel._onChange?.(e));
          return sel;
        },
        (sel) => {
          sel.disabled = inputsDisabled;
          syncSelectOptions(
            h,
            sel,
            [["", "None"], ...typeSlugs.map((slug) => [slug, workTypeLabel(slug)])],
            form.workType,
          );
          sel._onChange = (e) => {
            const f = state.labelForm;
            if (!f) return;
            f.workType = e.currentTarget.value;
            f.goesTo = null;
            f.conflictOwner = false;
            f.conflictType = false;
            f.conflictMessage = null;
            f.refusal = null;
            void loadMoves();
            render();
          };
        },
      );

      const typeField = reuseNode("w-label-type-field", () =>
        h("div", { class: "b-f" }, h("label", { for: "broam-lf-type" }, "Type of work"), typeSel),
      );
      patchChildren(typeField, [typeField.firstChild, typeSel]);

      const wholeInput = reuseNode(
        "details-label-whole",
        () => {
          const inp = h("input", { type: "checkbox", "data-focus": "details-label-whole" });
          inp.addEventListener("change", (e) => inp._onChange?.(e));
          return inp;
        },
        (inp) => {
          inp.checked = Boolean(form.wholePeriod);
          inp.disabled = inputsDisabled;
          inp._onChange = (e) => {
            const f = state.labelForm;
            if (!f) return;
            f.wholePeriod = e.currentTarget.checked;
            render();
          };
        },
      );

      const wholeWrap = reuseNode(
        "w-label-whole-wrap",
        () => h("label", { class: "b-check" }, wholeInput, h("span", null, moveLabel)),
        (wrap) => {
          const textSpan = wrap.lastChild;
          if (textSpan && textSpan.textContent !== moveLabel) textSpan.textContent = moveLabel;
        },
      );
      patchChildren(wholeWrap, [wholeInput, wholeWrap.lastChild]);

      // Another type of work can move the thread to another budget, which the choice above does not show.
      const goesTo = form.goesTo && form.goesTo.id !== drawn.budget.id ? form.goesTo : null;
      const movesText = goesTo ? (goesTo.id === "unassigned" ? "Moves to no budget" : `Moves to ${goesTo.name}`) : "";
      const movesNode = reuseNode(
        "w-label-moves",
        () => h("p", { class: "b-line", role: "status" }),
        (el) => {
          el.hidden = !movesText;
          if (el._moves === movesText) return;
          el._moves = movesText;
          patchChildren(el, movesText ? [createIcon(doc, "arrow-right"), h("span", null, movesText)] : []);
        },
      );

      const savePayload = buildLabelPayload(drawn, form);
      const saveBtn = reuseButton(doc, h, reuseNode, labelSaveFocusKey(drawn, form), {
        type: "submit",
        className: "b-btn b-primary",
        attrs: { "data-action": "label-save" },
        disabled: !canSendChange() || !savePayload || form.isAsking,
        ariaBusy: Boolean(labelBusy),
        iconName: labelBusy ? "loader-circle" : null,
        iconCls: labelBusy ? "spin" : "",
        text: "Save",
      });

      const cancelBtn = reuseButton(doc, h, reuseNode, "details-label-cancel", {
        className: "b-btn b-ghost",
        disabled: labelBusy,
        text: "Cancel",
        onclick: () => {
          state.labelForm = null;
          setPendingFocus("details-label-btn", { allowFocusEntry: true });
          render();
        },
      });

      const actsRow = reuseNode("w-label-acts", () => h("div", { class: "b-acts" }));
      patchChildren(actsRow, [saveBtn, cancelBtn]);

      const noticeNode = formNotice
        ? reuseNode(
            "w-label-notice",
            () => h("p", { class: "b-line" }),
            (el) => {
              el.className = `b-line ${form.refusal ? "b-error" : "b-warning"}`;
              el.setAttribute("role", form.refusal ? "alert" : "status");
              const sig = `${Boolean(form.refusal)}:${formNotice}`;
              if (el._noticeSig !== sig) {
                el._noticeSig = sig;
                patchChildren(el, [createIcon(doc, form.refusal ? "circle-alert" : "info"), h("span", null, formNotice)]);
              }
            },
          )
        : null;

      const formEl = reuseNode(
        "w-label-form",
        () => {
          const el = h("form", { class: "w-form", "aria-label": "What this thread is for" });
          el.addEventListener("keydown", (e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              state.labelForm = null;
              setPendingFocus("details-label-btn", { allowFocusEntry: true });
              render();
            }
          });
          el.addEventListener("submit", (e) => {
            e.preventDefault();
            el._onSubmit?.();
          });
          return el;
        },
        (el) => {
          el._onSubmit = () => submitLabelForm(drawn, savePayload);
        },
      );

      patchChildren(formEl, [noticeNode, ...renderPressFeedback("label", presses), budgetField, typeField, movesNode, wholeWrap, actsRow]);
      return formEl;
    }

    const labelBtn = reuseButton(doc, h, reuseNode, "details-label-btn", {
      className: "w-label",
      disabled: !canSendChange(),
      iconName: "pencil",
      text: "Change budget",
      onclick: () => openLabelForm(drawn),
    });
    return [renderPressFeedback("label", presses), labelBtn];
  }

  function renderOverrideGroup(drawn, blocked, presses) {
    const offer = blocked?.override;
    if (!offer) return null;
    const ctx = overrideContextOf("details", drawn);
    if (state.otherForm && state.otherForm.contextKey !== ctx.key) {
      state.otherForm = null;
    }
    const busy = !canSendChange();
    const overridePress = presses.find((p) => p.action === "override.grant");
    const busyKey = overridePress && (overridePress.stage === "saving" || overridePress.stage === "checking") ? overridePress.meta?.buttonKey : null;
    const highNeed = blocked.need?.state === "given" ? blocked.need.high : null;

    const amountButton = (amount, leftText, rightText, subText, highlight = false) => {
      const payload = buildOverridePayload(drawn, amount);
      const focusId = controlIdentityKey("details-override", payload, ctx.pools);
      const buttonKey = amount === "no-limit" ? "no-limit" : String(round1(amount));
      const isBusyBtn = busyKey === buttonKey;
      return reuseButton(doc, h, reuseNode, focusId, {
        className: `w-amount${highlight ? " w-first" : ""}`,
        attrs: { "data-amount": buttonKey },
        ariaBusy: isBusyBtn,
        ariaDisabled: busy,
        createChildren: () => [h("span", null, h("b")), h("small")],
        onclick: () => {
          if (canSendChange()) pressOverride(payload, buttonKey);
        },
        update: (btn) => {
          const leftSpan = btn.children[0];
          const leftBold = leftSpan.children[0];
          const rightSmall = btn.children[1];
          if (leftBold.textContent !== leftText) leftBold.textContent = leftText;
          let leftSub = btn._leftSub;
          if (subText) {
            if (!leftSub) btn._leftSub = leftSub = h("small");
            if (leftSub.textContent !== subText) leftSub.textContent = subText;
            if (leftSub.parentNode !== leftSpan) leftSpan.append(leftSub);
          } else if (leftSub?.parentNode === leftSpan) {
            leftSpan.removeChild(leftSub);
          }
          if (isBusyBtn) {
            if (!btn._busySpin) {
              btn._busySpin = true;
              rightSmall.replaceChildren(createIcon(doc, "loader-circle", "spin"));
            }
          } else if (btn._busySpin || rightSmall.textContent !== rightText) {
            btn._busySpin = false;
            rightSmall.textContent = rightText;
          }
        },
      });
    };

    const { pinned: pinnedAmounts, appended: appendedAmounts } = amountOrder.resolve(offer.amounts, ctx.key);
    const noLimitDay = offer.until ? formatShortDay(offer.until) : "";
    const makePresetButton = (amount) =>
      amountButton(
        amount,
        pct(amount),
        reserveLeavesText(offer["reserve-left"], amount),
        formatLasts(offer["minutes-for-each-percent"], amount),
        highNeed !== null && round1(amount) === round1(highNeed),
      );

    const heading = reuseNode("details-override-head", () =>
      h(
        "p",
        { tabindex: "-1", "data-focus": "details-override-head" },
        h("b", null, "Override"),
        h("span", { class: "b-dim" }, "and the threads it starts"),
      ),
    );

    const anotherControl = state.otherForm
      ? renderAnotherForm({
          doc,
          h,
          root,
          reuseNode,
          prefix: "details",
          form: state.otherForm,
          drawn,
          offer,
          ctx,
          label: `Percent of ${andList((drawn.used ?? []).map((u) => weekOf(u.pool))) || "provider’s week"}`,
          isBusy: busyKey === "other",
          canSend: canSendChange,
          onInput: (text) => {
            if (!state.otherForm) return;
            state.otherForm.text = text;
            render();
          },
          onCancel: () => {
            state.otherForm = null;
            setPendingFocus(ctx.btnKey, { allowFocusEntry: true });
            render();
          },
          onSubmit: (payload) => pressOverride(payload, "other"),
          render,
        })
      : reuseButton(doc, h, reuseNode, ctx.btnKey, {
          className: "w-amount",
          ariaDisabled: busy,
          createChildren: () => h("span", null, h("b", null, "Another amount")),
          onclick: () => {
            if (!canSendChange()) return;
            state.otherForm = { contextKey: ctx.key, text: "8", tried: false };
            setPendingFocus(ctx.inputKey, { allowFocusEntry: true, select: true });
            render();
          },
        });

    const group = reuseNode("w-over", () => amountOrder.watch(h("div", { class: "w-over", role: "group", "aria-label": "Override" })));

    patchChildren(group, [
      heading,
      ...renderPressFeedback("override", presses),
      ...pinnedAmounts.map(makePresetButton),
      anotherControl,
      amountButton("no-limit", noLimitDay ? `No limit until ${noLimitDay}` : "No limit", "", null, false),
      ...appendedAmounts.map(makePresetButton),
    ]);
    return group;
  }

  function renderMoveControl(drawn, blocked, presses) {
    const ap = blocked?.["another-provider"];
    if (!ap || drawn.state !== "held" || !drawn["held-run"]) return null;
    const busy = !canSendChange();
    const movePress = presses.find((p) => p.action === "thread.move");
    const isBusyMove = Boolean(movePress && (movePress.stage === "saving" || movePress.stage === "checking"));
    const payload = buildMovePayload(drawn, ap);
    const focusId = controlIdentityKey("details-move", payload, ap.pool?.id ? [ap.pool.id] : []);

    const moveBtn = reuseButton(doc, h, reuseNode, focusId, {
      className: "w-amount",
      ariaBusy: isBusyMove,
      ariaDisabled: busy,
      createChildren: () => [
        h("span", { class: "w-go" }, createProviderMark(doc, ap.pool.provider, 14), h("span", { class: "w-go-text" }, h("b"), h("span", { class: "w-go-model" }))),
        h("small"),
      ],
      onclick: () => {
        if (canSendChange()) pressMove(payload, ap["provider-name"]);
      },
      update: (btn) => {
        const goText = btn.children[0].children[1];
        const providerBold = goText.children[0];
        const modelSpan = goText.children[1];
        const rightSmall = btn.children[1];
        const providerLabel = `Continue with ${ap["provider-name"]}`;
        if (providerBold.textContent !== providerLabel) providerBold.textContent = providerLabel;
        const modelText = `${ap["model-name"]} · ${pct(ap.left)} left`;
        if (modelSpan.textContent !== modelText) modelSpan.textContent = modelText;
        if (isBusyMove) {
          if (!btn._busySpin) {
            btn._busySpin = true;
            rightSmall.replaceChildren(createIcon(doc, "loader-circle", "spin"));
          }
        } else if (btn._busySpin) {
          btn._busySpin = false;
          rightSmall.replaceChildren();
        }
      },
    });

    const wrap = reuseNode("w-move-wrap", () => h("div", { class: "w-over" }));
    patchChildren(wrap, [...renderPressFeedback("move", presses), moveBtn]);
    return wrap;
  }

  function renderNeedAndAsk(drawn, blocked, presses) {
    if (!blocked) return null;
    const nodes = [];
    const need = blocked.need;
    if (need?.state === "given") {
      nodes.push(
        h(
          "div",
          { class: "w-need" },
          h("p", null, h("b", null, `Needs ${round1(need.low)}–${pct(need.high)}: `), need.what),
          need.how ? h("p", { class: "b-dim b-num" }, need.how) : null,
        ),
      );
    } else if (need?.state === "none") {
      nodes.push(h("p", { class: "b-dim" }, "No estimate"));
    }

    const ask = blocked.ask;
    if (ask && drawn.state === "held" && drawn["held-run"]) {
      const busy = !canSendChange();
      const askPress = presses.find((p) => p.action === "need.ask");
      const isBusyAsk = Boolean(askPress && (askPress.stage === "saving" || askPress.stage === "checking"));
      const payload = buildAskPayload(drawn);
      const focusId = controlIdentityKey("details-ask", payload, threadPoolIds(drawn));
      const askBtn = reuseButton(doc, h, reuseNode, focusId, {
        className: ask["worth-it"] ? "b-btn" : "b-link",
        ariaBusy: isBusyAsk,
        ariaDisabled: busy,
        iconName: isBusyAsk ? "loader-circle" : null,
        iconCls: isBusyAsk ? "spin" : "",
        text: "Ask what it needs",
        onclick: () => {
          if (canSendChange()) pressAsk(payload);
        },
      });
      const askWrap = reuseNode("w-ask-wrap", () => h("div", { class: "w-ask" }));
      patchChildren(askWrap, [...renderPressFeedback("ask", presses), askBtn, h("small", { class: "b-dim b-num" }, `~${pct(ask.cost)}`)]);
      nodes.push(askWrap);
    } else {
      const askFeedback = renderPressFeedback("ask", presses);
      if (askFeedback.length > 0) nodes.push(...askFeedback);
    }

    return nodes.length > 0 ? nodes : null;
  }

  const tryAgain = () => host.parts.iconButton("Try again", RETRY_ICON, () => void loadThread());
  const toggle = () => {
    state.isOpen = !state.isOpen;
    render();
  };

  /** What the row says, or `null` when there is nothing to say. */
  function rowSaying(drawn) {
    const { transport } = state;
    if (!drawn) {
      // Broam does not know a thread that has only just begun.
      if (state.loading || !transport || transport.code === "not-found") return null;
      if (transport.kind === "denied") {
        return { label: "Broam is not connected", title: transport.message, tone: "warning", ...(typeof host.openSettings === "function" ? { activate: () => host.openSettings() } : {}) };
      }
      const [label, title] =
        transport.kind === "unreachable" ? ["Broam can’t be reached", "Budgets may not be applied."] : transport.kind === "unauthenticated" ? ["Sign-in ended", transport.message] : ["Budget not loaded", transport.message];
      return { label, title, tone: "warning", canRetry: true };
    }
    const hasBudget = !isUnassigned(drawn);
    const hasOverride = drawn.overrides.some((ov) => ov.state === "open");
    // Somebody took this thread out of its budget, so the way back stands where that was done.
    const isTakenOut = !hasBudget && drawn.label?.owner?.from === "thread";
    if (!hasBudget && !isTakenOut && !drawn.blocked && !hasOverride && !state.labelForm && !state.placeError && getThreadPresses().length === 0) return null;
    if (transport?.kind === "unreachable") {
      const age = state.fetchedAt ? ` Figures from ${formatClockTime(state.fetchedAt)} (${formatAge(state.fetchedAt)}).` : "";
      return { label: "Broam can’t be reached", title: `Budgets may not be applied.${age}`, tone: "warning", canRetry: true, canOpen: true };
    }
    const name = hasBudget ? `Budget ${drawn.budget.name}. ` : "";
    const wait = drawn.state === "answering" ? { short: "Estimating", full: "Its agent says what it needs" } : drawn.blocked ? waitOf(drawn) : null;
    if (wait) {
      return { ...(hasBudget ? { label: drawn.budget.name, value: wait.short } : { label: wait.short }), title: `${name}${wait.full}.`, tone: drawn.state === "answering" ? undefined : "warning", canOpen: true };
    }
    if (!hasBudget) return { label: hasOverride ? "Override" : "No budget", canOpen: true };
    const use = fullestOf(drawn.used);
    const used = use && `${round1(use.budget.used)} of ${pct(use.budget.share)}`;
    return { label: drawn.budget.name, title: used ? `${name}${used} of ${weekOf(use.pool)} used${use.estimated ? ", estimated" : ""}.` : `Budget ${drawn.budget.name}`, value: used ? `${use.estimated ? "~" : ""}${used}` : undefined, canOpen: true };
  }

  /** Draws the row, but only when it says something else than before, so that a press on it is not lost. */
  function renderRow(saying) {
    if (!saying) {
      row = null;
      element.replaceChildren();
      return;
    }
    const isOpen = Boolean(saying.canOpen) && state.isOpen;
    more.hidden = !isOpen;
    const shown = JSON.stringify([saying, isOpen]);
    if (row?.shown === shown) return;
    const focused = row?.element.contains(doc.activeElement) ? doc.activeElement.getAttribute("aria-label") : undefined;
    const { canRetry, canOpen, ...options } = saying;
    const next = host.parts.row({
      icon: BUDGET_FIELD_ICON,
      ...options,
      ...(canOpen ? { activate: toggle, expanded: isOpen } : {}),
      ...(canRetry ? { action: tryAgain() } : {}),
    });
    if (row) row.element.replaceWith(next);
    else element.replaceChildren(next, more);
    row = { element: next, shown };
    if (focused === undefined) return;
    const buttons = [...next.querySelectorAll("button")];
    (buttons.find((button) => focused && button.getAttribute("aria-label") === focused) ?? next.querySelector("button") ?? (next.matches("button") ? next : null))?.focus();
  }

  function render() {
    nodeCache.beginDraw();
    const savedFocus = captureFocus(root);
    const explicitFocus = pendingFocusKeys;
    const allowFocusEntry = pendingAllowFocusEntry;
    const selectInput = pendingSelectInput;
    pendingFocusKeys = [];
    pendingAllowFocusEntry = false;
    pendingSelectInput = false;

    // Before Broam has verified who asks, never render figures or buttons from an earlier session.
    const hasThread = Boolean(state.scope?.isServerThread && currentRef());
    const drawn = hasThread && state.callerVerified ? state.threadView : null;
    state.drawnThread = drawn;
    // A press that nobody answered waits for the person, also after the card was gone.
    const hasOpenPress = Boolean(drawn) && anyOpenPress();
    if (hasOpenPress && !hadOpenPress) state.isOpen = true;
    hadOpenPress = hasOpenPress;
    const saying = hasThread ? rowSaying(drawn) : null;
    renderRow(saying);

    if (!saying?.canOpen) {
      patchChildren(shell, []);
      pruneNodeCache();
      elapsed.stop();
      return;
    }

    const children = [];
    const presses = getThreadPresses();

    // Unreachable after figures were loaded: the last known ones, and no buttons except for open presses.
    if (state.transport?.kind === "unreachable") {
      children.push(presses.filter((p) => p.stage === "open").map(openPressBox), renderUsageRows(drawn), state.labelForm ? renderLabelControl(drawn, presses) : null);
      patchChildren(shell, children);
      pruneNodeCache();
      restoreFocus(root, savedFocus, explicitFocus, { allowFocusEntry });
      elapsed.stop();
      return;
    }

    // Track which feedback places are rendered inline inside their action section;
    // any error or open press whose section vanished after a state transition renders at top.
    const renderedPlaces = new Set(["label"]);
    const openOverrides = (drawn.overrides ?? []).filter((ov) => ov.state === "open");
    const blocked = drawn.blocked;
    const providerLimit = isProviderLimitBlocked(blocked);
    const recentlyWithdrawn = openOverrides.length === 0 && (state.lastWithdrawn || (drawn.running && drawn.overrides?.[0]?.state === "withdrawn"));
    const topFeedbackSlot = [];
    let hasTopHeading = false;

    const makeHead = (key, cls, role, nodes) => {
      hasTopHeading = true;
      return reuseNode(
        key,
        () => h("p", { class: cls, tabindex: "-1", "data-focus": key, role: role ?? null }),
        (el) => {
          el.className = cls;
          if (role) el.setAttribute("role", role);
          else el.removeAttribute("role");
          patchChildren(el, nodes);
        },
      );
    };

    children.push(topFeedbackSlot);

    // 1. Gate / status header (`answering`, `blocked`/`held`, or `continued`).
    if (drawn.state === "answering" && blocked) {
      const since = blocked.need?.state === "asking" ? blocked.need.since : null;
      children.push(
        makeHead("details-head", "w-head b-info", "status", [
          createIcon(doc, "gauge"),
          h("span", null, "Estimating"),
          since ? h("span", { class: "b-num", "data-elapsed-since": since, "aria-hidden": "true" }, formatElapsedSeconds(since)) : null,
        ]),
        blocked.reasons?.length > 0 ? h("ul", { class: "w-why" }, blocked.reasons.map((r) => h("li", null, r.text))) : null,
      );
    } else if (blocked) {
      const { short, full } = waitOf(drawn);
      hasTopHeading = true;
      children.push(reuseNode("details-why", () => h("ul", { class: "w-why", tabindex: "-1", "data-focus": "details-head" }), (el) => patchChildren(el, blocked.reasons.map((r) => h("li", null, r.text)))));
      if (full !== short) children.push(h("p", { class: "b-dim" }, full));
    } else if (drawn.continued) {
      children.push(
        makeHead("details-head", "w-head b-success", null, [createIcon(doc, "circle-check"), h("span", null, `Continued ${formatClockTime(drawn.continued.at)}`)]),
        h("p", { class: "b-dim" }, drawn.continued.text),
      );
    }

    // 2. Active overrides (always rendered whenever Broam gives open overrides, whatever `state` is).
    if (openOverrides.length > 0) {
      renderedPlaces.add("withdraw");
      const summaries = summarizeOpenOverrides(openOverrides);
      const overrideHeadKey = hasTopHeading ? "details-active-override-head" : "details-head";
      children.push(
        makeHead(overrideHeadKey, "w-head b-success", null, [createIcon(doc, "lock-open"), h("span", null, "Override")]),
        summaries.map((s) => {
          const until = formatReopens({ at: s.until, about: false });
          const main = s.noLimit
            ? `No limit on ${fullName(s.pool)} until ${until}`
            : `${round1(s.used)} of ${pct(s.amount)} of ${fullName(s.pool)} used, until ${until}`;
          const who = s.people.length > 0 ? `. ${andList(s.people)}` : "";
          return h("p", { class: "b-dim" }, `${main}${who}`);
        }),
        openOverrides.length > 1
          ? h(
              "p",
              { class: "b-dim" },
              openOverrides.map((ov) => `${ov.by} ${formatOverrideAmount(ov.amount)}`).join(" · "),
            )
          : null,
      );
    } else if (recentlyWithdrawn) {
      children.push(h("p", { class: "b-dim" }, "Override withdrawn. This turn runs to its end."));
    }

    // 3. Moved and ready-work release notices (always rendered whenever Broam gives them, whatever `state` is).
    if (drawn.moved) {
      children.push(
        hasTopHeading
          ? h("p", { class: "w-head b-info" }, createIcon(doc, "arrow-right"), h("span", null, `Moved from ${fullName(drawn.moved.from)} to ${fullName(drawn.moved.to)}`))
          : makeHead("details-head", "w-head b-info", null, [createIcon(doc, "arrow-right"), h("span", null, `Moved from ${fullName(drawn.moved.from)} to ${fullName(drawn.moved.to)}`)]),
        h("p", { class: "b-dim" }, `${drawn.moved.text}, ${formatShortTime(drawn.moved.at)}`),
      );
    }
    if (drawn.release) {
      children.push(
        hasTopHeading
          ? h("p", { class: "w-head b-info" }, createIcon(doc, "hourglass"), h("span", null, "Ready work"))
          : makeHead("details-head", "w-head b-info", null, [createIcon(doc, "hourglass"), h("span", null, "Ready work")]),
        h("p", { class: "b-dim" }, `${round1(drawn.release.used)} of ${pct(drawn.release.amount)} used, since ${formatClockTime(drawn.release.at)}`),
      );
    }

    // 4. Usage rows (always rendered whenever Broam gives them, whatever `state` is).
    const usageNode = renderUsageRows(drawn);
    if (!hasTopHeading) {
      if (usageNode) {
        usageNode.setAttribute("tabindex", "-1");
        usageNode.setAttribute("data-focus", "details-head");
        hasTopHeading = true;
      } else {
        children.push(h("span", { class: "b-sr", tabindex: "-1", "data-focus": "details-head" }, "Budget"));
        hasTopHeading = true;
      }
    }
    children.push(renderEstimatedLine(drawn), usageNode);

    // 5. Ways on when blocked or answering, unless the choices above the message box show them.
    const offered = broamStore.hasComposerChoices(threadKeyOf(currentRef())) ? null : blocked;
    if (drawn.state === "answering" && offered) {
      if (blocked.override && !providerLimit) renderedPlaces.add("override");
      children.push(providerLimit ? h("p", { class: "b-dim" }, ownLimitLine(blocked)) : renderOverrideGroup(drawn, blocked, presses));
    } else if (offered) {
      if (blocked["another-provider"] && drawn.state === "held" && drawn["held-run"]) renderedPlaces.add("move");
      if (blocked.ask && drawn.state === "held" && drawn["held-run"]) renderedPlaces.add("ask");
      if (blocked.override && !providerLimit) renderedPlaces.add("override");
      children.push(
        renderMoveControl(drawn, blocked, presses),
        renderNeedAndAsk(drawn, blocked, presses),
        providerLimit ? h("p", { class: "b-dim" }, ownLimitLine(blocked)) : renderOverrideGroup(drawn, blocked, presses),
      );
    }

    // 6. Active override withdrawal buttons (always rendered whenever Broam gives open overrides, whatever `state` is).
    if (openOverrides.length > 0) {
      const withdrawWrap = reuseNode("w-withdraw-wrap", () => h("div", { class: "w-pad" }));
      const withdrawBtns = openOverrides.map((ov) => {
        const payload = buildWithdrawPayload(ov);
        const ovPools = (ov.pools ?? []).map((p) => p?.pool?.id).filter(Boolean);
        const focusId = controlIdentityKey("details-withdraw", payload, ovPools);
        const wp = presses.find((p) => p.scopeKey === `${currentPrefix()}withdraw:${ov.id}`);
        const busyWp = Boolean(wp && (wp.stage === "saving" || wp.stage === "checking"));
        const btnLabel = openOverrides.length === 1 ? "Withdraw override" : `Withdraw ${ov.by} (${formatOverrideAmount(ov.amount)})`;
        return reuseButton(doc, h, reuseNode, focusId, {
          attrs: { "data-override-id": ov.id },
          ariaBusy: busyWp,
          ariaDisabled: !canSendChange(),
          iconName: busyWp ? "loader-circle" : null,
          iconCls: busyWp ? "spin" : "",
          text: btnLabel,
          onclick: () => {
            if (canSendChange()) pressWithdraw(payload, ov.id);
          },
        });
      });
      patchChildren(withdrawWrap, withdrawBtns);
      children.push(renderPressFeedback("withdraw", presses), withdrawWrap);
    }

    // 7. Label control (always rendered whatever `state` is).
    children.push(renderLabelControl(drawn, presses));

    // Any error or open press whose section is no longer on screen (for example, `not-held` after a thread went on by itself)
    // is rendered at top so Broam's refusal words stay visible right beside the new state.
    const orphanPlaces = new Set(["top"]);
    if (state.placeError && !renderedPlaces.has(state.placeError.place)) {
      orphanPlaces.add(state.placeError.place);
    }
    for (const press of presses) {
      const p = press.meta?.place ?? "top";
      if (!renderedPlaces.has(p)) orphanPlaces.add(p);
    }
    for (const place of orphanPlaces) {
      topFeedbackSlot.push(...renderPressFeedback(place, presses));
    }

    patchChildren(shell, children);
    pruneNodeCache();
    const focusedKey = restoreFocus(root, savedFocus, explicitFocus, { allowFocusEntry });
    if (selectInput && focusedKey) {
      const el = [...root.querySelectorAll("[data-focus]")].find((n) => n.dataset.focus === focusedKey);
      el?.select?.();
    }
    if (savedFocus?.key && focusedKey && focusedKey !== savedFocus.key) {
      for (const entry of activePressFocus.values()) {
        if (entry?.key === savedFocus.key) entry.key = focusedKey;
      }
    }
    elapsed.sync();
  }

  const unsubStore = broamStore.subscribe(signal, (reason, detail) => {
    if (signal?.aborted) return;
    if (reason === "session") {
      resetSessionLocalState();
      if (detail?.callerChanged && state.scope?.isServerThread && currentRef()) {
        state.loading = true;
        render();
        if (isVisible()) void loadThread();
        return;
      }
      render();
      return;
    }
    if (reason === "composer") {
      render();
      return;
    }
    if (reason === "press-settled" && detail?.press) {
      if (detail.press === lastSettledBySelf) {
        lastSettledBySelf = null;
        return;
      }
      if (detail.press.scopeKey.startsWith(currentPrefix()) && (state.callerVerified || detail.kind === "unauthenticated")) {
        settlePressOutcome(detail, { place: detail.press.meta?.place ?? "top" });
      } else if (detail.ok && state.callerVerified) {
        void loadThread({ silent: true });
      }
      return;
    }
    if (reason === "press") {
      if (detail === lastSettledBySelf) {
        lastSettledBySelf = null;
        return;
      }
      if (detail?.scopeKey?.startsWith(currentPrefix())) {
        render();
      }
      return;
    }
    if (reason === "change" && state.callerVerified && !detail?.scopeKey?.startsWith(currentPrefix())) {
      void loadThread({ silent: true });
    }
  });

  const onVisibilityChange = () => {
    if (signal?.aborted) return;
    if (isVisible()) {
      void loadThread({ silent: true });
    } else {
      pollTimer = clearTimer(pollTimer);
    }
  };
  doc.addEventListener("visibilitychange", onVisibilityChange);

  const dispose = () => {
    unsubSettings();
    unsubStore();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    threadController?.abort();
    choicesController?.abort();
    pollTimer = clearTimer(pollTimer);
    elapsed.stop();
  };
  signal?.addEventListener("abort", dispose, { once: true });

  render();
  if (state.scope?.isServerThread && currentRef() && isVisible()) {
    void loadThread();
  }

  return {
    update(nextScope) {
      if (signal?.aborted) return;
      const prevRef = currentRef();
      const nextRef = nextScope?.thread ?? null;
      const sameThread =
        Boolean(prevRef && nextRef && prevRef.environmentId === nextRef.environmentId && prevRef.threadId === nextRef.threadId) &&
        Boolean(state.scope?.isServerThread) === Boolean(nextScope?.isServerThread);
      state.scope = nextScope ?? { thread: null, project: null, isServerThread: false };
      if (sameThread) {
        if (state.transport) void loadThread({ silent: true });
        return;
      }
      clearThread();
      state.loading = Boolean(state.scope.isServerThread && nextRef);
      render();
      if (state.scope.isServerThread && nextRef && isVisible()) {
        void loadThread();
      }
    },
    focus() {
      const target = element.querySelector("button");
      target?.focus();
    },
    dispose,
  };
}
